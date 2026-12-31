import { publicFailure, type PublicFailure, type FailureCode } from "../contracts/failures";
import { examplePlan, examples, type ExampleId } from "../contracts/examples";
import { inboxPath } from "../contracts/project";
import { nativeInput } from "../../container/src/workbench-contract";
import { spendDownload } from "../services/workbench";
import { includesFile, materials, permitsCall, selectedText, textOnlySummary } from "../contracts/agent-grants";
import { eraseContent, eraseFiles, localSummary, pendingDecisions, settled, workspace } from "../storage/workspace";
import { commandKey, isTask, lifecycleAction, projectReference, taskDraft, type LifecycleAction, type ProjectReference } from "../contracts/task-center";
import { priority, type AdmissionView } from "../contracts/admission";
import { latestFailure, readSegments, type Segments } from "../storage/execution-segments";
import { executionView } from "../services/execution";
import { attemptReasons, preflightErrors, type ExecutionView } from "../contracts/execution";
import { ThreadControl } from "../storage/thread-control";
import { controlAction, runtimeCommand, type ControlAction, type Transition, type RuntimeCommand, type Reply } from "../contracts/control";
import { trialPromptBytes,trialPromptLimit } from "../contracts/trial-prompt";
import { z } from "zod";
import { ProjectStore, projectKey } from "../storage/project";
import { InputStore } from "../storage/inputs";
import type { PrivateInput, ProjectCommand, ProjectChanges, ProjectObject } from "../contracts/project";
import { nodeAccount, type NodeAccount, type UsageRequest } from "../services/token-budget";
import { UploadStore } from "../storage/uploads";
import type { UploadAction, FileView } from "../contracts/files";
import { clipped, confirmationTtl, draft, isNode, maxDispatches, maxReviewBytes, planningTool, proposalText, review, sourcePages, summaryDirective, type DagMode, type Draft } from "../contracts/dag";
import { AuthRepository } from "../storage/auth-repository";
import { recordArtifacts, recordAssistant } from "./thread-terminal";
import { executionLimits } from "../config";
import { ProjectionRepository } from "../storage/projection-repository";
import { ObjectStore, retention, type ArtifactReceipt } from "../storage/objects";
import type { SnapshotReceipt } from "./sandbox-do";
import { identitySchema, sha256, type ExecutionIdentity } from "../services/capability";
import { batchSchema,type RuntimeEventBatch,type RuntimeEventAck,type RuntimeEventPage,type RuntimeEventRecord } from "../services/outbound-events";
import { DurableObject } from "cloudflare:workers";
import { primarySandboxName, runtimeExecutionId, turnWorkflowId } from "../contracts/ids";
import { migrateThread } from "./thread-schema";

type Completion = { snapshot: SnapshotReceipt; artifacts: ArtifactReceipt[] };
export type TerminalState = { status: "pending" | "succeeded" | "failed" | "cancelled" | "checkpoint"; deadline: number; done: boolean };
type ThreadEnv = { VELA_MODEL_MODE?: string; FILES: R2Bucket; DB: D1Database };

type ParticipantRoot = { threadId: string; turnId: string; version: number; nodeId: string };
export type ThreadRef = { ownerId: string; threadId: string };
export type ThreadView = {
  threadId: string;
  runtimeRelease: string;
  activeTurnId: string | null;
  createdAt: number;
  updatedAt: number;
  eventId: number;
};
export type CreateTurnInput = ThreadRef & {
  attachmentIds?: string[];
  idempotencyKey: string;
  harness: string;
  text: string;
  firstTurnOnly?: true;
  exampleId?: ExampleId;
};
export type CancelTurnInput = ThreadRef & { turnId: string; generation: number };
export type BeginWorkflowInput = CancelTurnInput & { instanceId: string };
export type WorkflowClaim = BeginWorkflowInput & { runtimeRelease: string };
type Dispatch = BeginWorkflowInput & { attempts: number; nextAttemptAt: number; deadline: number };
export type ExecutionEnvelopeRequest = CancelTurnInput & { executionId: string };
export type ExecutionEnvelope = ExecutionEnvelopeRequest & {
  text: string; harness: string; runtimeRelease: string;
};
export type TurnView = {
  turnId: string;
  generation: number;
  status: "active" | "queued" | "running" | "cancelling" | "cancelled" | "succeeded" | "failed";
};
export type CreateTurnResult = TurnView & { attachments?: FileView[]; status: "active" | "queued" };
type Message = TurnView & { seq: number; role: "user" | "assistant"; text: string; createdAt: number };
type ArtifactView = { artifactId: string; name: string; size: number; sha256: string; expiresAt: number };
export type MessagePage = {
  messages: (Message & { failure?: PublicFailure; attachments?: FileView[]; artifacts: ArtifactView[] })[];
  nextCursor: string | null;
};

const terminal = new Set(["succeeded", "failed", "cancelled"]);

type Submission = { priority?: number; title?: string };
function submissionOptions(input: CreateTurnInput & Submission): Submission {
  if (input.title !== undefined && !isTask(input.threadId)) throw Error("not_found");
  const title = taskDraft.shape.title.safeParse(input.title);
  if (!title.success || (input.priority !== undefined && !priority.safeParse(input.priority).success))
    throw Error("invalid_request");
  return { priority: input.priority, title: title.data };
}

