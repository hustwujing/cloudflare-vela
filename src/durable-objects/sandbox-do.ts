import { projectChanges } from "../contracts/project";
import { projectKey } from "../storage/project";
import { isNode } from "../contracts/dag";
import { manifest, ObjectStore, type ArtifactReceipt } from "../storage/objects";
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { readinessTimeoutMs, runtimeRelease } from "../config";
import { primarySandboxName } from "../contracts/ids";
import { eventsHost } from "../services/outbound-events";
import { type SandboxIdentity, signingKey, sha256, controlToken, issueCapability } from "../services/capability";
import { executionLimits } from "../config";
import { aiHost, modelConfig, type GatewayEnv } from "../services/outbound-ai";
import type { CapacityReceipt } from "./capacity-do";
import type { WorkflowClaim } from "./thread-do";
import { migrateSandbox } from "./sandbox-schema";

const runtimeHealth = z.strictObject({
  ready: z.literal(true), sandboxName: z.string(), sandboxGeneration: z.int().positive(),
  harness: z.literal("codex"), runtimeVersion: z.string(), bootId: z.string().trim().min(1),
});
export type RuntimeHealth = z.infer<typeof runtimeHealth>;
export type EnsureRunningInput = WorkflowClaim & CapacityReceipt & { harness: string };
export type SandboxPlan = EnsureRunningInput & {
  allocationKey: string; sandboxName: string; sandboxGeneration: number; image: string; snapshotId: string | null;
};
export type StartSandboxInput = SandboxPlan;
export type SandboxStarting = SandboxPlan;
export type ReadinessInput = SandboxStarting & { timeoutMs?: number };
export type ReadySandbox = SandboxStarting & { bootId: string };
export type SnapshotRequest = ReadySandbox;
export type SnapshotReceipt = ReadySandbox & { snapshot: ContainerSnapshot };
export type StopSandboxInput = SandboxPlan;
export type StopReceipt = SandboxPlan & { stopped: true };
type Phase = "planned" | "starting" | "ready" | "stopped";
const ca = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";

export class SandboxDO extends DurableObject<GatewayEnv & { FILES: R2Bucket }> {
  #queue = Promise.resolve();
  #monitored?: Pick<SandboxPlan, "allocationKey" | "sandboxGeneration">;

  constructor(ctx: DurableObjectState, env: GatewayEnv & { FILES: R2Bucket }) {
    super(ctx, env);
    migrateSandbox(ctx.storage);
    const state = this.#state();
    if (state && ctx.container?.running) this.#monitor(state.plan);
  }