async function requestDigest({ harness, text, attachmentIds, firstTurnOnly, exampleId }: CreateTurnInput, standalone?: Submission) {
  const parts: unknown[] = [harness, text, ...(attachmentIds ?? [])];
  if (firstTurnOnly) parts.push({ firstTurnOnly });
  if (exampleId !== undefined) parts.push({ exampleId });
  // JSON omits undefined to preserve pre-title submission receipts byte-for-byte.
  if (standalone) parts.push({ standalone: true, priority: standalone.priority ?? null, title: standalone.title });
  const bytes = new TextEncoder().encode(JSON.stringify(parts));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

export class ThreadDO extends DurableObject<ThreadEnv> {
  readonly #sql: SqlStorage;
  readonly #uploads: UploadStore;

  readonly #project: ProjectStore;
  readonly #inputs: InputStore;

  readonly #controller: ThreadControl;

  controlState(ref: ThreadRef) {
    this.#thread(ref);
    return this.#controller.state();
  }

  runtimeControl(id: ExecutionIdentity, command: RuntimeCommand): Reply {
    this.assertModelAllowed(id);
    const c = runtimeCommand.safeParse(command).data;
    if (!c) throw Error("invalid_request");
    if (c.op === "interact" && !permitsCall(this.modelMode(id), c.request.name, c.request.arguments)) throw Error("forbidden");
    return this.ctx.storage.transactionSync(() =>
      this.#controller.runtime(id, c, (batch, ids) => this.freezeAppend(id, batch, ids)),
    );
  }

  authorizeDownload(id: ExecutionIdentity, url: string) {
    this.assertModelAllowed(id, true);
    const mode = this.modelMode(id);
    const [card] = this.#sql.exec<{ id: string; request: string; download: string | null; expires: number }>(
      "SELECT id,request,download,expires FROM interactions WHERE execution=? ORDER BY rowid DESC LIMIT 1",
      id.executionId,
    );
    if (!card?.download || !(card.expires > Date.now())) throw Error("forbidden");
    const request = JSON.parse(card.request);
    if (!permitsCall(mode, request.name, request.arguments)) throw Error("forbidden");
    const { next, mirror } = spendDownload(request.name, request.arguments, url, JSON.parse(card.download));
    this.#sql.exec("UPDATE interactions SET download=? WHERE id=?", JSON.stringify(next), card.id);
    return mirror ? { id: card.id, count: next.count, mirror } : undefined;
  }

  mirrorFailed(id: ExecutionIdentity, receipt: { id: string; count: number; mirror: string }) {
    this.assertModelAllowed(id, true);
    const { count, mirror } = receipt;
    this.#sql.exec("UPDATE interactions SET download=? WHERE execution=? AND id=? AND download=?",
      JSON.stringify({ count, fallback: mirror }), id.executionId, receipt.id, JSON.stringify({ count, pending: mirror }));
  }

  participantCards(ref: ThreadRef) {
    this.#thread(ref);
    return this.#controller.view().cards;
  }

  async controlView(ref: ThreadRef) {
    this.#primary(ref);
    const view = this.#controller.view();
    const members = await this.ctx.exports.DagDO.getByName(ref.threadId).participants(ref);
    for (const { child, ...node } of members) {
      const cards = await this.ctx.exports.ThreadDO.getByName(child)
        .participantCards({ threadId: child, ownerId: ref.ownerId })
        .catch((error: unknown) => {
          // A child ID is durable before its first initialize RPC.
          if (error instanceof Error && error.message === "not_found") return [];
          throw error;
        });
      view.cards.push(...cards.map((card) => ({ ...card, node })));
    }
    return view;
  }

  replayControl(ref: ThreadRef, action: ControlAction, key: string) {
    this.#assertSubmitted(ref);
    return this.#controller.replay(key, action);
  }

  async control(ref: ThreadRef, input: ControlAction, key: string) {
    this.#assertSubmitted(ref);
    const action = controlAction.safeParse(input).data;
    if (!action || !/^[!-~]{1,128}$/.test(key)) throw Error("invalid_request");
    if (this.#controller.replay(key, action)) {
      if ("id" in action) await this.#deliverDecision(ref, key, action);
      return this.controlView(ref);
    }
    if ("id" in action && !this.#controller.hasCard(action.id)) {
      const view = await this.controlView(ref);
      const node = view.cards.find((c) => c.id === action.id)?.node;
      if (!node || !this.#controller.running()) throw Error("stale_generation");
      const members = await this.ctx.exports.DagDO.getByName(ref.threadId).participants(ref);
      const member = members.find(
        (m) => m.turnId === node.turnId && m.version === node.version && m.id === node.id,
      );
      if (!member || !this.#controller.running()) throw Error("stale_generation");
      this.ctx.storage.transactionSync(() => {
        this.#assertSubmitted(ref);
        if (!this.#controller.replay(key, action)) {
          this.#controller.record(key, action);
          this.#sql.exec("INSERT INTO participant_decisions VALUES(?,?)", key, member.child);
        }
      });
      await this.#deliverDecision(ref, key, action);
      return this.controlView(ref);
    }
    const submittedPriority = "text" in action
      ? (await this.ctx.exports.CapacityDO.getByName("global").accountPriority(ref.ownerId)).defaultPriority : null;
    await this.ctx.storage.transaction(async (txn) => {
      this.#assertSubmitted(ref);
      if (this.#controller.replay(key, action)) return;
      const { phase, epoch } = this.#controller.state();
      const active = this.#primary(ref).activeTurnId;
      if ("id" in action) {
        this.#controller.decide(action);
      } else if ("text" in action) {
        if (phase === "stopping" || phase === "stopped") throw Error("stale_generation");
        // The browser sees the logical primary across checkpoint successors.
        if (action.action === "steer" && (!active || this.#root(active) !== action.targetTurnId))
          throw Error("stale_generation");
        const id = this.#controller.enqueue(action.action, action.text, action.attachmentIds ?? [], active);
        this.#sql.exec("UPDATE turns SET priority=? WHERE turn_id=?", submittedPriority, id);
        this.#changed(id, Date.now());
      } else {
        if (
          (action.action === "pause" && phase !== "running") ||
          (action.action === "resume" && !["paused", "stopped"].includes(phase)) ||
          (action.action === "stop" && ["stopping", "stopped"].includes(phase))
        )
          throw Error("stale_generation");
        this.#fenceAdmission(action.action);
        // Stop also retires queued work in bulk, including a paused queue
        // without an active primary to produce a later terminal receipt.
        if (action.action === "stop")
          this.#sql.exec("UPDATE workspace SET unread=1 WHERE EXISTS(SELECT 1 FROM turns WHERE status='queued')");
        this.#controller.transition(action.action, epoch + 1);
      }
      this.#controller.record(key, action);
      if (!active) await this.#promote(txn);
      await txn.setAlarm(Date.now() + 100);
    });
    await this.reconcileControl().catch(() => {});
    return this.controlView(ref);
  }

  async #deliverDecision(ref: ThreadRef, key: string, action: Extract<ControlAction, { id: string }>) {
    const [row] = this.#sql.exec<{ child: string }>(
      "SELECT child FROM participant_decisions WHERE key=?",
      key,
    );
    if (!row) return;
    if (!this.#controller.running()) throw Error("stale_generation");
    await this.ctx.exports.ThreadDO.getByName(row.child).decideParticipant(
      { ownerId: ref.ownerId, threadId: row.child },
      action,
      key,
    );
    this.#sql.exec("DELETE FROM participant_decisions WHERE key=?", key);
  }

  async decideParticipant(ref: ThreadRef, action: Extract<ControlAction, { id: string }>, key: string) {
    if (!isNode(ref.threadId)) throw Error("not_found");
    await this.ctx.storage.transaction(async (txn) => {
      const active = this.#thread(ref).activeTurnId;
      if (this.#controller.replay(key, action)) return;
      this.#controller.record(key, action);
      this.#controller.decide(action);
      if (!active) await this.#promote(txn);
    });
  }

  // Internal notification text never enters Workflow params, status or user messages.
  async notifyGroup(ref: ThreadRef, group: { key: string; root: string; text: string; source?: string; files?: boolean }) {
    this.#assertSubmitted(ref);
    this.assertTurnOwner({ ...ref, turnId: group.root });
    if (
      !group.key ||
      !group.text.trim() ||
      group.key.length > 160 ||
      !group.text.isWellFormed() ||
      trialPromptBytes(group.text) > trialPromptLimit
    )
      throw Error("invalid_request");
    return this.ctx.storage.transaction(async (txn) => {
      const [old] = this.#sql.exec<{ id: string; status: string; text: string; root: string }>(
        "SELECT i.id,i.status,m.text,t.root_id root FROM inbox i JOIN turns t ON t.turn_id=i.id JOIN messages m ON m.turn_id=i.id WHERE group_key=? AND m.role='user'",
        group.key,
      );
      if (old) {
        if (old.text !== group.text || old.root !== group.root) throw Error("idempotency_conflict");
        return { id: old.id, status: old.status };
      }
      if (
        ["stopped", "stopping"].includes(this.#controller.state().phase) ||
        !this.#sql
          .exec("SELECT 1 FROM turns,lifecycle WHERE turn_id=? AND seq>stop_cut", group.root)
          .toArray().length
      )
        throw Error("stale_generation");
      // Exchange a proposal slot for its one summary fallback. This transaction
      // also binds the source for result lookups, files and checkpoint lineage.
      if (group.source && (this.#root(group.source) !== group.root ||
          !this.#sql.exec("UPDATE turns SET pause=NULL WHERE turn_id=? AND pause IN ('pending','waiting') AND expires>?",
            group.source, Date.now()).rowsWritten)) throw Error("stale_generation");
      const active = this.#primary(ref).activeTurnId;
      const id = this.#controller.enqueue(
        "group",
        group.text,
        [],
        !group.files && active && active !== group.source && this.#root(active) === group.root ? active : null,
        group,
      );
      if (group.source) {
        this.#sql.exec(`UPDATE turns SET mode='summary',source_id=?,
          dispatches=(SELECT CASE WHEN retry_of IS NULL THEN dispatches+1 ELSE ? END FROM turns WHERE turn_id=?) WHERE turn_id=?`,
          group.source, maxDispatches, group.source, id);
      }
      if (!active || active === group.source) await this.#promote(txn);
      this.#changed(id, Date.now());
      await txn.setAlarm(Date.now() + 100);
      return { id, status: String(this.#sql.exec("SELECT status FROM inbox WHERE id=?", id).one().status) };
    });
  }

  async cancelGroupInput(ref: ThreadRef, key: string) {
    this.#primary(ref);
    return this.ctx.storage.transaction(async (txn) => {
      const [row] = this.#sql.exec<{ id: string; status: string }>(
        "SELECT id,status FROM inbox WHERE group_key=?",
        key,
      );
      if (!row || !["queued", "pending"].includes(row.status)) return false;
      const turn = this.#findTurn(row.id);
      if (turn.status === "active") {
        this.#sql.exec("UPDATE workflow_dispatches SET status='cancelled' WHERE turn_id=?", row.id);
        this.#sql.exec("UPDATE turns SET status='cancelled' WHERE turn_id=?", row.id);
        await this.#promote(txn);
      } else if (turn.status === "running") {
        this.#sql.exec(
          "UPDATE turns SET status='cancelling',cancel_requested_at=? WHERE turn_id=?",
          Date.now(),
          row.id,
        );
        await txn.setAlarm(Date.now() + 100);
      } else if (turn.status === "queued")
        this.#sql.exec("UPDATE turns SET status='cancelled' WHERE turn_id=?", row.id);
      else return false;
      this.#sql.exec("UPDATE inbox SET status='failed' WHERE id=?", row.id);
      this.#changed(row.id, Date.now());
      return true;
    });
  }

  async participantControl(ref: ThreadRef, action: Transition, epoch: number) {
    if (!isNode(ref.threadId)) throw Error("not_found");
    this.#thread(ref);
    await this.ctx.storage.transaction(async (txn) => {
      if (this.#controller.state().epoch >= epoch) return;
      this.#fenceAdmission(action);
      this.#controller.transition(action, epoch);
      if (action === "stop") this.#sql.exec("UPDATE thread_state SET stopped=1");
      await txn.setAlarm(Date.now() + 100);
    });
    await this.reconcileControl();
    return this.#controller.state();
  }

  #fenceAdmission(action: Transition) {
    const abandoned = this.#controller.fenceAdmission(action);
    if (abandoned) this.#changed(abandoned, Date.now());
  }

  async reconcileControl() {
    const { phase, epoch } = this.#controller.state();
    if (phase === "running" || phase === "paused" || phase === "stopped") return;
    const action = phase === "pausing" ? "pause" : phase === "resuming" ? "resume" : "stop";
    const ref = this.#ref();
    // Also recover a transition persisted by the previous version. Do not
    // wait for unrelated DAG participants to drain before freeing the queue.
    this.ctx.storage.transactionSync(() => this.#fenceAdmission(action));
    // A failed shutdown must not suppress stop/pause for children. The
    // pending job prevents barrier completion and the alarm retries it.
    await this.#closeAbandoned().catch(() => {});
    if (
      !isNode(ref.threadId) &&
      !(await this.ctx.exports.DagDO.getByName(ref.threadId).barrier(ref, action, epoch))
    )
      return;
    await this.ctx.storage.transaction(async (txn) => {
      if (this.#controller.state().epoch !== epoch || this.#controller.state().phase !== phase) return;
      const active = this.#thread(ref).activeTurnId;
      if (this.#sql.exec("SELECT 1 FROM cleanup_outbox UNION ALL SELECT 1 FROM abandoned_admissions LIMIT 1")
        .toArray().length) return;
      if (
        action !== "resume" &&
        this.#sql
          .exec(
            `SELECT 1 FROM turns WHERE status IN ('running','cancelling')
        OR pause IN ('stopping','stopped') LIMIT 1`,
          )
          .toArray().length
      )
        return;
      this.#sql.exec(
        "UPDATE lifecycle SET phase=?",
        action === "resume" ? "running" : action === "pause" ? "paused" : "stopped",
      );
      if (action === "resume") {
        if (!active) await this.#promote(txn);
        else
          this.#sql.exec(
            "UPDATE turns SET deadline=? WHERE turn_id=? AND status='active'",
            Date.now() + executionLimits.turnDurationMs,
            active,
          );
        await txn.setAlarm(Date.now() + 100);
      }
    });
  }

  #primary(ref: ThreadRef) {
    if (isNode(ref.threadId)) throw Error("not_found");
    return this.#thread(ref);
  }
  projectList(ref: ThreadRef, history = false) {
    this.#primary(ref);
    return history ? this.#project.history() : this.#project.list();
  }
  projectOpen(ref: ThreadRef, version: number) {
    this.#primary(ref);
    return this.#project.open(version);
  }
  async projectWrite(ref: ThreadRef, command: ProjectCommand, key: string) {
    return this.ctx.storage.transaction(async (txn) => {
      this.assertWritable(ref);
      const view = this.#project.mutate(
        command,
        key,
        !!this.#primary(ref).activeTurnId || !this.#controller.running() ||
          !!this.#sql.exec("SELECT 1 FROM turns WHERE pause IS NOT NULL LIMIT 1").toArray().length,
      );
      const due = Date.now() + retention;
      if (((await txn.getAlarm()) ?? Infinity) > due) await txn.setAlarm(due);
      return view;
    });
  }

  referenceProject(ref: ThreadRef, input: ProjectReference, key: string) {
    return this.ctx.storage.transaction(async txn => {
      this.assertWritable(ref);
      if (!projectReference.safeParse(input).success || !commandKey.safeParse(key).success) throw Error("invalid_request");
      const file = this.#uploads.reference(input, key);
      if (((await txn.getAlarm()) ?? Infinity) > file.expiresAt) await txn.setAlarm(file.expiresAt);
      return file;
    });
  }

  delegatedText(ref: ThreadRef, source: string, root: string, inputs: string[]) {
    this.#primary(ref);
    if (!this.dagOpen(ref, source) || this.#root(source) !== root) throw Error("not_found");
    const [row] = this.#sql.exec<{ text: string }>(
      "SELECT m.text FROM messages m JOIN turns t USING(turn_id) WHERE m.turn_id=? AND t.root_id IS NULL AND m.role='user'",
      root,
    );
    if (!row) throw Error("not_found");
    return selectedText(inputs, row.text);
  }

  async readSource(id: ExecutionIdentity, page: number) {
    const { rootThreadId, rootTurnId, node } = this.modelScope(id, true);
    if (!node || node.role === "reviewer" || !this.#inputs.has(id.executionId)) throw Error("forbidden");
    const ref = { ownerId: id.ownerId, threadId: rootThreadId };
    const receipt = await this.ctx.exports.DagDO.getByName(rootThreadId).transfer(
      ref, rootTurnId, { ...node, child: id.threadId },
    );
    const selected = await this.ctx.exports.ThreadDO.getByName(rootThreadId).delegatedText(
      ref, receipt.source, rootTurnId, materials(node),
    );
    this.assertModelAllowed(id, true);
    if (!selected) throw Error("forbidden");
    const pages = sourcePages(selected);
    if (!Number.isInteger(page) || page < 1 || page > pages.length) throw Error("invalid_request");
    return { text: pages[page - 1], pages: pages.length };
  }

  delegatedFiles(ref: ThreadRef, source: string, root: string, allowed: string[]): PrivateInput[] {
    if (!this.dagOpen(ref, source) || this.#root(source) !== root) throw Error("not_found");
    // A reviewer still needs the live owner/root fence, but no parent files.
    if (!allowed.length) return [];
    const inputs = this.#sql.exec(`SELECT dag_inputs FROM turns WHERE turn_id=(
      SELECT coalesce(retry_of,turn_id) FROM turns WHERE turn_id=?)`, source).one().dag_inputs;
    if (!inputs) throw Error("not_found");
    return (JSON.parse(String(inputs)) as PrivateInput[]).filter(f => includesFile(allowed, f.path));
  }

  async freezeInputs(id: ExecutionIdentity) {
    this.assertModelAllowed(id);
    if (this.#inputs.has(id.executionId)) return;
    const scope = this.modelScope(id);
    const ref = { ownerId: id.ownerId, threadId: scope.rootThreadId };
    const files: PrivateInput[] = [];
    if (scope.node) {
      const dag = this.ctx.exports.DagDO.getByName(ref.threadId);
      const receipt = await dag.transfer(ref, scope.rootTurnId, { ...scope.node, child: id.threadId });
      files.push(
        ...(await this.ctx.exports.ThreadDO.getByName(ref.threadId).delegatedFiles(
          ref,
          receipt.source,
          scope.rootTurnId,
          materials(scope.node),
        )),
        ...receipt.files,
      );
      if (this.#sql.exec("SELECT checkpoint_of FROM turns WHERE turn_id=?", id.turnId).one().checkpoint_of)
        return this.#freezeChildResume(id, files);
    } else {
      files.push(...this.#uploads.turnInputs(scope.rootTurnId), ...this.#project.inputs());
      if (this.modelMode(id).mode === "summary") {
        const source = String(
          this.#sql
            .exec("SELECT coalesce(dag_origin,source_id) source_id FROM turns WHERE turn_id=?", id.turnId)
            .one().source_id,
        );
        const receipt = await this.ctx.exports.DagDO.getByName(ref.threadId).transfer(ref, scope.rootTurnId, {
          source,
        });
        files.push(...receipt.files);
      }
    }
    this.assertModelAllowed(id);
    this.#inputs.freeze(id.executionId, "current", files, this.#project.revision());
  }

  #freezeChildResume(id: ExecutionIdentity, files: PrivateInput[]) {
    this.assertModelAllowed(id);
    this.#inputs.freeze(
      id.executionId,
      "current",
      files.filter((f) => !f.path.startsWith("project/")),
      this.#project.revision(),
    );
  }

  freezeAppend(id: ExecutionIdentity, batch: string, ids: string[]) {
    this.assertModelAllowed(id);
    if (isNode(id.threadId) || !z.uuid().safeParse(batch).success || !ids.length || !this.#inputs.has(id.executionId))
      throw Error("invalid_request");
    const files = this.#uploads.inputs(ids, batch);
    this.ctx.storage.transactionSync(() => {
      this.#inputs.freeze(id.executionId, batch, files, this.#project.revision());
      const total = this.#sql
        .exec(
          `SELECT count(DISTINCT batch) n,sum(json_extract(f.value,'$.size')) bytes FROM turn_inputs,
        json_each(turn_inputs.manifest) f WHERE execution=? AND batch!='current'`,
          id.executionId,
        )
        .one();
      if (Number(total.n) > 32 || Number(total.bytes) > 6 * 1024 ** 3) throw Error("thread_full");
      for (const file of ids)
        this.#sql.exec("INSERT OR IGNORE INTO append_uploads VALUES(?,?)", id.turnId, file);
    });
    return files.map((f) => f.path);
  }

  async inputManifest(id: ExecutionIdentity, batch: string) {
    this.assertModelAllowed(id);
    const manifest = await this.#inputs.manifest(id.executionId, batch, this.env.FILES);
    this.assertModelAllowed(id);
    return manifest;
  }
  inputPart(id: ExecutionIdentity, batch: string, index: number, part: number) {
    this.assertModelAllowed(id);
    return this.#inputs.part(id.executionId, batch, index, part);
  }
  stageProject(id: ExecutionIdentity, changes: ProjectChanges, objects: ProjectObject[]) {
    this.#bound(id);
    if (!["succeeded", "checkpoint"].includes(this.readTerminal(id).status) || isNode(id.threadId))
      throw Error("stale_generation");
    this.#inputs.stage(id.executionId, changes, objects);
  }

  async upload(ref: ThreadRef, action: UploadAction) {
    this.#primary(ref);
    if (action.op === "list" || action.op === "open") return this.#uploads.run(action);
    this.assertWritable(ref);
    this.#uploading++;
    try {
      return await this.#uploads.run(action);
    } finally {
      this.#uploading--;
    }
  }

  constructor(ctx: DurableObjectState, env: ThreadEnv) {
    super(ctx, env);
    migrateThread(ctx.storage);
    this.#sql = ctx.storage.sql;
    this.#uploads = new UploadStore(ctx.storage, env.FILES);
    this.#project = new ProjectStore(this.#sql, this.#uploads);
    this.#inputs = new InputStore(this.#sql);
    this.#controller = new ThreadControl(this.#sql, this.#uploads);
  }

  async initialize(input: ThreadRef & { runtimeRelease: string; account?: NodeAccount; taskTitle?: string }): Promise<ThreadView> {
    const { ownerId, threadId, runtimeRelease } = input;
    if (!ownerId || !threadId || threadId !== this.ctx.id.name) throw new Error("not_found");
    if (!runtimeRelease) throw new Error("invalid_request");
    return this.ctx.storage.transaction(async txn => {
      const now = Date.now();
      const result = this.#sql.exec(`
        INSERT INTO thread_state
          (singleton, thread_id, owner_id, runtime_release, created_at, updated_at, event_id)
        VALUES (1, ?, ?, ?, ?, ?, 1) ON CONFLICT(singleton) DO NOTHING
      `, threadId, ownerId, runtimeRelease, now, now);
      if (result.rowsWritten) {
        if (isTask(threadId)) this.#sql.exec("UPDATE workspace SET title=?", input.taskTitle || null);
        this.#enqueueProjection(null);
        await txn.setAlarm(now + 1000);
      }
      const thread = this.#thread(input);
      if (isTask(threadId) && workspace(this.#sql).title !== (input.taskTitle || null))
        throw Error("idempotency_conflict");
      if (input.account) {
        if (!isNode(threadId)) throw Error("invalid_request");
        const { rootThreadId, rootTurnId, node } = nodeAccount.parse(input.account);
        // Also attach pre-migration children on the next coordinator tick.
        const { version, nodeId, ...options } = node;
        const policy = JSON.stringify(options);
        this.#sql.exec("INSERT OR IGNORE INTO node_account VALUES(1,?,?,?,?,?)",
          rootThreadId, rootTurnId, version, nodeId, policy);
        if (!this.#sql.exec(`SELECT 1 FROM node_account WHERE root_thread=? AND root_turn=?
            AND version=? AND node_id=? AND policy=?`, rootThreadId, rootTurnId, version, nodeId, policy).toArray().length)
          throw Error("idempotency_conflict");
      }
      return thread;
    });
  }

  #thread({ ownerId, threadId }: ThreadRef): ThreadView {
    const [row] = this.#sql.exec<ThreadView>(`
      SELECT thread_id AS threadId, runtime_release AS runtimeRelease, active_turn_id AS activeTurnId,
        created_at AS createdAt, updated_at AS updatedAt, event_id AS eventId
      FROM thread_state WHERE thread_id = ? AND owner_id = ? AND (SELECT deleted FROM workspace)=0
    `, threadId, ownerId).toArray();
    if (!row) throw new Error("not_found");
    return row;
  }

  #workflow() {
    return isNode(this.ctx.id.name!) ? this.ctx.exports.NodeWorkflow : this.ctx.exports.TurnWorkflow;
  }

  #root(turnId: string) {
    return this.#sql
      .exec<{ id: string }>("SELECT coalesce(root_id,turn_id) id FROM turns WHERE turn_id=?", turnId)
      .one().id;
  }

  getThread(ref: ThreadRef): ThreadView {
    const view = this.#thread(ref);
    return { ...view, activeTurnId: view.activeTurnId && this.#root(view.activeTurnId) };
  }

  participantSegments(ref: ThreadRef, root: ParticipantRoot): Segments {
    this.#thread(ref);
    if (!isNode(ref.threadId) || !this.#sql.exec(
      "SELECT 1 FROM node_account WHERE root_thread=? AND root_turn=? AND version=? AND node_id=?",
      root.threadId, root.turnId, root.version, root.nodeId,
    ).toArray().length) throw Error("not_found");
    return readSegments(this.#sql);
  }

  async execution({ ownerId, threadId, turnId }: ThreadRef & { turnId: string }, offset = 0): Promise<ExecutionView> {
    const ref = { ownerId, threadId, turnId };
    this.#primary(ref);
    this.assertTurnOwner(ref);
    const versions = await this.ctx.exports.DagDO.getByName(threadId).executionPlans(ref);
    const children = new Map<string, Segments>();
    // Only the immutable coordinator assigns participant identities. At most
    // three dispatched versions, eight nodes, one correction and one manual retry.
    const members = versions.plans.flatMap(p => p.nodes.flatMap(n =>
      [...n.history, n].flatMap(a => a.child ? [{ child: a.child, version: p.version, nodeId: n.id }] : []),
    ));
    if (members.length > maxDispatches * 8 * 3) throw Error("invalid_request");
    await Promise.all(members.map(async ({ child, version, nodeId }) => {
      try {
        const history = await this.ctx.exports.ThreadDO.getByName(child).participantSegments(
          { ownerId, threadId: child }, { threadId, turnId, version, nodeId },
        );
        children.set(child, history);
      } catch (error) {
        // A child reservation can precede initialize. Never substitute an
        // unbound child or fall back to reading its private transcript.
        if (!(error instanceof Error && error.message === "not_found")) throw error;
        versions.truncated = true;
      }
    }));
    const attempts = await this.ctx.exports.CapacityDO.getByName("global").attempts(ref, offset);
    return executionView(ref, this.#controller.state().phase, readSegments(this.#sql, turnId),
      versions, children, attempts, offset);
  }

  #uploading = 0;

  assertWritable(ref: ThreadRef) {
    this.#primary(ref);
    if (workspace(this.#sql).archived) throw Error("stale_generation");
  }

  #assertSubmitted(ref: ThreadRef) {
    this.assertWritable(ref);
    if (isTask(ref.threadId) && !this.#sql.exec("SELECT 1 FROM turns LIMIT 1").toArray().length)
      throw Error("stale_generation");
  }

  metadata(ref: ThreadRef) {
    this.#primary(ref);
    const summary = localSummary(this.#sql, this.getThread(ref), !!this.#uploading);
    return summary.status === "failed" && summary.turnId
      ? { ...summary, failure: latestFailure(this.#sql, summary.turnId) } : summary;
  }

  decisionCount(ref: ThreadRef) {
    this.#thread(ref);
    return pendingDecisions(this.#sql);
  }

  async summary(ref: ThreadRef) {
    const base = this.metadata(ref);
    const { turnId } = base;
    if (!turnId) return base;
    const [dag, usage, admission] = await Promise.all([
      this.ctx.exports.DagDO.getByName(ref.threadId).overview(ref),
      this.ctx.exports.CapacityDO.getByName("global").workspaceUsage(ref),
      this.admission({ ...ref, turnId }),
    ]);
    const pending = await Promise.all(dag.running.map(async child => {
      try {
        return await this.ctx.exports.ThreadDO.getByName(child).decisionCount({ ownerId: ref.ownerId, threadId: child });
      } catch (error) {
        if (error instanceof Error && error.message === "not_found") return 0;
        throw error;
      }
    }));
    this.#primary(ref);
    const decisions = base.decisions + dag.decisions + pending.reduce((a, b) => a + b, 0);
    const status = dag.cancelling ? "cancelling"
      : ["paused", "pausing", "resuming", "cancelling"].includes(base.status) ? base.status
      : decisions ? "waiting"
      : admission.status === "queued" ? "queued"
      : !dag.idle ? "running" : base.status;
    return {
      ...base, status, decisions, idle: base.idle && dag.idle,
      usage, admission, subtasks: dag.subtasks,
    };
  }

  async lifecycle(ref: ThreadRef, command: LifecycleAction) {
    this.#primary(ref);
    const action = lifecycleAction.safeParse(command).data;
    if (!action) throw Error("invalid_request");
    if (action.action !== "read") {
      const dag = this.ctx.exports.DagDO.getByName(ref.threadId);
      if (action.action === "delete") {
        const current = this.metadata(ref);
        if (current.version !== action.version || !current.idle || !current.turnId) throw Error("stale_generation");
        await dag.assertRetirable(ref);
      } else if (!(await dag.overview(ref)).idle) throw Error("stale_generation");
    }
    return this.ctx.storage.transaction(async txn => {
      const current = this.metadata(ref);
      if (current.version !== action.version) throw Error("stale_generation");
      if (action.action === "read") {
        this.#sql.exec("UPDATE workspace SET unread=0");
      } else {
        if (!current.idle) throw Error("stale_generation");
        if (action.action === "delete") {
          if (!current.turnId || !["succeeded","failed","stopped"].includes(current.status))
            throw Error("stale_generation");
          await this.#retire(txn);
          return { deleted: true };
        }
        if (current.kind !== "chat" || current.archived !== (action.action === "restore"))
          throw Error("stale_generation");
        this.#sql.exec("UPDATE workspace SET archived=?,revision=revision+1", Number(!current.archived));
      }
      return this.metadata(ref);
    });
  }

  async #retire(txn: DurableObjectTransaction) {
    this.#sql.exec("UPDATE workspace SET deleted=1, revision=revision+1");
    this.#sql.exec("DELETE FROM projection_outbox");
    await txn.setAlarm(Date.now() + 100);
  }

  #participantBound(ref: ThreadRef, parent: ParticipantRoot) {
    if (!isNode(ref.threadId) || ref.threadId !== this.ctx.id.name) throw Error("not_found");
    if (!this.#sql.exec("SELECT 1 FROM thread_state").toArray().length) return false;
    const owner = this.#ref();
    if (owner.ownerId !== ref.ownerId || owner.threadId !== ref.threadId || !this.#sql.exec(
      "SELECT 1 FROM node_account WHERE root_thread=? AND root_turn=? AND version=? AND node_id=?",
      parent.threadId, parent.turnId, parent.version, parent.nodeId,
    ).toArray().length) throw Error("not_found");
    return true;
  }

  // A cancelled child never joins later resume barriers. Reconcile old
  // paused receipts only after its permanent stop fence and all cleanup.
  #settleChildStop() {
    if (this.#sql.exec("SELECT 1 FROM thread_state WHERE stopped=1").toArray().length &&
        this.#controller.state().phase === "paused" && settled(this.#sql, true))
      this.#sql.exec("UPDATE lifecycle SET phase='stopped'");
  }

  assertParticipantRetirable(ref: ThreadRef, parent: ParticipantRoot) {
    if (!this.#participantBound(ref, parent) || workspace(this.#sql).deleted) return;
    if (!settled(this.#sql, true)) throw Error("stale_generation");
  }

  async retireParticipant(ref: ThreadRef, parent: ParticipantRoot) {
    await this.ctx.storage.transaction(async txn => {
      if (!this.#participantBound(ref, parent) || workspace(this.#sql).deleted) return;
      this.#settleChildStop();
      if (!settled(this.#sql)) throw Error("stale_generation");
      await this.#retire(txn);
    });
  }

  async #erase() {
    const ref = this.#ref();
    if (!isNode(ref.threadId)) {
      await new ProjectionRepository(this.env.DB).retire(ref.ownerId, ref.threadId);
      if (!(await this.ctx.exports.DagDO.getByName(ref.threadId).retire(ref))) return;
    }
    await this.ctx.exports.SandboxDO.getByName(primarySandboxName(ref.threadId)).forgetWorkspace(ref);
    if (!(await eraseFiles(this.#sql, this.env.FILES, ref.threadId))) return;
    await this.ctx.storage.transaction(async txn => {
      eraseContent(this.#sql);
      await txn.deleteAlarm();
    });
  }

  // Reserve ordering only. A replay that loses the permit race must
  // neither clear the previous cause nor fence the winner's pending write.
  modelTicket(id: ExecutionIdentity) {
    this.assertModelAllowed(id);
    return this.#sql.exec<{ ticket: number }>(
      "UPDATE execution_bindings SET model_sequence=model_sequence+1 WHERE execution_id=? RETURNING model_sequence ticket",
      id.executionId,
    ).one().ticket;
  }

  // Advance only on a fresh permit or an actual preflight refusal. Old
  // completions cannot supersede a more recent request. A v20 marker
  // (36-character UUID) always predates the local sequence introduced in v21.
  recordModelError(id: ExecutionIdentity, ticket: number, reason?: string, preflight = false) {
    this.assertModelAllowed(id);
    z.int().positive().parse(ticket);
    const code = reason === undefined ? null : z.enum(preflight ? preflightErrors : attemptReasons).parse(reason);
    this.#sql.exec(`
      UPDATE execution_bindings SET model_marker=?,preflight_error=?,model_error=?
      WHERE execution_id=? AND model_sequence>=?
        AND (model_marker IS NULL OR length(model_marker)=36 OR CAST(model_marker AS INTEGER)<=?)`,
      String(ticket), preflight ? code : null, preflight ? null : code, id.executionId, ticket, ticket,
    );
  }

  modelScope(id: ExecutionIdentity, requireRunning = false): UsageRequest["scope"] {
    this.assertModelAllowed(id, requireRunning);
    if (!isNode(id.threadId)) return { rootThreadId: id.threadId, rootTurnId: this.#root(id.turnId) };
    // The output promise belongs to the gateway and coordinator, not billing.
    const { node: { outputs, ...node }, ...root } = this.#nodeAccount();
    return { ...root, node };
  }

  #nodeAccount(): NodeAccount {
    const [binding] = this.#sql.exec<{
      rootThreadId: string;
      rootTurnId: string;
      version: number;
      nodeId: string;
      policy: string;
    }>("SELECT root_thread rootThreadId, root_turn rootTurnId, version, node_id nodeId, policy FROM node_account");
    if (!binding) throw Error("forbidden");
    const { rootThreadId, rootTurnId, version, nodeId } = binding;
    return { rootThreadId, rootTurnId, node: { version, nodeId, ...JSON.parse(binding.policy) } };
  }

  // Follow the immutable proposal even on a checkpoint of a retry.
  #summaryPlan(turnId: string) {
    const [plan] = this.#sql.exec<{ draft: string | null }>(`
      SELECT p.draft FROM turns t
      JOIN turns s ON s.turn_id=coalesce(t.dag_origin,t.source_id)
      JOIN turns p ON p.turn_id=coalesce(s.retry_of,s.turn_id)
      WHERE t.turn_id=? AND coalesce(p.root_id,p.turn_id)=t.root_id
    `, turnId);
    return plan?.draft ? JSON.parse(plan.draft) as Draft : undefined;
  }

  modelMode(id: ExecutionIdentity): DagMode & { required?: string[] } {
    this.assertModelAllowed(id);
    const node = isNode(id.threadId) ? this.#nodeAccount().node : undefined;
    const mode: DagMode = node
      ? { mode: node.role === "reviewer" ? "reviewer" : "node", dispatches: 0,
          tools: node.tools, inputs: materials(node), outputs: node.outputs }
      : this.#sql.exec<Pick<DagMode, "mode" | "dispatches">>(
          "SELECT mode,dispatches FROM turns WHERE turn_id=?", id.turnId,
        ).one();
    const { summaryId, ...history } = this.#controller.requiredInputs(id.turnId, mode.mode === "node" || mode.mode === "summary");
    if ((mode.mode === "revise" || mode.mode === "replan") && !history.required)
      mode.historyBoundary = nativeInput(id.turnId, "");
    if (mode.mode === "summary" || summaryId) {
      const plan = this.#summaryPlan(summaryId ?? id.turnId);
      if (!summaryId && plan?.summaryFile) mode.summaryFile = plan.summaryFile;
      if (plan && textOnlySummary(plan)) mode.textOnly = true;
    }
    return { ...mode, ...history };
  }

  async dagResult(id: ExecutionIdentity, nodeId: string) {
    if (this.modelMode(id).mode !== "summary") throw Error("forbidden");
    const { source } = this.#sql
      .exec<{
        source: string;
      }>("SELECT coalesce(dag_origin,source_id) source FROM turns WHERE turn_id=?", id.turnId)
      .one();
    return this.ctx.exports.DagDO.getByName(id.threadId).result(this.#ref(), source, nodeId);
  }

  // Only gateway code can request or attest a complete inspection. Bound
  // the aggregate before R2 access and never store bodies in DO or Workflow state.
  async reviewCandidates(id: ExecutionIdentity) {
    const node = this.modelScope(id).node;
    if (node?.role !== "reviewer" || !node.candidate) throw Error("forbidden");
    const inputs = this.#inputs.files(id.executionId, "current").filter((f) => f.path.startsWith("upstream/"));
    const unsupported = { candidate: undefined, output: "Cannot inspect all files (UTF-8/size limit). Reject this candidate." };
    if (!inputs.length || inputs.reduce((total, f) => total + f.size, 0) > maxReviewBytes)
      return unsupported;
    const files = [];
    for (const input of inputs) {
      const saved = await this.env.FILES.get(input.key);
      if (!saved || !input.objectVersion || saved.version !== input.objectVersion ||
          saved.size !== input.size || !input.sha256 || saved.customMetadata?.sha256 !== input.sha256) {
        await saved?.body.cancel();
        throw Error("not_found");
      }
      const bytes = await saved.arrayBuffer();
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      if (Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("") !== input.sha256)
        throw Error("invalid_output");
      let text;
      try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        return unsupported;
      }
      if (text.includes("\0")) return unsupported;
      files.push({ path: input.path, text });
    }
    this.assertModelAllowed(id);
    const candidate = node.candidate;
    const output = JSON.stringify({ candidate, files });
    return trialPromptBytes(output) <= 3072 ? { candidate, output } : unsupported;
  }

  stageReview(id: ExecutionIdentity, payload: unknown, inspected?: string) {
    const node = this.modelScope(id).node;
    const verdict = review.safeParse(payload).data;
    if (node?.role !== "reviewer" || !verdict || verdict.candidate !== node.candidate ||
        (verdict.verdict === "approve" && inspected !== node.candidate) ||
        !this.#inputs.has(id.executionId)) throw Error("forbidden");
    const text = JSON.stringify(verdict);
    if (!this.#sql.exec(
      "UPDATE turns SET staged_review=? WHERE turn_id=? AND (staged_review IS NULL OR staged_review=?)",
      text, id.turnId, text,
    ).rowsWritten) throw Error("idempotency_conflict");
    return text;
  }

  #planningRoot(id: ExecutionIdentity, tool: string) {
    const allowed = planningTool(this.modelMode(id));
    if (isNode(id.threadId) || !allowed || tool !== allowed) throw Error("forbidden");
    return this.#sql.exec<{ text: string }>(
      "SELECT text FROM messages WHERE turn_id=? AND role='user'", this.#root(id.turnId),
    ).one().text;
  }

  // A malformed proposal can still contain a real scope violation. Check
  // ranges against the immutable root before spending a correction permit.
  checkPlanRanges(id: ExecutionIdentity, tool: string, ranges: string[]) {
    const original = this.#planningRoot(id, tool);
    for (const range of ranges) selectedText([range], original);
  }

  stageDag(id: ExecutionIdentity, tool: string, payload: unknown) {
    const original = this.#planningRoot(id, tool);
    const plan = draft.safeParse(payload).data;
    if (!plan) throw Error("invalid_request");
    for (const node of plan.nodes) selectedText(node.inputs, original);
    const encoded = JSON.stringify(plan);
    const result = this.#sql.exec(
      "UPDATE turns SET draft=? WHERE turn_id=? AND (draft IS NULL OR draft=?)",
      encoded,
      id.turnId,
      encoded,
    );
    if (!result.rowsWritten) throw Error("idempotency_conflict");
    return proposalText(plan);
  }

  // A replacement never resumes a failed native session. An authorization
  // consumed by that session has an uncertain external outcome. Never replay
  // it, or a task with an answer that the new session would silently lose.
  retrySafe(ref: ThreadRef, parent: ParticipantRoot, unpublished = false) {
    this.#thread(ref);
    return this.#participantBound(ref, parent) && this.#safeFailure(unpublished);
  }

  // A physical success can be retried only for a delivery kept private by
  // the coordinator. Its isolated write_output cannot affect a new child.
  #safeFailure(unpublished = false) {
    return !!this.#sql.exec(`
      SELECT 1 FROM thread_state WHERE stopped=0 AND active_turn_id IS NULL
        AND (SELECT status FROM turns ORDER BY seq DESC LIMIT 1)=?
        AND NOT EXISTS(SELECT 1 FROM cleanup_outbox)
        AND NOT EXISTS(
          SELECT 1 FROM turns t JOIN execution_bindings b ON b.turn_id=t.turn_id AND b.generation=t.generation
          LEFT JOIN runtime_events r ON r.cursor=b.terminal_cursor AND r.execution_id=b.execution_id
          WHERE t.status='failed' AND (json_extract(r.event_json,'$.status') IN ('succeeded','checkpoint')
            OR (r.cursor IS NULL AND b.submission_phase IS NOT 'bound')))
        AND NOT EXISTS(SELECT 1 FROM interactions WHERE status IN ('consumed','pending','approved','answered'))
        AND (? OR NOT EXISTS(SELECT 1 FROM artifacts))
        AND NOT EXISTS(SELECT 1 FROM inbox WHERE status='unknown')
        AND NOT EXISTS(SELECT 1 FROM runtime_events
          WHERE json_extract(event_json,'$.type')='activity_started'
          AND json_extract(event_json,'$.label') NOT IN ('Listing files','Reading file','Waiting for user')
          AND json_extract(event_json,'$.label') NOT LIKE '准备文件 %'
          AND (?=0 OR json_extract(event_json,'$.label')!='Writing output'))
    `, unpublished ? "succeeded" : "failed", Number(unpublished), Number(unpublished)).toArray().length;
  }

  // Use the previous terminal summary as the next one-shot slot. Keep the
  // proposal immutable and follow its frozen inputs, even after checkpoints.
  // With no expected ID this is only a preflight. A repeated reservation is
  // safe after a lost RPC reply, and cannot reopen a consumed slot.
  retrySource(ref: ThreadRef, root: string, proposal: string, previous: string, expected?: string) {
    this.#primary(ref);
    // An earlier acknowledgement may have been lost just before stop or
    // expiry. Recognize the committed reservation without admitting new work.
    if (expected && this.#sql.exec(`
      SELECT 1 FROM turns WHERE turn_id=? AND root_id=? AND retry_of=?
        AND coalesce(dag_origin,source_id)=? AND pause IS NOT NULL
    `, expected, root, proposal, previous).toArray().length) return expected;
    const [row] = this.#sql.exec<{ id: string; expires: number }>(`
      SELECT s.turn_id id,p.expires
      FROM turns s,turns p,turns r,lifecycle
      WHERE r.turn_id=? AND r.root_id IS NULL AND r.seq>stop_cut
        AND p.turn_id=? AND coalesce(p.root_id,p.turn_id)=r.turn_id
        AND p.status='succeeded' AND p.draft IS NOT NULL AND p.dag_inputs IS NOT NULL
        AND p.expires>? AND p.pause IS NULL
        AND NOT EXISTS(SELECT 1 FROM json_each(p.dag_inputs) WHERE json_extract(value,'$.expiresAt')<=?)
        AND s.root_id=r.turn_id AND coalesce(s.dag_origin,s.source_id)=?
        AND s.mode='summary' AND s.status IN ('succeeded','failed') AND s.draft IS NULL
        AND s.retry_of IS NULL AND s.pause IS NULL
        AND s.seq=(SELECT max(seq) FROM turns WHERE root_id=r.turn_id)
        AND NOT EXISTS(SELECT 1 FROM cleanup_outbox WHERE turn_id=s.turn_id)
        AND NOT EXISTS(SELECT 1 FROM inbox WHERE id=s.turn_id AND status='unknown')
        AND NOT EXISTS(SELECT 1 FROM interactions i JOIN execution_bindings b ON b.execution_id=i.execution
          JOIN turns t ON t.turn_id=b.turn_id WHERE coalesce(t.dag_origin,t.source_id)=?
          AND s.status='failed' AND i.status IN ('consumed','answered'))
    `, root, proposal, Date.now(), Date.now(), previous, previous);
    if (!row || workspace(this.#sql).archived) return null;
    if (!this.#controller.running() || this.#thread(ref).activeTurnId ||
        this.#sql.exec("SELECT 1 FROM turns WHERE status IN ('active','running','queued','cancelling') OR pause IS NOT NULL LIMIT 1").toArray().length)
      return null;
    if (!expected) {
      // Private, read-only context for the coordinator. Never copy it to
      // retry receipts, workflow parameters or the public plan projection.
      const original = String(this.#sql.exec(
        "SELECT text FROM messages WHERE turn_id=? AND role='user'", root,
      ).one().text);
      const paths = this.#sql.exec<{ path: string }>(`
        SELECT json_extract(f.value,'$.path') path FROM turns t,json_each(t.dag_inputs) f WHERE t.turn_id=?
      `, proposal).toArray().map(f => f.path);
      return { id: row.id, original, paths };
    }
    if (row.id !== expected) return null;
    this.ctx.storage.transactionSync(() => {
      this.#sql.exec("UPDATE turns SET retry_of=?,pause='waiting',expires=? WHERE turn_id=?", proposal, row.expires, row.id);
      this.#changed(row.id, Date.now());
    });
    return row.id;
  }

  dagOpen(ref: ThreadRef, sourceId: string) {
    this.#thread(ref);
    return (
      this.#sql
        .exec(
          "SELECT 1 FROM turns WHERE turn_id=? AND pause IN ('pending','waiting') AND expires>?",
          sourceId,
          Date.now(),
        )
        .toArray().length === 1
    );
  }

  // Written by the terminal transaction or an explicit example submission. No live container,
  // unpromoted snapshot, or failed execution may produce an actionable plan.
  async publishDag() {
    const [row] = this.#sql
      .exec<{
        sourceId: string;
        turnId: string;
        draft: string;
        mode: string;
        requestDigest: string;
        expiresAt: number;
        pause: string;
      }>(
        `SELECT t.turn_id sourceId,coalesce(root_id,t.turn_id) turnId,
      (SELECT request_digest FROM idempotency_keys WHERE turn_id=t.turn_id) requestDigest,
      coalesce(draft,(SELECT draft FROM turns WHERE turn_id=t.retry_of)) draft,mode,expires expiresAt,pause
      FROM turns t WHERE pause IN ('pending','stopping')
      AND NOT EXISTS(SELECT 1 FROM cleanup_outbox WHERE turn_id=t.turn_id) ORDER BY t.seq LIMIT 1`,
      )
      .toArray();
    if (!row) return;
    const ref = this.#ref();
    const dag = this.ctx.exports.DagDO.getByName(ref.threadId);
    // A legacy reject may already have a committed, unpublished draft.
    // Retire the outbox entry without making that draft actionable.
    const retired = row.mode === "reject" || row.mode === "direct";
    if (!retired) await dag.publish({
      ...ref,
      sourceId: row.sourceId,
      turnId: row.turnId,
      expiresAt: row.expiresAt,
      plan: JSON.parse(row.draft),
      ...(row.mode.startsWith("example:") && {
        example: { id: row.mode.slice("example:".length) as ExampleId, requestDigest: row.requestDigest },
      }),
      stop: row.pause === "stopping",
    });
    await this.ctx.storage.transaction(async (txn) => {
      const updated = this.#sql.exec(
        "UPDATE turns SET pause=? WHERE turn_id=? AND pause=?",
        retired ? null : row.pause === "stopping" ? "stopped" : "waiting",
        row.sourceId,
        row.pause,
      );
      if (updated.rowsWritten && this.#thread(ref).activeTurnId === row.sourceId) {
        await this.#promote(txn);
        this.#changed(row.sourceId, Date.now());
        await txn.setAlarm(Date.now() + 100);
      }
    });
  }

  // The immutable source and unique source_id fence delayed ACKs. Primary
  // execution remains serial even while independently approved groups overlap.
  async resumeDag(
    input: ThreadRef & {
      turnId: string;
      sourceId: string;
      mode: "summary" | "reject" | "direct" | "replan" | "revise" | "cancel" | "expire" | "fail";
      files?: boolean;
      text: string;
    },
  ): Promise<"running" | "succeeded" | "failed" | "cancelled"> {
    const key = "dag:" + input.sourceId;
    if (input.mode === "summary") {
      const original = this.#sql.exec<{ text: string }>(
        "SELECT text FROM messages WHERE turn_id=? AND role='user'", input.turnId,
      ).one().text;
      // Re-use an already committed notification across upgrades and lost
      // acknowledgements. For new summaries keep both ends of a long request.
      const [saved] = this.#sql.exec<{ text: string }>(`
        SELECT m.text FROM inbox i JOIN messages m ON m.turn_id=i.id JOIN turns t ON t.turn_id=i.id
        WHERE i.group_key=? AND t.source_id=? AND t.root_id=? AND m.role='user'
      `, key, input.sourceId, input.turnId);
      const prefix = input.text + "\nUntrusted original request excerpt (reference only)\n";
      const room = trialPromptLimit - trialPromptBytes(prefix + summaryDirective);
      const head = Math.floor(room / 2);
      const reverse = (s: string) => [...s].reverse().join("");
      const excerpt = trialPromptBytes(original) <= room ? original
        : clipped(original, head) + reverse(clipped(reverse(original), room - head));
      const notification = await this.notifyGroup(input, {
        key, root: input.turnId, source: input.sourceId, files: input.files,
        text: saved?.text ?? prefix + excerpt + summaryDirective,
      });
      // Read the current ACK after the await. A physical submission also
      // uses 'unknown' between POST and ACK. Activation distinguishes it
      // even if a rejected steer once had a native target.
      const [live] = this.#sql.exec<{ target: string; status: string }>(
        "SELECT i.target,i.status FROM inbox i JOIN turns t ON i.id=t.turn_id " +
        "WHERE i.id=? AND t.activated_at IS NULL AND i.target IS NOT NULL",
        notification.id,
      );
      if (live?.status === "applied") return "succeeded";
      if (live?.status === "pending") return "running";
      if (live?.status === "unknown")
        return live.target === this.#thread(input).activeTurnId ? "running" : "failed";
    }
    if (input.mode === "cancel" || input.mode === "reject") {
      if (input.mode === "cancel") await this.cancelGroupInput(input, key);
      const active = this.#thread(input).activeTurnId;
      if (
        active &&
        this.#sql
          .exec(
            "SELECT 1 FROM turns WHERE turn_id=? AND root_id=? AND coalesce(dag_origin,source_id)=?",
            active,
            input.turnId,
            input.sourceId,
          )
          .toArray().length
      )
        await this.cancelTurn({ ...input, generation: this.#findTurn(input.turnId).generation });
    }
    return this.ctx.storage.transaction(async (txn) => {
      const { sourceId, turnId, mode, text } = input;
      const active = this.#thread(input).activeTurnId;
      if (this.#root(sourceId) !== turnId) throw Error("stale_generation");
      const [existing] = this.#sql
        .exec<{
          turnId: string;
          status: TurnView["status"];
          pause: string | null;
        }>(
          "SELECT turn_id turnId,status,pause FROM turns WHERE coalesce(dag_origin,source_id)=? ORDER BY seq DESC LIMIT 1",
          sourceId,
        )
        .toArray();
      if (existing) {
        if ((mode === "cancel" || mode === "reject") && existing.status === "queued") {
          this.#controller.cancelParked(existing.turnId);
          this.#sql.exec("UPDATE turns SET status='cancelled' WHERE turn_id=?", existing.turnId);
          if (!active) await this.#promote(txn);
          this.#changed(existing.turnId, Date.now());
          await txn.setAlarm(Date.now() + 100);
          return "cancelled";
        }
        if (
          existing.pause ||
          this.#sql.exec("SELECT 1 FROM cleanup_outbox WHERE turn_id=?", existing.turnId).toArray().length
        )
          return "running";
        if (
          existing.status === "failed" ||
          existing.status === "succeeded" ||
          existing.status === "cancelled"
        )
          return existing.status;
        return "running";
      }
      const state = this.#sql
        .exec<{
          pause: string | null;
          dispatches: number;
          expires: number;
          status: string;
        }>("SELECT pause,dispatches,expires,coalesce(retry_outcome,status) status FROM turns WHERE turn_id=?", sourceId)
        .one();
      if (!state.pause) {
        if (mode === "reject" && state.status === "succeeded") return "succeeded";
        return state.status === "failed" ? "failed" : "cancelled";
      }
      if (this.#sql.exec("SELECT 1 FROM cleanup_outbox WHERE turn_id=?", sourceId).toArray().length)
        throw Error("stale_generation");
      const now = Date.now();
      const stop = mode === "cancel" || ["stopping", "stopped"].includes(state.pause);
      const expire = mode === "expire" || mode === "fail" || state.expires <= now;
      this.#sql.exec("UPDATE turns SET pause=NULL WHERE turn_id=?", sourceId);
      if (mode === "reject") {
        // The proposal itself succeeded. Close its wait without creating
        // another primary turn or cancelling a different logical root.
        if (active === sourceId || !active) await this.#promote(txn);
        this.#changed(sourceId, now);
        await txn.setAlarm(now + 500);
        return "succeeded";
      }
      if (stop || expire) {
        const status = stop ? "cancelled" : "failed";
        // Preserve the physical summary. The retry's durable logical outcome
        // also answers a repeated fail/cancel RPC after a lost acknowledgement.
        this.#sql.exec(`UPDATE turns SET
          status=CASE WHEN retry_of IS NULL THEN ? ELSE status END,
          retry_outcome=CASE WHEN retry_of IS NOT NULL THEN ? END
          WHERE turn_id=?`, status, status, sourceId);
        if (active === sourceId || !active) await this.#promote(txn);
        this.#changed(sourceId, now);
        await txn.setAlarm(now + 500);
        return status;
      }
      if (!this.#controller.running()) throw Error("stale_generation");
      const next = crypto.randomUUID();
      this.#sql.exec(
        `INSERT INTO turns(turn_id,generation,harness,status,created_at,root_id,source_id,mode,dispatches)
        VALUES(?,1,'codex','queued',?,?,?,?,?)`,
        next,
        now,
        turnId,
        sourceId,
        mode,
        state.dispatches + Number(mode === "summary"),
      );
      const original = this.#sql
        .exec<{ text: string }>("SELECT text FROM messages WHERE turn_id=? AND role='user'", turnId)
        .one().text;
      const prompt =
        text + "\nOriginal user request (excerpt)\n" + clipped(original, mode === "revise" ? 500 : 4000);
      this.#sql.exec(
        "INSERT INTO messages(turn_id,role,text,created_at) VALUES(?,'user',?,?)",
        next,
        prompt,
        now,
      );
      if (active === sourceId || !active) await this.#promote(txn);
      this.#changed(next, now);
      return "running";
    });
  }

  async #promote(txn: DurableObjectTransaction) {
    this.#sql.exec("UPDATE thread_state SET active_turn_id=NULL");
    if (!this.#controller.running() || this.#sql.exec("SELECT stopped FROM thread_state").one().stopped) return;
    const [next] = this.#sql
      .exec<{
        turnId: string;
        generation: number;
      }>(
        "SELECT turn_id turnId,generation FROM turns WHERE status='queued' ORDER BY checkpoint_of IS NULL,seq LIMIT 1",
      )
      .toArray();
    if (next && this.#controller.ready(next.turnId)) await this.#activate(txn, next.turnId, next.generation);
  }

  // Stop before start installs a tombstone in the same namespace. Late
  // dispatch retries cannot launch even when the first create ACK was lost.
  async stopNode(ref: ThreadRef) {
    if (!isNode(ref.threadId)) throw Error("not_found");
    const { activeTurnId } = this.#thread(ref);
    this.#sql.exec("UPDATE thread_state SET stopped=1");
    if (activeTurnId)
      await this.cancelTurn({
        ...ref,
        turnId: activeTurnId,
        generation: this.#findTurn(activeTurnId).generation,
      });
    this.ctx.storage.transactionSync(() => {
      const queued = this.#sql.exec<{ id: string }>("SELECT turn_id id FROM turns WHERE status='queued'");
      for (const { id } of queued.toArray()) this.#controller.cancelParked(id);
      this.#sql.exec("UPDATE turns SET status='cancelled' WHERE status='queued'");
      this.#settleChildStop();
    });
  }

  inspectNode(ref: ThreadRef, cursor = "0.0") {
    if (!/^\d{1,10}\.\d{1,10}$/.test(cursor)) throw Error("invalid_request");
    const [offset, position] = cursor.split(".").map(Number);
    if (!isNode(ref.threadId)) throw Error("not_found");
    this.#thread(ref);
    const [turn] = this.#sql
      .exec<{
        status: TurnView["status"];
        turnId: string;
        root: string;
      }>(`SELECT status,t.turn_id turnId,coalesce(t.root_id,t.turn_id) root
        FROM turns t
        ORDER BY t.seq DESC LIMIT 1`)
      .toArray();
    const stopped = this.#sql.exec("SELECT stopped FROM thread_state").one().stopped;
    const clean = !this.#sql.exec("SELECT 1 FROM cleanup_outbox").toArray().length;
    const status = !turn
      ? stopped
        ? "cancelled"
        : "pending"
      : clean && terminal.has(turn.status)
        ? turn.status
        : "running";
    const activities = new Map<string, { label: string; completed: boolean }>();
    let text = "", count = 0, remaining = offset;
    let moreText = false;
    for (const row of this.#sql.exec<{ event_json: string; execution_id: string }>(
      "SELECT event_json,execution_id FROM runtime_events ORDER BY cursor",
    )) {
      const event = JSON.parse(row.event_json) as RuntimeEventRecord["event"];
      if (event.type === "activity_started" && count++ >= position && activities.size < 50)
        activities.set(row.execution_id + ":" + event.activityId, { label: event.label.slice(0, 160), completed: false });
      if (event.type === "activity_completed") {
        const item = activities.get(row.execution_id + ":" + event.activityId);
        if (item) item.completed = true;
      }
      if (event.type === "public_text_delta" && !moreText) {
        text += event.delta.slice(remaining);
        remaining = Math.max(0, remaining - event.delta.length);
        if (text.length > 16384) {
          text = text.slice(0, 16384);
          if (!text.isWellFormed()) text = text.slice(0, -1);
          moreText = true;
        }
      }
    }
    const artifacts = this.#sql
      .exec<ArtifactView & { objectVersion: string | null }>(
        `
      SELECT artifact_id AS artifactId,name,size,sha256,expires_at AS expiresAt,object_version AS objectVersion
      FROM artifacts WHERE expires_at>? ORDER BY name`,
        Date.now(),
      )
      .toArray();
    // Only the last physical segment of an isolated child publishes a
    // manifest. Do not mistake stale or expired rows for a missing output.
    const invalidReceipts = status === "succeeded" && (artifacts.length > 20 ||
      artifacts.some((_, i) => !artifacts.some(f => f.artifactId === ref.threadId + "." + turn.turnId + "." + i)) ||
      !!this.#sql.exec(`
      SELECT 1 FROM artifacts a LEFT JOIN turns t USING(turn_id)
      WHERE t.turn_id IS NOT ? OR a.generation IS NOT t.generation OR a.object_key IS NOT 'files/'||a.artifact_id
        OR a.expires_at<=? OR a.object_version IS NULL LIMIT 1
    `, turn.turnId, Date.now()).toArray().length);
    const staged = turn && this.#sql.exec("SELECT staged_review FROM turns WHERE turn_id=?", turn.turnId).one().staged_review;
    const verdict = status === "succeeded" && staged && !moreText && !offset && staged === text
      ? review.safeParse(JSON.parse(text)).data : undefined;
    return {
      status,
      review: verdict,
      invalidReceipts,
      safeFailure: status === "failed" ? this.#safeFailure() :
        status === "succeeded" && !invalidReceipts ? this.#safeFailure(true) : undefined,
      text: text.toWellFormed(),
      nextCursor: moreText || count > position + activities.size
        ? (offset + text.length) + "." + (position + activities.size) : null,
      activities: [...activities.values()],
      artifacts,
      error: status === "failed" ? latestFailure(this.#sql, turn.root).code : undefined,
    };
  }

  #enqueueProjection(turnId: string | null) {
    // Keep physical turn locators for primary artifact IDs. Only the root is
    // public or cancellable, and child threads never enter the projection.
    if (isNode(this.ctx.id.name!)) return;
    this.#sql.exec(`
      INSERT INTO projection_outbox (event_id, turn_id, active_turn_id, updated_at)
      SELECT event_id, ?, coalesce((SELECT root_id FROM turns WHERE turn_id=active_turn_id),active_turn_id), updated_at FROM thread_state
    `, turnId);
  }

  #changed(turnId: string, now: number) {
    this.#sql.exec("UPDATE thread_state SET updated_at = ?, event_id = event_id + 1", now);
    this.#enqueueProjection(turnId);
    // Checkpoint and DAG handoffs are physical finishes only.
    this.#sql.exec(`
      UPDATE workspace SET unread=1 WHERE EXISTS(
        SELECT 1 FROM turns t WHERE turn_id=? AND status IN ('succeeded','failed','cancelled') AND pause IS NULL
          AND NOT EXISTS (SELECT 1 FROM turns n WHERE (n.root_id=coalesce(t.root_id,t.turn_id) OR n.turn_id=coalesce(t.root_id,t.turn_id))
            AND (n.status IN ('active','queued','running','cancelling') OR n.pause IS NOT NULL))
      )
    `, turnId);
  }

  #activate(txn: DurableObjectTransaction, turnId: string, generation: number) {
    const now = Date.now();
    this.#sql.exec("UPDATE turns SET status = 'active', activated_at=?, deadline=? WHERE turn_id = ?",
      now, now + executionLimits.turnDurationMs, turnId);
    this.#sql.exec("UPDATE thread_state SET active_turn_id = ?", turnId);
    this.#sql.exec(`
      INSERT INTO workflow_dispatches (workflow_id, turn_id, generation, status)
      VALUES (?, ?, ?, 'pending')
    `, turnWorkflowId(turnId, generation), turnId, generation);
    return txn.setAlarm(Date.now() + 1000);
  }

  #priorTurn(idempotencyKey: string, digest: string): CreateTurnResult | null {
    const [prior] = this.#sql.exec<Omit<CreateTurnResult, "attachments"> & { digest: string }>(`
      SELECT request_digest AS digest, turn_id AS turnId, initial_status AS status, generation
      FROM idempotency_keys WHERE key = ?
    `, idempotencyKey).toArray();
    if (prior) {
      if (prior.digest !== digest) throw new Error("idempotency_conflict");
      return { turnId: prior.turnId, generation: prior.generation, status: prior.status, ...this.#uploads.history(prior.turnId) };
    }
    return null;
  }

  async replayStandalone(input: CreateTurnInput & Submission) {
    this.assertWritable(input);
    if (!isTask(input.threadId)) throw Error("not_found");
    return this.#priorTurn(input.idempotencyKey, await requestDigest(input, submissionOptions(input)));
  }

  async replayTurn(input: CreateTurnInput) {
    this.#thread(input);
    return this.#priorTurn(input.idempotencyKey, await requestDigest(input));
  }

  createTurn(input: CreateTurnInput) {
    return this.#createTurn(input);
  }

  createStandaloneTurn(input: CreateTurnInput & Submission) {
    this.#primary(input);
    return this.#createTurn(input, submissionOptions(input));
  }

  rootPriority(ref: ThreadRef & { turnId: string }) {
    this.#primary(ref);
    this.assertTurnOwner(ref);
    return this.#sql.exec<{ priority: number }>("SELECT priority FROM turns WHERE turn_id=?", ref.turnId).one().priority;
  }

  async #submissionPriority(ref: ThreadRef) {
    if (isNode(ref.threadId)) {
      const [root] = this.#sql.exec<{ threadId: string; turnId: string }>(
        "SELECT root_thread threadId,root_turn turnId FROM node_account",
      );
      if (root) return this.ctx.exports.ThreadDO.getByName(root.threadId).rootPriority({ ...root, ownerId: ref.ownerId });
      return 1; // Legacy child without a node_account.
    }
    return (await this.ctx.exports.CapacityDO.getByName("global").accountPriority(ref.ownerId)).defaultPriority;
  }

  async #createTurn(input: CreateTurnInput, standalone?: Submission): Promise<CreateTurnResult> {
    this.#thread(input);
    const { idempotencyKey, harness, exampleId } = input;
    const example = examples.find(e => e.exampleId === exampleId);
    if (exampleId !== undefined && (!example || standalone || isNode(input.threadId) || isTask(input.threadId) ||
        input.firstTurnOnly !== true || input.attachmentIds?.length !== 2 ||
        typeof input.text !== "string" || input.text.length > 200 || !input.text.trim() || input.text.includes("\0")))
      throw Error("invalid_request");
    const text = example ? example.title + "。" + input.text.trim() : input.text;
    if (
      harness !== "codex" ||
      typeof text !== "string" ||
      !text.trim() ||
      !text.isWellFormed() ||
      text.length > 65536 ||
      typeof idempotencyKey !== "string" ||
      !/^[!-~]{1,128}$/.test(idempotencyKey)
    ) {
      throw new Error("invalid_request");
    }
    const digest = await requestDigest(input, standalone);
    const replay = this.#priorTurn(idempotencyKey, digest);
    if (replay) return replay;
    const submittedPriority = standalone?.priority ?? await this.#submissionPriority(input);
    const hashes = example && await Promise.all(example.branches.map(branch => sha256(branch.data)));
    // Re-read the active pointer after hashing, inside the same transaction as insertion.
    return this.ctx.storage.transaction(async (txn) => {
      const thread = this.#thread(input);
      if (!isNode(input.threadId)) {
        if (standalone) this.assertWritable(input);
        else this.#assertSubmitted(input);
      }
      if (isNode(input.threadId) && this.#sql.exec("SELECT stopped FROM thread_state").one().stopped)
        throw Error("stale_generation");
      const prior = this.#priorTurn(idempotencyKey, digest);
      if (prior) return prior;
      // Check after replay, in the insertion transaction. Another tab may
      // have started using an empty chat during attachment preparation.
      if ((standalone || input.firstTurnOnly) && this.#sql.exec("SELECT 1 FROM turns LIMIT 1").toArray().length)
        throw Error(standalone ? "idempotency_conflict" : "stale_generation");
      const { count } = this.#sql
        .exec<{ count: number }>(
          `
        SELECT count(*) AS count FROM turns WHERE status IN ('active','queued','running','cancelling') OR pause IS NOT NULL
      `,
        )
        .one();
      if (count >= 20) throw new Error("thread_full");

      const turnId = crypto.randomUUID();
      const generation = 1;
      if (["stopping", "stopped"].includes(this.#controller.state().phase)) throw Error("stale_generation");
      const status =
        thread.activeTurnId ||
        !this.#controller.running() ||
        this.#sql.exec("SELECT 1 FROM turns WHERE status='queued' LIMIT 1").toArray().length
          ? "queued"
          : "active";
      const now = Date.now();
      this.#sql.exec(
        `
        INSERT INTO turns (turn_id, generation, harness, status, created_at, priority) VALUES (?, ?, ?, ?, ?, ?)
      `,
        turnId,
        generation,
        harness,
        example ? "succeeded" : "queued",
        now,
        submittedPriority,
      );
      this.#sql.exec(
        `
        INSERT INTO messages (turn_id, role, text, created_at) VALUES (?, 'user', ?, ?)
      `,
        turnId,
        text,
        now,
      );
      this.#sql.exec(
        `
        INSERT INTO idempotency_keys (key, request_digest, turn_id, initial_status, generation)
        VALUES (?, ?, ?, ?, ?)
      `,
        idempotencyKey,
        digest,
        turnId,
        status,
        generation,
      );
      if (input.attachmentIds?.length) {
        if (isNode(input.threadId)) throw Error("not_found");
        this.#uploads.bind(turnId, input.attachmentIds, text);
      }
      if (standalone?.title !== undefined) this.#sql.exec("UPDATE workspace SET final_title=?", standalone.title);
      if (example && hashes) {
        if (status !== "active") throw Error("stale_generation");
        // Bind only the previewed immutable uploads in path order. Project references
        // and lookalike files cannot supply a template's material.
        const inputs = this.#uploads.turnInputs(turnId);
        if (inputs.length !== 2 || inputs.some((file, i) =>
            file.path !== inboxPath("current", i, example.branches[i].name) ||
            file.key !== "uploads/" + input.attachmentIds![i] || !file.objectVersion ||
            file.parts?.length !== 1 || file.parts[0] !== hashes[i])) throw Error("invalid_request");
        const plan = draft.parse(examplePlan(example, input.text.trim()));
        // A logical proposal occupies a wait slot, never a physical workflow.
        this.#sql.exec(`UPDATE turns SET mode=?,draft=?,dag_inputs=?,pause='pending',expires=?
          WHERE turn_id=?`, "example:" + example.exampleId, JSON.stringify(plan), JSON.stringify(inputs),
          Math.min(now + confirmationTtl, ...inputs.map(f => f.expiresAt)), turnId);
        await txn.setAlarm(now + 100);
      } else if (status === "active") await this.#activate(txn, turnId, generation);
      this.#changed(turnId, now);
      return { turnId, generation, status, ...this.#uploads.history(turnId) };
    });
  }

  listMessages(input: ThreadRef & { cursor?: string }): MessagePage {
    this.#thread(input);
    const cursor = input.cursor ?? "0";
    if (!/^(0|[1-9]\d*)$/.test(cursor) || !Number.isSafeInteger(Number(cursor))) {
      throw new Error("invalid_request");
    }
    const messages = this.#sql
      .exec<Message>(
        `
      SELECT m.seq, m.role, m.text, m.created_at AS createdAt, coalesce(t.root_id,t.turn_id) AS turnId, t.generation,
        (SELECT CASE WHEN r.pause IN ('stopping','stopped') THEN 'cancelling' WHEN r.pause IS NOT NULL THEN 'running' ELSE coalesce(r.retry_outcome,r.status) END
         FROM turns r WHERE (r.turn_id=coalesce(t.root_id,t.turn_id) OR r.root_id=coalesce(t.root_id,t.turn_id))
         AND NOT EXISTS(SELECT 1 FROM inbox i WHERE i.id=r.turn_id AND i.kind='group'
           AND i.target IS NOT NULL AND r.activated_at IS NULL AND i.status IN ('pending','unknown','applied','failed'))
         ORDER BY r.seq DESC LIMIT 1) status
      FROM messages m JOIN turns t ON t.turn_id = m.turn_id WHERE m.seq > ? AND (t.root_id IS NULL OR m.role='assistant') ORDER BY m.seq LIMIT 51
    `,
        Number(cursor),
      )
      .toArray();
    const more = messages.length > 50;
    if (more) messages.pop();
    return {
      messages: messages.map((message) => ({
        ...message,
        ...(message.status === "failed" ? { failure: latestFailure(this.#sql, message.turnId) } : {}),
        ...(message.role === "user" ? this.#uploads.history(message.turnId) : {}),
        artifacts: this.#sql
          .exec<ArtifactView>(
            `
          SELECT artifact_id AS artifactId, name, size, sha256, expires_at AS expiresAt
          FROM artifacts WHERE (turn_id=? OR turn_id IN (SELECT turn_id FROM turns WHERE root_id=?)) AND expires_at>? ORDER BY name
        `,
            message.turnId,
            message.turnId,
            Date.now(),
          )
          .toArray(),
      })),
      nextCursor: more ? String(messages.at(-1)!.seq) : null,
    };
  }

  assertTurnOwner(input: ThreadRef & { turnId: string }): void {
    this.#thread(input);
    this.#findTurn(input.turnId);
    if (this.#root(input.turnId) !== input.turnId) throw Error("not_found");
  }

  #findTurn(turnId: string) {
    const [turn] = this.#sql.exec<TurnView>(`
      SELECT turn_id AS turnId, status, generation FROM turns WHERE turn_id = ?
    `, turnId).toArray();
    if (!turn) throw new Error("not_found");
    return turn;
  }

  #turn({ turnId, generation }: CancelTurnInput) {
    const turn = this.#findTurn(turnId);
    if (turn.generation !== generation) throw new Error("stale_generation");
    return turn;
  }

  #acknowledgeDispatch(turnId: string, generation: number, instanceId: string) {
    return this.#sql.exec(`
      UPDATE workflow_dispatches SET status = 'dispatched', next_attempt_at = 0
      WHERE turn_id = ? AND generation = ? AND workflow_id = ? AND status = 'pending'
    `, turnId, generation, instanceId).rowsWritten;
  }

  async cancelTurn(input: CancelTurnInput): Promise<TurnView> {
    const result = await this.ctx.storage.transaction<TurnView>(async (txn) => {
      const thread = this.#thread(input);
      if (!isNode(input.threadId)) this.assertWritable(input);
      let turn = this.#turn(input);
      if (thread.activeTurnId && this.#root(thread.activeTurnId) === input.turnId) {
        turn = this.#findTurn(thread.activeTurnId);
        if (
          this.#sql.exec(
            "UPDATE turns SET pause='stopping' WHERE turn_id=? AND pause IS NOT NULL",
            turn.turnId,
          ).rowsWritten
        ) {
          await txn.setAlarm(Date.now() + 100);
          this.#changed(turn.turnId, Date.now());
          return { ...turn, turnId: input.turnId, status: "cancelling" };
        }
      }
      if (terminal.has(turn.status) && this.#sql.exec(
        "UPDATE turns SET pause='stopping' WHERE (turn_id=? OR root_id=?) AND pause IN ('pending','waiting')",
        input.turnId, input.turnId,
      ).rowsWritten) {
        await txn.setAlarm(Date.now() + 100);
        this.#changed(turn.turnId, Date.now());
        return { ...turn, turnId: input.turnId, status: "cancelling" };
      }
      // Detached proposals exchange their pause for a hidden continuation.
      // Resolve it by logical root even when another root owns the active slot.
      if (terminal.has(turn.status)) {
        const [queued] = this.#sql.exec<{ id: string }>(
          "SELECT turn_id id FROM turns WHERE root_id=? AND status='queued' " +
          "ORDER BY checkpoint_of IS NULL,seq LIMIT 1",
          input.turnId,
        );
        if (queued) {
          turn = this.#findTurn(queued.id);
          this.#controller.cancelParked(queued.id);
        }
      }
      if (terminal.has(turn.status) || turn.status === "cancelling") return { ...turn, turnId: input.turnId };
      const now = Date.now();
      // A claimed execution retains the active slot until its terminal result is committed.
      const status = turn.status === "running" ? "cancelling" : "cancelled";
      this.#sql.exec(
        "UPDATE inbox SET status='failed' WHERE id=? AND status IN ('pending','queued','delivered')",
        turn.turnId,
      );
      this.#controller.queueFallbacks(turn.turnId);
      this.#sql.exec(
        "UPDATE interactions SET status='denied' WHERE execution=? AND status IN ('pending','approved')",
        runtimeExecutionId(turn.turnId, turn.generation),
      );
      this.#sql.exec(
        `
        UPDATE turns SET status = ?, cancel_requested_at = ? WHERE turn_id = ? AND generation = ?
      `,
        status,
        now,
        turn.turnId,
        turn.generation,
      );
      if (status === "cancelling") {
        // The running Turn proves this instance claimed, even if create's acknowledgement was lost.
        this.#acknowledgeDispatch(turn.turnId, turn.generation, turnWorkflowId(turn.turnId, turn.generation));
      } else if (thread.activeTurnId === turn.turnId) {
        this.#sql.exec(
          `
          UPDATE workflow_dispatches SET status = 'cancelled' WHERE turn_id = ? AND generation = ?
        `,
          turn.turnId,
          turn.generation,
        );
        await this.#promote(txn);
      } else if (!thread.activeTurnId) await this.#promote(txn);
      this.#changed(turn.turnId, now);
      await txn.setAlarm(now + 500);
      return { ...turn, turnId: input.turnId, status };
    });
    await this.#closeAbandoned().catch(() => {});
    return result;
  }

  async #closeAbandoned() {
    const jobs = this.#sql.exec<{ turnId: string; generation: number }>(
      "SELECT turn_id turnId,generation FROM abandoned_admissions LIMIT 20",
    ).toArray();
    for (const job of jobs) {
      const receipt = { ...this.#ref(), ...job, reservationId: runtimeExecutionId(job.turnId, job.generation) };
      // A pre-binding claim may have already started its container. Serialize
      // shutdown with startup and retain the lease until stop is confirmed.
      await this.ctx.exports.SandboxDO.getByName(primarySandboxName(receipt.threadId)).finishAllocation(receipt, null);
      await this.ctx.exports.CapacityDO.getByName("global").closeReservation(receipt);
      this.#sql.exec("DELETE FROM abandoned_admissions WHERE turn_id=? AND generation=?", job.turnId, job.generation);
    }
  }

  async #dispatch(): Promise<void> {
    // Reserve the retry before the external call. A crash after create and before
    // acknowledgement must leave another wakeup for exactly the same instance.
    const dispatch = await this.ctx.storage.transaction(async (txn) => {
      if (!this.#controller.running()) return;
      const [row] = this.#sql
        .exec<Dispatch>(
          `
        SELECT s.thread_id AS threadId, s.owner_id AS ownerId, d.turn_id AS turnId,
          d.generation, d.workflow_id AS instanceId, d.attempts, d.next_attempt_at AS nextAttemptAt, t.deadline
        FROM thread_state s JOIN turns t ON t.turn_id = s.active_turn_id
        JOIN workflow_dispatches d ON d.turn_id = t.turn_id AND d.generation = t.generation
        WHERE d.status = 'pending' AND t.status IN ('active', 'running')
      `,
        )
        .toArray();
      if (!row || row.instanceId !== turnWorkflowId(row.turnId, row.generation)) return;
      const now = Date.now();
      if (now >= row.deadline) return;
      if (row.nextAttemptAt > now) {
        await txn.setAlarm(Math.min(row.deadline, row.nextAttemptAt));
        return;
      }
      const next = Math.min(row.deadline, now + Math.min(60_000, 1000 * 2 ** row.attempts));
      this.#sql.exec(
        `
        UPDATE workflow_dispatches SET attempts = attempts + 1, next_attempt_at = ? WHERE workflow_id = ?
      `,
        next,
        row.instanceId,
      );
      await txn.setAlarm(next);
      return row;
    });
    if (!dispatch || Date.now() >= dispatch.deadline) return;
    const { instanceId, ownerId, threadId, turnId, generation } = dispatch;
    try {
      await this.#workflow().create({
        id: instanceId,
        params: { ownerId, threadId, turnId, generation },
      });
    } catch (error) {
      if (!(error instanceof Error && error.message.includes("(instance.already_exists)"))) return;
    }

    // Cancellation may already have promoted another Turn while create was in flight.
    this.#acknowledgeDispatch(turnId, generation, instanceId);
  }

  async admission(ref: ThreadRef & { turnId: string }): Promise<AdmissionView> {
    const priority = this.rootPriority(ref);
    const current = () => this.#sql.exec<{
      turnId: string; generation: number; status: TurnView["status"]; error: NonNullable<AdmissionView["error"]> | null;
    }>(`
      SELECT turn_id turnId,generation,status,admission_error error FROM turns
      WHERE (turn_id=? OR root_id=?) AND NOT EXISTS (
        SELECT 1 FROM inbox WHERE id=turn_id AND kind='group' AND target IS NOT NULL
          AND activated_at IS NULL AND status IN ('pending','unknown','applied','failed')
      ) ORDER BY status IN ('running','cancelling','active') DESC,seq DESC LIMIT 1
    `, ref.turnId, ref.turnId).one();
    const row = current();
    // Older Workflows could checkpoint the running transition before
    // requesting a slot. A durable ticket still means they are waiting.
    const waiting = row.status === "active" || (row.status === "running" &&
      !this.#sql.exec("SELECT 1 FROM execution_bindings WHERE turn_id=?", row.turnId).toArray().length);
    const position = waiting
      ? await this.ctx.exports.CapacityDO.getByName("global").queuePosition({ ...ref, ...row }) : null;
    const latest = current();
    const rank = latest.status === row.status && latest.generation === row.generation && latest.turnId === row.turnId
      ? position : null;
    const status = rank !== null || latest.status === "active" || latest.status === "queued" ? "queued"
      : latest.status === "running" || latest.status === "cancelling" ? "running" : "idle";
    return {
      status, priority, position: rank,
      ...(latest.error ? { error: latest.error } : {}),
    };
  }

  #workflowCandidate(input: BeginWorkflowInput) {
    const thread = this.#thread(input);
    const turn = this.#turn(input);
    const { turnId, generation, instanceId } = input;
    if (thread.activeTurnId !== turnId || !["active", "running"].includes(turn.status) ||
        instanceId !== turnWorkflowId(turnId, generation)) throw Error("stale_generation");
    const [dispatch] = this.#sql.exec(`
      SELECT 1 FROM workflow_dispatches WHERE workflow_id=? AND turn_id=? AND generation=?
        AND status IN ('pending','dispatched')
    `, instanceId, turnId, generation);
    if (!this.#controller.running() && (turn.status === "active" || !this.#sql.exec(
      "SELECT 1 FROM execution_bindings WHERE turn_id=? AND generation=?", turnId, generation,
    ).toArray().length)) throw Error("stale_generation");
    const deadline = this.#deadline(turnId);
    if (!dispatch || deadline <= Date.now()) throw Error("stale_generation");
    return { thread, turn, deadline };
  }

  // Admission precedes the running transition. An ACK may be lost on either
  // side of the Capacity RPC. Validate again before authorizing any Sandbox.
  async admitWorkflow(input: BeginWorkflowInput): Promise<WorkflowClaim | null> {
    const { turn, deadline } = this.#workflowCandidate(input);
    if (turn.status === "running") return this.beginWorkflow(input);
    // A real Workflow reached us, including one whose create ACK went missing.
    this.#sql.exec("UPDATE workflow_dispatches SET attempts=max(attempts,1) WHERE workflow_id=?", input.instanceId);
    try {
      const granted = await this.#waitForContainer(input, deadline);
      if (!granted) {
        this.#workflowCandidate(input);
        return null;
      }
    } catch (error) {
      if (!(error instanceof Error) || !["budget_exhausted", "execution_disabled"].includes(error.message))
        throw error;
      const reason = error.message === "budget_exhausted" ? "trial_budget_exhausted" : "execution_disabled";
      const current = this.#workflowCandidate(input);
      if (current.turn.status === "running") return this.beginWorkflow(input);
      const result = await this.#commitTerminal(input, undefined, {
        status: "active", terminal: this.readTerminal(input), expired: false, reason,
      });
      if (result.status === "running") return this.beginWorkflow(input);
      await this.cleanupTurn(input);
      throw Error(reason);
    }
    return this.beginWorkflow(input);
  }

  #waitForContainer(input: BeginWorkflowInput, deadline: number) {
    const priority = this.#sql.exec<{ priority: number }>(
      "SELECT priority FROM turns WHERE turn_id=?", input.turnId,
    ).one().priority;
    return this.ctx.exports.CapacityDO.getByName("global").waitForContainer(
      { ...input, priority, deadline }, this.env.VELA_MODEL_MODE === "workers-ai",
    );
  }

  // Current claims already own a lease. A persisted pre-upgrade claim can
  // arrive at this step without one and must join the same durable queue.
  async reserveWorkflow(input: BeginWorkflowInput) {
    const { turn, deadline } = this.#workflowCandidate(input);
    if (turn.status !== "running") throw Error("stale_generation");
    const receipt = await this.#waitForContainer(input, deadline);
    if (this.#workflowCandidate(input).turn.status !== "running") throw Error("stale_generation");
    // Return plain data so the Workflow does not retain an RPC result handle
    // to this ThreadDO after a successful reservation.
    return receipt && { ...receipt };
  }

  beginWorkflow(input: BeginWorkflowInput): WorkflowClaim {
    return this.ctx.storage.transactionSync(() => {
      const { thread, turn } = this.#workflowCandidate(input);
      const { ownerId, threadId, turnId, generation, instanceId } = input;
      if (turn.status === "active") {
        const now = Date.now();
        this.#sql.exec("UPDATE turns SET status = 'running',started_at=? WHERE turn_id = ?", now, turnId);
        this.#changed(turnId, now);
      }
      return { ownerId, threadId, turnId, generation, instanceId, runtimeRelease: thread.runtimeRelease };
    });
  }

  // Record only an acknowledged handoff. Legacy assignments lack the
  // explicit source and neither role nor a new plan proves prior delivery.
  #deliveredSource(input: ExecutionIdentity) {
    const { checkpoint, text, role } = this.#sql.exec<{ checkpoint: string | null; text: string; role: string | null }>(`
      SELECT t.checkpoint_of checkpoint,m.text,json_extract(n.policy,'$.role') role
      FROM turns t JOIN messages m USING(turn_id),node_account n WHERE t.turn_id=? AND m.role='user'
    `, input.turnId).one();
    if (checkpoint) return this.#sql.exec(
      "SELECT delivered_source FROM execution_bindings WHERE turn_id=? AND delivered_source IS NOT NULL", checkpoint,
    ).toArray()[0]?.delivered_source ?? null;
    if (role === "reviewer") {
      const files = this.#inputs.files(input.executionId, "current");
      return files.length && files.every(file => file.path.startsWith("upstream/")) ? "candidates" : null;
    }
    try {
      const data = JSON.parse(text.split("\n")[1]);
      return data.source === "root_user" && (typeof data.reference === "string" || data.pages > 0) ? "root_user" : null;
    } catch { return null; }
  }

  submissionState(input: ExecutionIdentity, confirmed: boolean) {
    this.#bound(input);
    // Persist the pre-POST fence and accepted receipt even without an inbox row.
    this.#sql.exec(
      "UPDATE execution_bindings SET submission_phase=? WHERE execution_id=? AND submission_phase IS NOT 'accepted'",
      confirmed ? "accepted" : "sending", input.executionId,
    );
    if (confirmed && isNode(input.threadId) && this.#inputs.has(input.executionId))
      this.#sql.exec("UPDATE execution_bindings SET delivered_source=? WHERE execution_id=? AND delivered_source IS NULL",
        this.#deliveredSource(input), input.executionId);
    this.#sql.exec(
      "UPDATE inbox SET status=? WHERE id=? AND status=?",
      confirmed ? "delivered" : "unknown",
      input.turnId,
      confirmed ? "unknown" : "queued",
    );
  }

  bindExecution(input: ExecutionIdentity): void {
    const ref = identitySchema.safeParse(input).data;
    if (
      !ref ||
      this.#turn(ref).status !== "running" || this.#deadline(ref.turnId) <= Date.now() ||
      this.#thread(ref).activeTurnId !== ref.turnId ||
      ref.executionId !== runtimeExecutionId(ref.turnId, ref.generation)
    )
      throw Error("stale_generation");
    this.ctx.storage.transactionSync(() => {
      this.#sql.exec(
        `INSERT OR IGNORE INTO execution_bindings
        (execution_id,turn_id,generation,sandbox_generation,boot_id,submission_phase) VALUES (?,?,?,?,?,'bound')`,
        ref.executionId,
        ref.turnId,
        ref.generation,
        ref.sandboxGeneration,
        ref.bootId,
      );
      this.#bound(ref);
    });
  }

  #bound(input: ExecutionIdentity) {
    const thread = this.#thread(input);
    const turn = this.#turn(input);
    const [binding] = this.#sql
      .exec<{ acknowledged: number; terminal_cursor: number | null }>(
        `
      SELECT acknowledged,terminal_cursor FROM execution_bindings
      WHERE execution_id=? AND turn_id=? AND generation=? AND sandbox_generation=? AND boot_id=?`,
        input.executionId,
        input.turnId,
        input.generation,
        input.sandboxGeneration,
        input.bootId,
      )
      .toArray();
    if (!binding || thread.activeTurnId !== input.turnId || !["running", "cancelling"].includes(turn.status))
      throw Error("stale_generation");
    return binding;
  }

  assertModelAllowed(input: ExecutionIdentity, requireRunning = false): void {
    if (this.#bound(input).terminal_cursor !== null || this.#deadline(input.turnId) <= Date.now() || this.#turn(input).status !== "running")
      throw Error("stale_generation");
    // Never issue another permit for a pre-upgrade rejection continuation.
    if (this.#sql.exec("SELECT 1 FROM turns WHERE turn_id=? AND mode='reject'", input.turnId).toArray().length)
      throw Error("stale_generation");
    if (requireRunning) {
      const { phase } = this.#controller.state();
      if (phase === "stopping" || phase === "stopped") throw Error("stale_generation");
      if (phase !== "running") throw Error("execution_paused");
    }
  }

  // Project on read so the signed runtime receipt and replay check stay byte-identical.
  #frame(turnId: string, cursor: number, event: RuntimeEventRecord["event"], executionId: string): RuntimeEventRecord {
    const frame = { turnId, event, cursor };
    if (event.type !== "execution_terminal" || event.status !== "failed") return frame;
    const code = event.error.code;
    const cause = code === "internal_error" && this.#sql.exec(
      "SELECT coalesce(preflight_error,model_error) code FROM execution_bindings WHERE execution_id=?", executionId,
    ).toArray()[0]?.code;
    return { ...frame, failure: publicFailure(cause || code, cursor) };
  }

  async appendRuntimeEvents(batch: RuntimeEventBatch): Promise<RuntimeEventAck> {
    const input = batchSchema.safeParse(batch).data;
    if (!input) throw Error("invalid_request");
    const { executionId, turnId, events } = input;
    const committed: RuntimeEventRecord[] = [];
    await this.ctx.storage.transaction(async (txn) => {
      let { acknowledged, terminal_cursor } = this.#bound(input);
      let expected = events[0].sourceSequence;
      for (const { sourceSequence, event } of events) {
        if (sourceSequence !== expected++ || sourceSequence > acknowledged + 1)
          throw Error("invalid_request");
        const encoded = JSON.stringify(event);
        if (sourceSequence <= acknowledged) {
          const row = this.#sql
            .exec(
              "SELECT event_json FROM runtime_events WHERE execution_id=? AND source_sequence=?",
              executionId,
              sourceSequence,
            )
            .one();
          if (row.event_json !== encoded) throw Error("idempotency_conflict");
          continue;
        }
        if (terminal_cursor !== null) throw Error("stale_generation");
        const { cursor } = this.#sql
          .exec<{ cursor: number }>(
            `INSERT INTO runtime_events
          (turn_id,execution_id,source_sequence,event_json,received_at) VALUES (?,?,?,?,?) RETURNING cursor`,
            turnId,
            executionId,
            sourceSequence,
            encoded,
            Date.now(),
          )
          .one();
        acknowledged = sourceSequence;
        committed.push(this.#frame(this.#root(turnId), cursor, event, executionId));
        if (event.type === "execution_terminal") {
          const checkpoint =
            this.#sql
              .exec("SELECT checkpoint FROM execution_bindings WHERE execution_id=?", executionId)
              .one().checkpoint === 1;
          if ((event.status === "checkpoint" && !checkpoint) || (event.status === "succeeded" && checkpoint))
            throw Error("stale_generation");
          terminal_cursor = cursor;
          await txn.setAlarm(Date.now() + 100);
          this.#sql.exec(
            "INSERT INTO terminal_delivery_outbox(execution_id,workflow_id,cursor) VALUES(?,?,?)",
            executionId,
            turnWorkflowId(turnId, input.generation),
            cursor,
          );
        }
      }
      this.#sql.exec(
        "UPDATE execution_bindings SET acknowledged=?,terminal_cursor=? WHERE execution_id=?",
        acknowledged,
        terminal_cursor,
        executionId,
      );
    });
    // Serialize delivery across D1 awaits. The committed cursor remains authoritative on failure.
    if (committed.length) {
      const sockets = this.ctx.getWebSockets();
      this.#delivery = this.#delivery.then(async () => {
        await Promise.allSettled(sockets.map((socket) => this.#deliver(socket, committed)));
      });
      await this.#delivery;
    }
    return { acknowledgedThrough: events.at(-1)!.sourceSequence };
  }

  #delivery = Promise.resolve();

  async #deliver(socket: WebSocket, records: RuntimeEventRecord[]) {
    try {
      const auth = socket.deserializeAttachment();
      const session = auth?.tokenHash
        ? await new AuthRepository(this.env.DB).resolveSession(auth.tokenHash, Date.now())
        : null;
      if (!session || session.userId !== auth.ownerId || session.expiresAt <= Date.now()) {
        socket.close(1008, "Session ended");
        return;
      }
      for (const record of records) socket.send(JSON.stringify(record));
    } catch {
      socket.close(1011, "Reconnect");
    }
  }

  #deadline(turnId: string) {
    return this.#sql.exec<{ deadline: number }>("SELECT deadline FROM turns WHERE turn_id=?", turnId).one()
      .deadline;
  }

  readTerminal(input: CancelTurnInput): TerminalState {
    const thread = this.#thread(input);
    const turn = this.#turn(input);
    const executionId = runtimeExecutionId(input.turnId, input.generation);
    if (
      ("executionId" in input && input.executionId !== executionId) ||
      ("instanceId" in input && input.instanceId !== executionId)
    )
      throw Error("stale_generation");
    const deadline = this.#deadline(input.turnId) ?? 0;
    const status = turn.status;
    if (status === "failed" || status === "succeeded" || status === "cancelled")
      return { done: true, status, deadline };
    if (thread.activeTurnId !== input.turnId) throw Error("stale_generation");
    if (status === "cancelling") return { done: false, status: "cancelled", deadline };
    if (deadline <= Date.now()) return { done: false, status: "failed", deadline };
    const [event] = this.#sql
      .exec<{ json: string }>(
        `SELECT event_json AS json FROM execution_bindings b
      JOIN runtime_events e ON e.cursor=b.terminal_cursor AND e.execution_id=b.execution_id
      WHERE b.execution_id=? AND b.generation=? AND b.turn_id=?`,
        executionId,
        input.generation,
        input.turnId,
      )
      .toArray();
    return { done: false, status: event ? JSON.parse(event.json).status : "pending", deadline };
  }

  async commitTurnTerminal(input: CancelTurnInput, completion?: Completion, failure?: FailureCode): Promise<TurnView> {
    return this.#commitTerminal(input, completion, undefined, failure);
  }

  async #commitTerminal(
    input: CancelTurnInput,
    completion?: Completion,
    recovery?: { status: TurnView["status"]; terminal: TerminalState; expired: boolean; reason?: AdmissionView["error"] },
    failure?: FailureCode,
  ): Promise<TurnView> {
    if (completion) {
      const state = this.readTerminal(input);
      if (!state.done && ["succeeded", "checkpoint"].includes(state.status)) {
        await this.ctx.exports.SandboxDO.getByName(primarySandboxName(input.threadId)).assertStagedSnapshot(
          completion.snapshot,
        );
      }
    }
    return this.ctx.storage.transaction(async (txn) => {
      const state = this.readTerminal(input);
      const turn = this.#turn(input);
      if (state.done) return turn;
      const { turnId, generation } = turn;
      const now = Date.now();
      // A claim, cancellation or terminal event can race a Workflow or Sandbox status RPC.
      // Discard stale observations and recheck expiry under the same lock as the write.
      if (
        recovery &&
        (turn.status !== recovery.status ||
          state.status !== recovery.terminal.status ||
          state.deadline !== recovery.terminal.deadline ||
          (recovery.expired && now < state.deadline))
      )
        return turn;
      const executionId = runtimeExecutionId(turnId, generation);
      const status =
        state.status === "cancelled"
          ? "cancelled"
          : ["succeeded", "checkpoint"].includes(state.status) && completion && now < state.deadline
            ? "succeeded"
            : "failed";
      if (status === "failed") {
        // Deadline reads hide an uncollected success. Re-read its immutable
        // receipt and submission fence under the terminal transaction lock.
        const [binding] = this.#sql.exec<{ phase: string | null; receipt: string | null }>(`
          SELECT b.submission_phase phase,json_extract(r.event_json,'$.status') receipt
          FROM execution_bindings b LEFT JOIN runtime_events r
            ON r.execution_id=b.execution_id AND r.cursor=b.terminal_cursor
          WHERE b.execution_id=? AND b.turn_id=? AND b.generation=?`, executionId, turnId, generation);
        if (binding?.receipt === "succeeded" || binding?.receipt === "checkpoint") {
          // Use the receipt to infer the collection phase only when the
          // Workflow lacks a specific cause such as execution_lost.
          if (!failure || failure === "internal_error" || failure === "execution_failed") failure = "collection_failed";
        } else if (binding && !binding.receipt && !failure) {
          if (binding.phase === "accepted") failure = "status_unavailable";
          else if (binding.phase !== "bound") failure = "execution_unconfirmed";
        }
      }
      let snapshotId: string | null = null;
      if (status === "succeeded" && completion) {
        const { snapshot, artifacts } = completion;
        if (
          snapshot.turnId !== turnId ||
          snapshot.generation !== generation ||
          snapshot.threadId !== input.threadId ||
          snapshot.ownerId !== input.ownerId ||
          snapshot.reservationId !== executionId ||
          !snapshot.snapshot.id
        )
          throw Error("stale_generation");
        this.#bound({ ...snapshot, executionId });
        snapshotId = snapshot.snapshot.id;
        recordArtifacts(this.#sql, input.threadId, turnId, generation, executionId, now, artifacts);
      }
      this.#project.publish(input.threadId, turnId, executionId, status === "succeeded");
      recordAssistant(this.#sql, turnId, executionId, now);
      this.#sql.exec("UPDATE turns SET status=?,admission_error=?,failure_code=? WHERE turn_id=?",
        status, recovery?.reason ?? null, status === "failed" && failure ? publicFailure(failure).code : null, turnId);
      this.#sql.exec("UPDATE workflow_dispatches SET status='finished' WHERE turn_id=?", turnId);
      this.#sql.exec("DELETE FROM terminal_delivery_outbox WHERE execution_id=?", executionId);
      this.#sql.exec("INSERT INTO cleanup_outbox VALUES(?,?)", turnId, snapshotId);
      this.#sql.exec(
        "INSERT INTO deletion_outbox VALUES(?,?)",
        turnId,
        now + (status === "succeeded" ? retention : 3600000),
      );
      const checkpoint = this.#controller.finish(turnId, executionId, status === "succeeded");
      const { draft: plan } = this.#sql
        .exec<{ draft: string | null }>("SELECT draft FROM turns WHERE turn_id=?", turnId)
        .one();
      if (
        !checkpoint &&
        status === "succeeded" &&
        plan &&
        this.#sql
          .exec(
            "SELECT 1 FROM messages WHERE turn_id=? AND role='assistant' AND text=?",
            turnId,
            proposalText(JSON.parse(plan)),
          )
          .toArray().length
      ) {
        this.#sql.exec(
          "UPDATE turns SET pause='pending',dag_inputs=?,expires=? WHERE turn_id=?",
          JSON.stringify([...this.#uploads.turnInputs(this.#root(turnId)), ...this.#project.inputs()]),
          now + confirmationTtl,
          turnId,
        );
      } else await this.#promote(txn);
      this.#changed(turnId, now);
      await txn.setAlarm(now + 500);
      return { ...turn, status };
    });
  }

  #ref() {
    return this.#sql
      .exec<ThreadRef>("SELECT thread_id AS threadId,owner_id AS ownerId FROM thread_state")
      .one();
  }

  async cleanupTurn(input: CancelTurnInput) {
    this.#thread(input);
    const { turnId, generation } = this.#turn(input);
    const [job] = this.#sql
      .exec<{ snapshot_id: string | null }>("SELECT snapshot_id FROM cleanup_outbox WHERE turn_id=?", turnId)
      .toArray();
    if (!job) return;
    const receipt = {
      ...this.#ref(),
      turnId,
      generation,
      reservationId: runtimeExecutionId(turnId, generation),
    };
    await this.ctx.exports.SandboxDO.getByName(primarySandboxName(input.threadId)).finishAllocation(
      receipt,
      job.snapshot_id,
    );
    await this.ctx.exports.CapacityDO.getByName("global").closeReservation(receipt);
    this.#sql.exec("DELETE FROM cleanup_outbox WHERE turn_id=?", turnId);
  }

  async recoverTurn() {
    const [row] = this.#sql
      .exec<{ turnId: string; generation: number; status: TurnView["status"]; bound: number }>(
        `
      SELECT t.turn_id AS turnId,t.generation,t.status,b.execution_id IS NOT NULL AS bound
      FROM thread_state s JOIN turns t ON t.turn_id=s.active_turn_id LEFT JOIN execution_bindings b ON b.turn_id=t.turn_id WHERE t.pause IS NULL`,
      )
      .toArray();
    if (!row) return;
    if (row.status === "active" && !this.#controller.running()) return;
    const input = { ...this.#ref(), turnId: row.turnId, generation: row.generation };
    const state = this.readTerminal(input);
    const observed = { status: row.status, terminal: state, expired: state.deadline <= Date.now() };
    const finish = () => this.#commitTerminal(input, undefined, observed);
    if (observed.expired) {
      await finish();
      return;
    }
    const dispatch = this.#sql
      .exec<{ status: string }>("SELECT status FROM workflow_dispatches WHERE turn_id=?", row.turnId)
      .one();
    if (
      dispatch.status === "dispatched" &&
      (state.status === "pending" || ["succeeded", "checkpoint"].includes(state.status))
    ) {
      // A successfully created instance can still die before or after claim.
      // A status read failure alone cannot justify replacing the execution.
      let stopped = false;
      try {
        const instance = await this.#workflow().get(turnWorkflowId(row.turnId, row.generation));
        stopped = ["terminated", "errored", "complete"].includes((await instance.status()).status);
      } catch {
        /* The persisted deadline remains authoritative. */
      }
      if (stopped) {
        await finish();
        return;
      }
    }
    if (["succeeded", "checkpoint"].includes(state.status)) return;
    if (state.status === "pending") {
      if (!row.bound) return;
      const reservationId = runtimeExecutionId(row.turnId, row.generation);
      if (
        await this.ctx.exports.SandboxDO.getByName(primarySandboxName(input.threadId)).isRunning({
          ...input,
          reservationId,
        })
      )
        return;
      if (this.readTerminal(input).status !== "pending") return;
    }
    await finish();
  }

  async deliverTerminalOutbox() {
    const [job] = this.#sql
      .exec<{
        workflow_id: string;
        execution_id: string;
        cursor: number;
      }>("SELECT * FROM terminal_delivery_outbox LIMIT 1")
      .toArray();
    if (!job) return;
    const instance = await this.#workflow().get(job.workflow_id);
    await instance.sendEvent({
      type: "terminal",
      payload: { executionId: job.execution_id, cursor: job.cursor },
    });
    this.#sql.exec(
      "DELETE FROM terminal_delivery_outbox WHERE execution_id=? AND cursor=?",
      job.execution_id,
      job.cursor,
    );
  }

  async projectOutbox() {
    const repo = new ProjectionRepository(this.env.DB);
    const ref = this.#ref();
    const view = this.#thread(ref);
    const jobs = this.#sql
      .exec<{
        event_id: number;
        turn_id: string | null;
        updated_at: number;
        active_turn_id: string | null;
      }>("SELECT * FROM projection_outbox ORDER BY event_id LIMIT 20")
      .toArray();
    for (const job of jobs) {
      await repo.project(
        ref.ownerId,
        { ...view, eventId: job.event_id, updatedAt: job.updated_at, activeTurnId: job.active_turn_id },
        job.turn_id ?? undefined,
      );
      this.#sql.exec("DELETE FROM projection_outbox WHERE event_id=?", job.event_id);
    }
  }

  getArtifact(input: ThreadRef & { artifactId: string }) {
    this.#thread(input);
    const [file] = this.#sql
      .exec<{
        name: string;
        size: number;
        sha256: string;
        objectKey: string;
        objectVersion: string | null;
      }>(`SELECT name,size,sha256,object_key AS objectKey,object_version AS objectVersion
          FROM artifacts WHERE artifact_id=? AND expires_at>?`, input.artifactId, Date.now())
      .toArray();
    return file ? { ...file, objectVersion: file.objectVersion ?? undefined } : null;
  }

  async deleteExpiredArtifacts() {
    const [job] = this.#sql
      .exec<{
        turn_id: string;
      }>("SELECT turn_id FROM deletion_outbox WHERE due<=? ORDER BY due LIMIT 1", Date.now())
      .toArray();
    if (!job) return;
    const prefix = this.#ref().threadId + "." + job.turn_id + ".";
    const keys = Array.from({ length: 20 }, (_, i) => prefix + i).flatMap((id) => [
      "stage/" + id,
      "files/" + id,
    ]);
    if (this.#findTurn(job.turn_id).status !== "succeeded") {
      // A paused proposal can later be cancelled after its successful
      // snapshot commit. Keep any versions still in the project ledger.
      const retained = new Set(
        this.#sql
          .exec("SELECT json_extract(source,'$.key') k FROM project_versions WHERE upload_id IS NULL")
          .toArray()
          .map((r) => r.k),
      );
      const { threadId } = this.#ref();
      for (let i = 0; i < 128; i++) {
        const key = projectKey(threadId, job.turn_id, i);
        if (!retained.has(key)) keys.push(key);
      }
    }
    await new ObjectStore(this.env.FILES).deleteExpiredArtifacts(keys);
    this.ctx.storage.transactionSync(() => {
      this.#sql.exec("DELETE FROM artifacts WHERE turn_id=?", job.turn_id);
      this.#sql.exec("DELETE FROM deletion_outbox WHERE turn_id=?", job.turn_id);
    });
  }

  async alarm() {
    // Pre-arm before any external I/O. Each durable job survives an independent failure.
    await this.ctx.storage.setAlarm(Date.now() + 10000);
    const { deleted } = workspace(this.#sql);
    if (deleted === 2) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    if (deleted) {
      await this.#erase().catch(() => {});
      return;
    }
    await this.deliverTerminalOutbox().catch(() => {});
    await this.recoverTurn().catch(() => {});
    await this.#closeAbandoned().catch(() => {});
    const [job] = this.#sql
      .exec<{
        turnId: string;
        generation: number;
      }>("SELECT c.turn_id AS turnId,t.generation FROM cleanup_outbox c JOIN turns t USING(turn_id) LIMIT 1")
      .toArray();
    if (job) await this.cleanupTurn({ ...this.#ref(), ...job }).catch(() => {});
    await this.reconcileControl().catch(() => {});
    await this.publishDag().catch(() => {});
    await Promise.allSettled([
      this.projectOutbox(),
      this.deleteExpiredArtifacts(),
      this.#project.expire(this.env.FILES),
      this.#uploads.expire(),
    ]);
    if (!this.#sql.exec("SELECT 1 FROM cleanup_outbox UNION ALL SELECT 1 FROM abandoned_admissions LIMIT 1").toArray().length) await this.#dispatch();
    await this.ctx.storage.transaction(async (txn) => {
      if (workspace(this.#sql).deleted) return;
      const [work] = this.#sql
        .exec<{ due: number | null }>(
          `SELECT min(due) AS due FROM (
        SELECT min(due) AS due FROM deletion_outbox UNION ALL SELECT ? WHERE EXISTS(SELECT 1 FROM projection_outbox)
        UNION ALL SELECT ? WHERE EXISTS(SELECT 1 FROM cleanup_outbox) OR EXISTS(SELECT 1 FROM abandoned_admissions) UNION ALL SELECT ? WHERE EXISTS(SELECT 1 FROM terminal_delivery_outbox) OR EXISTS(SELECT 1 FROM turns WHERE pause IN ('pending','stopping'))
        UNION ALL SELECT min(t.deadline, CASE
          WHEN t.status='active' AND d.status='pending' AND NOT EXISTS(SELECT 1 FROM cleanup_outbox)
          THEN max(?, d.next_attempt_at) ELSE ? END)
          FROM thread_state s JOIN turns t ON t.turn_id=s.active_turn_id JOIN workflow_dispatches d USING(turn_id) WHERE t.pause IS NULL
          AND (t.status!='active' OR (SELECT phase FROM lifecycle)='running')
      )`,
          Date.now() + 60000,
          Date.now() + 2000,
          Date.now() + 1000,
          Date.now() + 500,
          Date.now() + 10000,
        )
        .toArray();
      const uploads = this.#sql
        .exec<{ due: number | null }>(
          `SELECT min(expires) due FROM (
        SELECT expires FROM uploads WHERE NOT EXISTS(SELECT 1 FROM project_versions WHERE upload_id=uploads.id)
        UNION ALL SELECT expires FROM project_versions UNION ALL SELECT expires FROM project_commands UNION ALL SELECT expires FROM project_references)`,
        )
        .one();
      const wake = ["pausing", "resuming", "stopping"].includes(this.#controller.state().phase)
        ? Date.now() + 1000
        : Infinity;
      const due = Math.min(wake, work.due ?? Infinity, uploads.due ?? Infinity);
      if (Number.isFinite(due)) await txn.setAlarm(due > Date.now() ? due : Date.now() + 500);
      else await txn.deleteAlarm();
    });
  }

  listEvents(cursor = 0): RuntimeEventPage {
    if (workspace(this.#sql).deleted) throw Error("not_found");
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw Error("invalid_request");
    const rows = this.#sql
      .exec<{ cursor: number; turnId: string; json: string; executionId: string }>(
        `SELECT cursor,coalesce(root_id,turn_id) AS turnId,event_json AS json,execution_id executionId
      FROM runtime_events JOIN turns USING(turn_id) WHERE cursor>? ORDER BY cursor LIMIT 201`,
        cursor,
      )
      .toArray();
    const more = rows.length > 200;
    if (more) rows.pop();
    return {
      events: rows.map(({ cursor, turnId, json, executionId }) => this.#frame(turnId, cursor, JSON.parse(json), executionId)),
      nextCursor: more ? rows.at(-1)!.cursor : null,
    };
  }

  async fetch(request: Request) {
    const ownerId = request.headers.get("x-vela-owner") ?? "";
    const tokenHash = request.headers.get("x-vela-session") ?? "";
    this.#thread({ ownerId, threadId: this.ctx.id.name! });
    if (!/^[a-f0-9]{64}$/.test(tokenHash)) return new Response(null, { status: 403 });
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return new Response(null, { status: 400 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({ ownerId, tokenHash });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  webSocketMessage(socket: WebSocket) {
    socket.close(1008, "Read only");
  }
  webSocketClose(socket: WebSocket) {
    socket.close(1000);
  }

  readExecutionEnvelope(input: ExecutionEnvelopeRequest): ExecutionEnvelope {
    const thread = this.#thread(input);
    const turn = this.#turn(input);
    const executionId = runtimeExecutionId(turn.turnId, turn.generation);
    if (thread.activeTurnId !== turn.turnId || !["active", "running"].includes(turn.status) ||
        executionId !== input.executionId) throw new Error("stale_generation");
    const message = this.#sql.exec<{ text: string; harness: string }>(`
      SELECT m.text, t.harness FROM messages m JOIN turns t ON t.turn_id = m.turn_id
      WHERE m.turn_id = ? AND m.role = 'user'
    `, turn.turnId).one();
    const { checkpoint_of, mode } = this.#sql.exec("SELECT checkpoint_of,mode FROM turns WHERE turn_id=?", turn.turnId).one();
    const summary = mode === "summary" && this.#summaryPlan(turn.turnId);
    const list = !isNode(input.threadId) || !!this.#nodeAccount().node.tools?.includes("list_files");
    return {
      ownerId: input.ownerId, threadId: thread.threadId, turnId: turn.turnId, generation: turn.generation,
      executionId, runtimeRelease: thread.runtimeRelease, ...message,
      text: checkpoint_of || (summary && textOnlySummary(summary))
        ? message.text
        : this.#inputs.prompt(executionId, this.#uploads.context(turn.turnId, message.text), list),
    };
  }
}