  // Serialize lifecycle mutations across RPC awaits. Health polling sleeps outside the queue.
  #serialize<T>(work: () => Promise<T>) {
    const result = this.#queue.then(work);
    this.#queue = result.then(() => {}, () => {});
    return result;
  }

  get #container() {
    if (!this.ctx.container) throw new Error("Missing container");
    return this.ctx.container;
  }

  #state() {
    const [row] = this.ctx.storage.sql.exec<{ plan: string; phase: Phase; bootId: string | null; warning: string | null }>(
      "SELECT plan, phase, boot_id AS bootId, warning FROM sandbox_state").toArray();
    return row && { ...row, plan: JSON.parse(row.plan) as SandboxPlan };
  }

  #current(input: SandboxPlan) {
    const state = this.#state();
    if (!state || (Object.keys(state.plan) as (keyof SandboxPlan)[]).some(k => state.plan[k] !== input[k])) {
      throw new Error("stale_generation");
    }
    return state;
  }

  #phase(plan: SandboxPlan, phase: Phase, bootId: string | null = null) {
    this.ctx.storage.sql.exec(`UPDATE sandbox_state SET phase=?, boot_id=?
      WHERE allocation_key=? AND sandbox_generation=?`, phase, bootId, plan.allocationKey, plan.sandboxGeneration);
  }

  async #authorize(input: EnsureRunningInput) {
    if (primarySandboxName(input.threadId) !== this.ctx.id.name || input.harness !== "codex" ||
        input.instanceId !== input.reservationId) throw new Error("stale_generation");
    await this.ctx.exports.CapacityDO.getByName("global").assertReserved(input);
    const claim = await this.ctx.exports.ThreadDO.getByName(input.threadId).beginWorkflow(input);
    if (claim.runtimeRelease !== input.runtimeRelease) throw new Error("stale_generation");
    return claim;
  }

  #requireReset(plan?: SandboxPlan): never {
    if (plan) {
      this.ctx.storage.sql.exec(`UPDATE sandbox_state SET warning='workspace_reset_required'
        WHERE allocation_key=? AND sandbox_generation=?`, plan.allocationKey, plan.sandboxGeneration);
    }
    throw new Error("workspace_reset_required");
  }

  #checkImage(release: string, pinned?: SandboxPlan) {
    const image = this.#container.images.codex;
    if (!image || release !== runtimeRelease || (pinned && pinned.image !== image)) {
      this.#requireReset(pinned);
    }
    return image;
  }

  ensureRunning(input: EnsureRunningInput): Promise<SandboxPlan> {
    return this.#serialize(async () => {
      const claim = await this.#authorize(input);
      const old = this.#state();
      if (old && (old.plan.ownerId !== claim.ownerId || old.plan.harness !== input.harness ||
          old.plan.runtimeRelease !== claim.runtimeRelease)) throw new Error("stale_generation");
      const image = this.#checkImage(claim.runtimeRelease, old?.plan);
      if (old?.warning) throw new Error(old.warning);
      if (old?.plan.reservationId === input.reservationId) {
        if (old.phase === "stopped") throw new Error("stale_generation");
        return old.plan;
      }
      const live = this.#container.running;
      if (live && old?.phase !== "ready") throw new Error("stale_generation");
      const [last] = this.ctx.storage.sql.exec<{receipt: string}>(
        "SELECT receipt FROM snapshot_history ORDER BY seq DESC LIMIT 1").toArray();
      const plan = {
        ...claim, reservationId: input.reservationId, harness: input.harness, image,
        allocationKey: `${claim.turnId}:g${claim.generation}`,
        sandboxName: primarySandboxName(input.threadId),
        sandboxGeneration: live ? old.plan.sandboxGeneration : (old?.plan.sandboxGeneration ?? 0) + 1,
        snapshotId: last ? (JSON.parse(last.receipt) as SnapshotReceipt).snapshot.id : null,
      };
      this.ctx.storage.sql.exec(`INSERT OR REPLACE INTO sandbox_state
        (singleton, allocation_key, sandbox_generation, plan, phase, boot_id) VALUES (1,?,?,?,?,?)`,
        plan.allocationKey, plan.sandboxGeneration, JSON.stringify(plan), live ? "ready" : "planned",
        live ? old.bootId : null);
      if (live) this.#monitor(plan);
      return plan;
    });
  }

  #monitor(plan: SandboxPlan) {
    const { allocationKey, sandboxGeneration } = plan;
    if (this.#monitored?.allocationKey === allocationKey &&
        this.#monitored.sandboxGeneration === sandboxGeneration) return;
    const owner = { allocationKey, sandboxGeneration };
    this.#monitored = owner;
    const ended = () => {
      if (this.#monitored !== owner) return;
      this.#monitored = undefined;
      // The SQL update is fenced by the original allocation and generation.
      if (!this.#container.running) this.#phase(plan, "stopped");
    };
    this.#container.monitor().then(ended, ended);
  }

  // Intercepts are installed before start and survive live Thread reuse. Turn and
  // boot fences are checked in ThreadDO on every event batch and model call.
  async #intercept(props: SandboxIdentity) {
    const ai = this.ctx.exports.OutboundAI({ props });
    const events = this.ctx.exports.OutboundEvents({ props });
    for (const [host, service] of [
      [aiHost, ai],
      [eventsHost, events],
    ] as const) {
      await this.#container.interceptOutboundHttp(host, service);
      await this.#container.interceptOutboundHttps(host, service);
    }
  }

  async #control(name: string, generation: number) {
    return controlToken(await signingKey(this.env.VELA_CAPABILITY_KEY), name, generation);
  }

  async #start(
    name: string,
    generation: number,
    image: string,
    snapshotId: string | null,
    allocationKey = "spike",
  ) {
    const hash = await sha256(await this.#control(name, generation));
    this.#container.start({
      ...(snapshotId ? { containerSnapshot: { id: snapshotId } } : { image }),
      instance: "basic",
      enableInternet: false,
      labels: { allocationKey, generation: String(generation) },
      env: {
        RUNTIME_CONTROL_SHA256: hash,
        SANDBOX_NAME: name,
        SANDBOX_GENERATION: String(generation),
        NODE_EXTRA_CA_CERTS: ca,
        CODEX_CA_CERTIFICATE: ca,
        SSL_CERT_FILE: ca,
      },
    });
  }

  submitExecution(input: ReadySandbox): Promise<{ executionId: string }> {
    return this.#serialize(async () => {
      const { plan, bootId, phase, warning } = this.#current(input);
      if (warning || !bootId || bootId !== input.bootId || phase !== "ready" || !this.#container.running)
        throw Error("stale_generation");
      await this.#authorize(plan);
      const { model } = modelConfig(this.env);
      const { ownerId, threadId, turnId, generation, sandboxGeneration, reservationId: executionId } = plan;
      const identity = { ownerId, threadId, turnId, generation, sandboxGeneration, bootId, executionId };
      const thread = this.ctx.exports.ThreadDO.getByName(threadId);
      await thread.bindExecution(identity);
      const node = isNode(threadId) ? (await thread.modelScope(identity)).node : undefined;
      const readOnly = node?.role === "reviewer";
      if (node && model !== "gpt-oss-20b") throw Error("execution_disabled");
      await thread.freezeInputs(identity);
      const { text } = await thread.readExecutionEnvelope(identity);
      const key = await signingKey(this.env.VELA_CAPABILITY_KEY);
      const issuedAt = Date.now();
      const claims = { ...identity, kid: "v1" as const, issuedAt };
      const modelToken = await issueCapability(
        { ...claims, scopes: ["model"], expiresAt: issuedAt + executionLimits.turnDurationMs },
        key,
      );
      const eventToken = await issueCapability(
        { ...claims, scopes: ["events"], expiresAt: issuedAt + 3600000 },
        key,
      );
      const workbenchToken = !readOnly && model === "gpt-oss-20b" ? await issueCapability(
        { ...claims, scopes: ["workbench"], expiresAt: issuedAt + executionLimits.turnDurationMs }, key,
      ) : undefined;
      const inputToken = await issueCapability(
        { ...claims, scopes: ["inputs"], expiresAt: issuedAt + executionLimits.turnDurationMs },
        key,
      );
      const runtimeControl = model === "gpt-oss-20b" ? await issueCapability(
        { ...claims, scopes: ["control"], expiresAt: issuedAt + executionLimits.turnDurationMs }, key,
      ) : undefined;
      const body = JSON.stringify({
        readOnly: readOnly || undefined,
        controlToken: runtimeControl,
        inputToken,
        workbenchToken,
        executionId,
        threadId,
        turnId,
        generation,
        sandboxGeneration,
        bootId,
        model,
        text,
        modelToken,
        eventToken,
      });
      const digest = await sha256(
        JSON.stringify([executionId, threadId, turnId, generation, sandboxGeneration, bootId, model, text, ...(readOnly ? [true] : [])]),
      );
      const control = await this.#control(plan.sandboxName, sandboxGeneration);
      await this.ctx.exports.CapacityDO.getByName("global").assertReserved(plan);
      await thread.bindExecution(identity);
      if (this.#current(plan).bootId !== bootId || !this.#container.running) throw Error("stale_generation");
      // Fence POST before crossing the runtime boundary. An ambiguous response
      // must never spawn a replacement execution, even after eviction.
      const sql = this.ctx.storage.sql;
      const inserted = sql.exec("INSERT OR IGNORE INTO submissions(execution_id,digest) VALUES(?,?)",
        executionId, digest);
      if (!inserted.rowsWritten) {
        const saved = sql.exec("SELECT digest,confirmed FROM submissions WHERE execution_id=?", executionId).one();
        if (saved.digest !== digest || !saved.confirmed) throw Error("execution_unconfirmed");
        await thread.submissionState(identity,true);
        return { executionId };
      }
      await thread.submissionState(identity,false);
      const receipt = await this.#container
        .getTcpPort(8080)
        .fetch("http://runtime/executions", {
          method: "POST",
          headers: { authorization: "Bearer " + control, "content-type": "application/json" },
          body,
          redirect: "manual",
          signal: AbortSignal.timeout(10000),
        })
        .then(async (response) =>
          response.status === 202 ? await response.json<{ executionId: string; digest: string }>() : null,
        )
        .catch(() => null);
      if (receipt?.executionId !== executionId || receipt.digest !== digest)
        throw Error("execution_unconfirmed");
      sql.exec("UPDATE submissions SET confirmed=1 WHERE execution_id=?", executionId);
      await thread.submissionState(identity,true);
      return { executionId };
    });
  }

  startRequested(input: StartSandboxInput): Promise<SandboxStarting> {
    return this.#serialize(async () => {
      const { plan, phase, warning } = this.#current(input);
      if (warning) throw new Error(warning);
      await this.#authorize(plan);
      this.#checkImage(plan.runtimeRelease, plan);
      if (!this.#container.running) {
        if (phase !== "planned") throw new Error("stale_generation");
        modelConfig(this.env);
        await this.#intercept({ownerId:plan.ownerId,threadId:plan.threadId,sandboxGeneration:plan.sandboxGeneration});
        await this.#authorize(plan);
        await this.#start(plan.sandboxName, plan.sandboxGeneration, plan.image, plan.snapshotId, plan.allocationKey);
        this.#phase(plan, "starting");
      } else if (phase === "planned") {
        // start() may succeed before its caller records the acknowledgement.
        const info = await this.#container.inspect();
        if (info?.labels.allocationKey !== plan.allocationKey ||
            info.labels.generation !== String(plan.sandboxGeneration)) throw new Error("stale_generation");
        if (info.image !== plan.image) this.#requireReset(plan);
        this.#phase(plan, "starting");
      } else if (phase === "stopped") throw new Error("stale_generation");
      this.#monitor(plan);
      return plan;
    });
  }

  async #poll(name: string, generation: number, release: string, limit: number) {
    const port = this.#container.getTcpPort(8080);
    const deadline = Date.now() + Math.min(limit, readinessTimeoutMs);
    while (Date.now() < deadline) {
      const response = await port.fetch("http://runtime/health", {
        signal: AbortSignal.timeout(Math.max(1, Math.min(1000, deadline - Date.now()))),
      }).catch(() => null);
      if (response?.status === 200) {
        const result = runtimeHealth.safeParse(await response.json());
        if (!result.success || result.data.sandboxName !== name || result.data.sandboxGeneration !== generation ||
            result.data.runtimeVersion !== release) throw new Error("Runtime identity mismatch");
        return result.data;
      }
      await response?.body?.cancel();
      await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(500, deadline - Date.now()))));
    }
    throw new Error("Runtime readiness timed out");
  }

  async waitUntilReady(input: ReadinessInput): Promise<ReadySandbox> {
    const { plan } = this.#current(input);
    await this.#authorize(plan);
    const { phase, warning } = this.#current(plan);
    if (warning) throw new Error(warning);
    if (!this.#container.running || !["starting", "ready"].includes(phase)) throw new Error("stale_generation");
    const {bootId} = await this.#poll(plan.sandboxName, plan.sandboxGeneration, plan.runtimeRelease,
      input.timeoutMs ?? readinessTimeoutMs);
    return this.#serialize(async () => {
      await this.#authorize(plan);
      const state = this.#current(plan);
      if (state.warning) throw new Error(state.warning);
      if (!this.#container.running || !["starting","ready"].includes(state.phase) ||
          (state.bootId && state.bootId !== bootId)) throw new Error("stale_generation");
      this.#phase(plan, "ready", bootId);
      return { ...plan, bootId };
    });
  }

  createSnapshot(input: SnapshotRequest): Promise<SnapshotReceipt> {
    return this.#serialize(async () => {
      const { plan, bootId, phase, warning } = this.#current(input);
      if (warning) throw new Error(warning);
      await this.#authorize(plan);
      const [existing] = this.ctx.storage.sql.exec<{receipt:string}>(`SELECT receipt FROM pending_snapshots
        WHERE allocation_key=? AND sandbox_generation=?`, plan.allocationKey, plan.sandboxGeneration).toArray();
      if (existing) {
        // The monitor clears the live boot on exit. A persisted receipt survives that loss.
        const saved = JSON.parse(existing.receipt) as SnapshotReceipt;
        if (saved.bootId !== input.bootId || saved.allocationKey !== plan.allocationKey ||
            saved.sandboxGeneration !== plan.sandboxGeneration || saved.reservationId !== plan.reservationId)
          throw new Error("stale_generation");
        return saved;
      }
      if (!bootId || input.bootId !== bootId || phase !== "ready" || !this.#container.running)
        throw new Error("stale_generation");
      const snapshot = await this.#container.snapshotContainer();
      await this.#authorize(plan);
      const state = this.#current(plan);
      if (state.warning) throw new Error(state.warning);
      if (state.bootId !== bootId || !snapshot.id) throw new Error("stale_generation");
      const receipt = { ...plan, bootId, snapshot };
      this.ctx.storage.sql.exec(`INSERT INTO pending_snapshots (allocation_key,sandbox_generation,receipt)
        VALUES (?,?,?)`, plan.allocationKey, plan.sandboxGeneration, JSON.stringify(receipt));
      return receipt;
    });
  }

  stop(input: StopSandboxInput): Promise<StopReceipt> {
    return this.#serialize(async () => {
      const {plan} = this.#current(input);
      if (this.#container.running) await this.#container.destroy();
      if (this.#container.running) throw Error("stop_unconfirmed");
      this.#phase(plan, "stopped");
      return { ...plan, stopped: true as const };
    });
  }

  async #runtime(plan: SandboxPlan, path: string, method = "GET") {
    const control = await this.#control(plan.sandboxName, plan.sandboxGeneration);
    if (!this.#container.running || this.#current(plan).phase !== "ready") throw Error("execution_lost");
    const response = await this.#container
      .getTcpPort(8080)
      .fetch("http://runtime/executions/" + plan.reservationId + path, {
        method,
        headers: { authorization: "Bearer " + control },
        redirect: "manual",
        signal: AbortSignal.timeout(method === "POST" ? 2000 : 120000),
      });
    if (response.status !== 200) throw Error("execution_lost");
    return response;
  }

  isRunning(ref: CapacityReceipt) {
    const state = this.#state();
    return (
      state?.plan.reservationId === ref.reservationId && state.phase === "ready" && this.#container.running
    );
  }

  collectOutputs(input: ReadySandbox): Promise<ArtifactReceipt[]> {
    // Shutdown and workspace deletion must wait for the last private object write.
    return this.#serialize(() => this.#collectOutputs(input));
  }

  async #collectOutputs(input: ReadySandbox): Promise<ArtifactReceipt[]> {
    const { plan, bootId } = this.#current(input);
    if (!bootId || bootId !== input.bootId) throw Error("stale_generation");
    await this.#authorize(plan);
    const saved = this.ctx.storage.sql
      .exec("SELECT digest FROM submissions WHERE execution_id=?", plan.reservationId)
      .one();
    const result = await (
      await this.#runtime(plan, "")
    ).json<{ executionId: string; digest: string; status: string; outputs: unknown; project: unknown }>();
    if (
      result.executionId !== plan.reservationId ||
      result.digest !== saved.digest ||
      !["succeeded","checkpoint"].includes(result.status)
    )
      throw Error("invalid_output");
    const store = new ObjectStore(this.env.FILES);
    const files = manifest.parse(result.outputs);
    const artifacts: ArtifactReceipt[] = [];
    for (const [i, file] of files.entries()) {
      await this.#authorize(plan);
      const response = await this.#runtime(plan, "/outputs/" + i);
      if (!response.body || response.headers.get("content-length") !== String(file.size))
        throw Error("invalid_output");
      const id = plan.threadId + "." + plan.turnId + "." + i;
      artifacts.push(await store.commitOutput(await store.stageOutput(id, file, response.body)));
    }
    if (!isNode(plan.threadId)) {
      const changes = projectChanges.parse(result.project);
      const objects = [];
      for (const [i, file] of changes.files.entries()) {
        await this.#authorize(plan);
        const key = projectKey(plan.threadId, plan.turnId, i);
        let saved = await this.env.FILES.head(key);
        if (!saved) {
          const response = await this.#runtime(plan, "/project/" + i);
          if (!response.body || response.headers.get("content-length") !== String(file.size))
            throw Error("invalid_output");
          saved =
            (await this.env.FILES.put(key, response.body, {
              onlyIf: { etagDoesNotMatch: "*" },
              sha256: file.sha256,
              customMetadata: { sha256: file.sha256 },
            })) ?? (await this.env.FILES.head(key));
        }
        if (!saved || saved.size !== file.size || saved.customMetadata?.sha256 !== file.sha256)
          throw Error("invalid_output");
        objects.push({ etag: saved.etag, objectVersion: saved.version });
      }
      await this.ctx.exports.ThreadDO.getByName(plan.threadId).stageProject(
        { ...plan, executionId: plan.reservationId, bootId },
        changes,
        objects,
      );
    }
    return artifacts;
  }

  assertStagedSnapshot(receipt: SnapshotReceipt) {
    const { plan } = this.#current(receipt);
    const [row] = this.ctx.storage.sql
      .exec<{
        receipt: string;
      }>("SELECT receipt FROM pending_snapshots WHERE allocation_key=? AND sandbox_generation=?", plan.allocationKey, plan.sandboxGeneration)
      .toArray();
    const saved = row && (JSON.parse(row.receipt) as SnapshotReceipt);
    if (!saved || saved.bootId !== receipt.bootId || saved.snapshot.id !== receipt.snapshot.id)
      throw Error("stale_generation");
  }

  // A pending snapshot never participates in restore until Thread success.
  finishAllocation(ref: CapacityReceipt, snapshotId: string | null) {
    return this.#serialize(async () => {
      const state = this.#state();
      if (!state && this.ctx.container?.running) throw Error("stop_unconfirmed");
      if (!state || state.plan.reservationId !== ref.reservationId) return;
      const { plan } = state;
      if (
        plan.ownerId !== ref.ownerId ||
        plan.threadId !== ref.threadId ||
        plan.turnId !== ref.turnId ||
        plan.generation !== ref.generation
      )
        throw Error("stale_generation");
      if (this.#container.running) {
        if (!snapshotId && state.phase === "ready")
          await this.#runtime(plan, "/cancel", "POST").catch(() => {});
        await this.#container.destroy();
      }
      if (this.#container.running) throw Error("stop_unconfirmed");
      this.ctx.storage.transactionSync(() => {
        const sql = this.ctx.storage.sql;
        this.#phase(plan, "stopped");
        if (snapshotId) {
          sql.exec(
            `INSERT OR IGNORE INTO snapshot_history(allocation_key,sandbox_generation,receipt)
            SELECT allocation_key,sandbox_generation,receipt FROM pending_snapshots
            WHERE allocation_key=? AND sandbox_generation=? AND json_extract(receipt,'$.snapshot.id')=?`,
            plan.allocationKey,
            plan.sandboxGeneration,
            snapshotId,
          );
          sql
            .exec(
              "SELECT 1 FROM snapshot_history WHERE allocation_key=? AND sandbox_generation=? AND json_extract(receipt,'$.snapshot.id')=?",
              plan.allocationKey,
              plan.sandboxGeneration,
              snapshotId,
            )
            .one();
        }
        sql.exec("DELETE FROM pending_snapshots WHERE allocation_key=?", plan.allocationKey);
      });
    });
  }

  // Retire local restore handles only after the terminal shutdown receipt.
  forgetWorkspace(ref: { threadId: string; ownerId: string }) {
    return this.#serialize(async () => {
      const state = this.#state();
      if (primarySandboxName(ref.threadId) !== this.ctx.id.name ||
          (state && (state.plan.threadId !== ref.threadId || state.plan.ownerId !== ref.ownerId)))
        throw Error("not_found");
      if (this.ctx.container?.running || (state && state.phase !== "stopped")) throw Error("stop_unconfirmed");
      this.ctx.storage.transactionSync(() => this.ctx.storage.sql.exec(
        "DELETE FROM pending_snapshots; DELETE FROM snapshot_history; DELETE FROM submissions; DELETE FROM sandbox_state;",
      ));
    });
  }

  async health(): Promise<RuntimeHealth> {
    const name = this.ctx.id.name;
    const thread = name?.slice(primarySandboxName("").length);
    if (thread !== "spike" || name !== primarySandboxName(thread) || this.#state()) throw new Error("Invalid sandbox");
    if (!this.#container.running) {
      const image = this.#checkImage(runtimeRelease);
      await this.#intercept({ownerId:"spike",threadId:thread,sandboxGeneration:1});
      await this.#start(name, 1, image, null);
    }
    return this.#poll(name, 1, runtimeRelease, readinessTimeoutMs);
  }
}
