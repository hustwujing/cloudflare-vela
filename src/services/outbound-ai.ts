import { publicFailure } from "../contracts/failures";
import { actions, preflightErrors, type Round, type AttemptReason } from "../contracts/execution";
import type { Observation } from "../storage/model-attempts";
import { runtimeCommand } from "../contracts/control";
import { publicGet } from "./workbench";
import { supported, payload, trialPayload } from "./codex-request";
import { WorkerEntrypoint } from "cloudflare:workers";
import { z } from "zod";
import {
  authenticate,
  readJson,
  signingKey,
  type SandboxIdentity,
  type ExecutionIdentity,
  type SecretEnv,
} from "./capability";
import { liveLimits } from "./model-pricing";
import { estimateInput, receipt } from "./token-budget";
import { maxSourcePages, planningTool } from "../contracts/dag";
import {
  correctionRequest, delegationCall, Denied, finalTrialRequest, InvalidArguments, isPlanning, resultArgs,
  sourceArgs, trialRequest, trialResponse, withCandidates, withResult, withSourcePage,
} from "./trial-model";
import { codexEvents, simulatedResponses } from "./staging-model";

export interface GatewayEnv extends SecretEnv {
  FILES?: R2Bucket;
  AI?: Pick<Ai, "gateway"> & Partial<Pick<Ai, "run">>;
  AI_GATEWAY_ID?: string;
  VELA_ENV?: string;
  VELA_MODEL?: string;
  VELA_MODEL_MODE?: string;
  GLOBAL_STOP?: string;
}
export const aiHost = "ai.vela.internal";
export function modelConfig(env: GatewayEnv) {
  const model = supported.safeParse(env.VELA_MODEL).data;
  const fake = env.VELA_MODEL_MODE === "staging-fake" && env.VELA_ENV === "staging";
  const live = env.VELA_MODEL_MODE === "live" && env.AI && /^[a-z0-9-]{1,64}$/.test(env.AI_GATEWAY_ID ?? "");
  const trial =
    env.VELA_MODEL_MODE === "workers-ai" &&
    env.VELA_ENV === "staging" &&
    env.AI_GATEWAY_ID === "vela-staging" &&
    typeof env.AI?.run === "function";
  if (
    !model ||
    (model === "gpt-oss-20b" ? !trial : !fake && !live) ||
    (env.GLOBAL_STOP !== undefined && env.GLOBAL_STOP !== "false")
  )
    throw Error("execution_disabled");
  return { model, fake, trial };
}

// Project only a single recognized public action. Never persist model text,
// arguments, native IDs, reasoning or provider errors.
function publicAction(response: unknown) {
  const result = z.object({ output: z.array(z.object({
    type: z.string(), name: z.unknown().optional(),
  })) }).safeParse(response).data;
  const items = result?.output.filter(item => item.type !== "reasoning");
  if (items?.length !== 1) return;
  const item = items[0];
  if (item.type === "message") return "message";
  if (item.type === "function_call" || item.type === "custom_tool_call")
    return z.enum(actions).safeParse(item.name).data;
}

// Parse only bounded SSE data lines and preserve the upstream chunks. A terminal
// event without usage is provisional: a later valid terminal event may reconcile it.
function measured(body: ReadableStream<Uint8Array>, settle: (observation: Observation, usage?: unknown) => Promise<boolean>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "",
    bytes = 0,
    verified = false,
    provisional = false;
  async function observe(line: string) {
    if (verified || !line.startsWith("data:") || line.slice(5).trim() === "[DONE]") return;
    if (line.length > 1024 * 1024) throw Error();
    const event = JSON.parse(line.slice(5));
    if (!["response.completed", "response.failed", "response.incomplete"].includes(event.type)) return;
    const status = event.type === "response.completed" ? "completed" :
      event.type === "response.failed" ? "failed" : "incomplete";
    verified = await settle({ status, action: publicAction(event.response) }, event.response?.usage);
    provisional = !verified;
  }
  async function close(status: "interrupted" | "malformed" = "interrupted") {
    if (!verified && !provisional) {
      provisional = true;
      await settle({ status });
    }
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let received = false;
      try {
        const { value, done } = await reader.read();
        received = true;
        if (done) {
          if (pending) await observe(pending + decoder.decode());
          await close();
          controller.close();
          return;
        }
        bytes += value.length;
        if (bytes > 4 * 1024 * 1024) throw Error();
        if (!verified) {
          pending += decoder.decode(value, { stream: true });
          const lines = pending.split("\n");
          pending = lines.pop()!;
          if (pending.length > 1024 * 1024) throw Error();
          for (const line of lines) await observe(line);
        }
        controller.enqueue(value);
      } catch {
        await close(received ? "malformed" : "interrupted").catch(() => {});
        controller.error(Error("gateway_stream_failed"));
        await reader.cancel().catch(() => {});
      }
    },
    async cancel() {
      await Promise.all([reader.cancel(), close()]);
    },
  });
}

function rejectionReason(error: unknown): AttemptReason {
  if (error instanceof Denied) return error.code;
  if (error instanceof InvalidArguments) return isPlanning(error.tool) ? "plan_invalid_arguments" : "invalid_tool_arguments";
  const code = error instanceof Error ? error.message : "";
  switch (code) {
    case "forbidden": case "tool_not_allowed": return "tool_not_allowed";
    case "stale_generation": return "execution_cancelled";
    case "execution_paused": case "execution_disabled": return code;
    case "invalid_revision": case "invalid_review": return code;
    case "invalid_model_response": case "unverified_usage": return code;
    case "input_too_large": return "input_too_large";
    default: return error instanceof z.ZodError ? "invalid_model_response" : "adapter_rejected";
  }
}

export class OutboundAI extends WorkerEntrypoint<GatewayEnv, SandboxIdentity> {
  async fetch(request: Request): Promise<Response> {
    const reject = (status: number) => new Response(null, { status });
    const control = request.url === "https://" + aiHost + "/v1/control";
    const inputs = request.url === "https://" + aiHost + "/v1/inputs";
    const workbench = request.url === "https://" + aiHost + "/v1/workbench";
    if (
      request.method !== "POST" ||
      (!control && !inputs && !workbench && request.url !== "https://" + aiHost + "/v1/responses")
    )
      return reject(403);
    let id: ExecutionIdentity;
    try {
      id = await authenticate(
        request,
        this.ctx.props,
        control ? "control" : inputs ? "inputs" : workbench ? "workbench" : "model",
        await signingKey(this.env.VELA_CAPABILITY_KEY),
      );
    } catch {
      return reject(403);
    }
    let config;
    try {
      config = modelConfig(this.env);
    } catch {
      return reject(503);
    }
    const { model, fake, trial } = config;
    if (control) {
      if (!trial) return reject(403);
      try {
        const command = runtimeCommand.parse(await readJson(request, 32768));
        await this.ctx.exports.CapacityDO.getByName("global").assertEnabled();
        const reply = await this.ctx.exports.ThreadDO.getByName(id.threadId).runtimeControl(id, command);
        return Response.json(reply, { headers: { "cache-control":"no-store" } });
      } catch { return reject(403); }
    }
    if (inputs) {
      try {
        const batch = z.union([z.literal("current"), z.uuid()]);
        const query = z
          .union([
            z.strictObject({ batch }),
            z.strictObject({ batch, index: z.int().nonnegative(), part: z.int().nonnegative() }),
          ])
          .parse(await readJson(request, 512));
        await this.ctx.exports.CapacityDO.getByName("global").assertEnabled();
        const thread = this.ctx.exports.ThreadDO.getByName(id.threadId);
        if (!("index" in query)) return Response.json(await thread.inputManifest(id, query.batch));
        const { key, size, etag, sha256, objectVersion, offset, length } = await thread.inputPart(
          id,
          query.batch,
          query.index,
          query.part,
        );
        const saved = await this.env.FILES?.get(key, { range: { offset, length } });
        if (
          !saved ||
          saved.size !== size ||
          (objectVersion && saved.version !== objectVersion) ||
          (etag && saved.etag !== etag) ||
          (sha256 && saved.customMetadata?.sha256 !== sha256) ||
          (!etag && !sha256)
        ) {
          await saved?.body.cancel();
          return reject(409);
        }
        return new Response(saved.body, {
          headers: { "content-type": "application/octet-stream", "content-length": String(length) },
        });
      } catch (error) {
        if (
          error instanceof Error &&
          ["invalid_request", "not_found", "stale_generation", "execution_disabled"].includes(error.message)
        )
          return reject(403);
        return reject(error instanceof z.ZodError ? 400 : 503);
      }
    }
    if (workbench) {
      if (!trial || model !== "gpt-oss-20b") return reject(403);
      try {
        const { url } = z.strictObject({ url: z.string() }).parse(await readJson(request, 1024));
        await this.ctx.exports.CapacityDO.getByName("global").assertEnabled();
        const thread = this.ctx.exports.ThreadDO.getByName(id.threadId);
        const receipt = await thread.authorizeDownload(id, url);
        try {
          return await publicGet(url, AbortSignal.any([request.signal, AbortSignal.timeout(7500)]));
        } catch {
          if (receipt) await thread.mirrorFailed(id, receipt);
          return reject(403);
        }
      } catch {
        return reject(403);
      }
    }
    const uuid = z.uuid().safeParse(request.headers.get("x-vela-request-id")).data;
    // Leave framing headroom beyond the worst-case byte-token bound.
    const data = (trial ? trialPayload : payload).safeParse(
      await readJson(request, 96 * 1024).catch(() => null),
    ).data;
    if (!data || data.model !== model || !uuid) return reject(403);
    const { client_metadata, prompt_cache_key, ...safe } = data;
    const thread = this.ctx.exports.ThreadDO.getByName(id.threadId);
    const ticket = await thread.modelTicket(id).catch(() => null);
    if (!ticket) return reject(403);
    const record = async (reason?: string, preflight = false) => {
      try { await thread.recordModelError(id, ticket, reason, preflight); }
      catch { /* A cancelled or retired execution must not reopen for diagnostics. */ }
    };
    const preflight = async (error: unknown) => {
      const code = error instanceof Error ? error.message : "";
      const reason = z.enum(preflightErrors).safeParse(trial && code === "budget_exhausted" ? "trial_budget_exhausted" : code).data;
      if (reason) await record(reason, true);
      return code;
    };
    let query;
    let role: Parameters<typeof trialRequest>[1];
    try {
      if (trial) {
        role = await thread.modelMode(id);
        query = trialRequest(data, role);
      }
    } catch (error) {
      await preflight(error);
      return reject(403);
    }
    const baseId = id.executionId + ":" + uuid.toLowerCase();
    const capacity = this.ctx.exports.CapacityDO.getByName("global");
    const claim = async (requestId: string, providerQuery: unknown, continuation?: Round["continuation"]) => {
      try {
        const requireRunning = continuation === "correction" || continuation === "read_source";
        const scope = await thread.modelScope(id, requireRunning);
        const permit = await capacity.claimUsage({
          ...id,
          requestId,
          scope,
          model,
          estimatedInput: estimateInput(providerQuery, model),
          transport: trial ? "native" : "stream",
          simulated: fake,
          continuation: continuation ?? undefined,
        });
        if (permit.reused) return reject(409); // Replay must never reach the provider.
        if (!continuation) await record();
        const observe = (update: Observation, withheld = false) =>
          capacity.observeModel({ ...id, requestId }, update, withheld).then(() => true, () => false);
        const settle = async (observation: Observation, value?: unknown) => {
          const usage = receipt(value, model, permit.output, fake);
          if (!trial && observation.status) {
            const reason = observation.status === "failed" ? "provider_failed" :
              observation.status === "incomplete" ? "provider_incomplete" :
              observation.status === "malformed" ? "invalid_model_response" : undefined;
            if (reason) {
              observation.reason = reason;
              await record(reason);
            }
          }
          const actualMicroUsd = await capacity.recordUsage({ ...id, requestId, usage, observation });
          if (actualMicroUsd !== undefined && usage)
            console.info("model_usage", { model, ...usage, actualMicroUsd, simulated: fake });
          return usage !== null;
        };
        const remaining = "remainingTrialCalls" in permit ? permit.remainingTrialCalls : 0;
        // This local receipt is only for a fresh permit rejected before
        // dispatch. Preserve trial counters and the replay fence.
        const unsent = (reason: AttemptReason) => capacity.recordUsage({
          ...id, requestId, usage: { input: 0, output: 0, cached: 0, cacheWrite: 0 },
          observation: { status: "interrupted", reason },
        });
        return { output: permit.output, remaining, settle, observe, requireRunning, unsent };
      } catch (error) {
        const code = await preflight(error);
        if (code === "model_token_budget_exhausted" || code === "model_token_budget_busy")
          return Response.json({ code }, { status: code === "model_token_budget_busy" ? 429 : 400 });
        if (trial && (code === "trial_segment_exhausted" || code === "budget_exhausted"))
          return Response.json({ code: code === "budget_exhausted" ? "trial_budget_exhausted" : code }, { status: 429 });
        return reject(code === "budget_exhausted" ? 429 : code === "idempotency_conflict" ? 409 : 403);
      }
    };
    if (query) {
      const last = query.input.at(-1);
      const previous = query.input.at(-2);
      if (
        last &&
        "type" in last &&
        last.type === "function_call_output" &&
        previous &&
        "name" in previous &&
        previous.name === "write_output"
      ) {
        if (last.output !== "vela:write_verified") return reject(403);
        try {
          await thread.assertModelAllowed(id);
          await capacity.assertEnabled();
          return codexEvents(model, { text: "[Vela] 已写入工作区，文件将在任务成功后提供下载。" });
        } catch {
          return reject(403);
        }
      }
      let inspected: string | undefined;
      let continuation: Round["continuation"] = null;
      let corrected = false, reads = 0;
      let prior: ReturnType<typeof trialRequest> | undefined;
      const ids = new Set<string>();
      // One lookup or bounded source pages, plus at most one correction
      // across the entire signed request. Never retry provider I/O.
      for (let i = 0; i < maxSourcePages + 2; i++) {
        if (request.signal.aborted) return reject(403);
        const attempt = await claim(i ? baseId + ":" + i : baseId, query, continuation);
        if (attempt instanceof Response) return attempt;
        let settled = false, verified = false;
        let providerReason: AttemptReason | undefined;
        try {
          if (!(attempt.remaining > 0)) query = finalTrialRequest(query, role);
          if (attempt.requireRunning) {
            await capacity.assertEnabled();
            await thread.assertModelAllowed(id, true);
            if (continuation === "correction" && (!query.tools.length ||
                (!role?.liveSummary && (await thread.modelMode(id)).liveSummary)))
              throw new Denied(isPlanning(query.tools[0]?.name) ? "plan_wrong_phase" : undefined);
          }
          if (request.signal.aborted) throw Error("stale_generation");
          query.max_output_tokens = attempt.output;
        } catch (error) {
          const reason = rejectionReason(error);
          await attempt.unsent(reason);
          await record(reason);
          return reject(403);
        }
        // From the first provider invocation onward an error can represent
        // billable work. Only a measured receipt may release that hold.
        try {
          const raw = await this.env.AI!.run!("@cf/openai/gpt-oss-20b", query, {
            gateway: {
              id: "vela-staging",
              skipCache: true,
              collectLog: false,
              retries: { maxAttempts: 1 },
              requestTimeoutMs: 120000,
            },
          });
          // Provider usage is independent of whether the tool or answer is valid.
          const result = z
            .object({
              status: z.enum(["completed", "failed", "incomplete"]),
              usage: z.unknown().optional(),
            })
            .safeParse(raw).data;
          const action = publicAction(raw);
          providerReason = result?.status === "completed" ? undefined :
            result?.status === "failed" ? "provider_failed" :
            result?.status === "incomplete" ? "provider_incomplete" : "invalid_model_response";
          verified = await attempt.settle({
            responseAt: Date.now(), status: result?.status ?? "malformed", action, reason: providerReason,
          }, result?.usage);
          settled = true;
          if (providerReason) throw Error("provider_failed");
          if (isPlanning(action) && (!role || planningTool(role) !== action)) throw new Denied("plan_wrong_phase");
          const current = z.object({ output: z.array(z.object({
            type: z.string(), call_id: z.unknown().optional(), name: z.unknown().optional(),
          })) }).safeParse(raw).data;
          const actions = current?.output.filter(item => item.type !== "reasoning") ?? [];
          if (actions.length > 1 && actions.some(item => item.type === "function_call" && isPlanning(item.name)))
            throw new Denied("plan_multiple_calls");
          for (const item of actions) {
            if (item.type !== "function_call" || typeof item.call_id !== "string") continue;
            if (ids.has(item.call_id)) throw new Denied(isPlanning(item.name) ? "plan_call_replayed" : undefined);
            ids.add(item.call_id);
          }
          if (prior) {
            if (!verified) throw Error("unverified_usage");
            if (action !== query.tools[0].name)
              throw new Denied(isPlanning(query.tools[0].name) ? "plan_tool_unavailable" : undefined);
            await thread.assertModelAllowed(id, true);
            await capacity.assertEnabled();
            if (request.signal.aborted) throw Error("stale_generation");
          }
          const tool = delegationCall(raw, query, data);
          if (!tool) {
            if (role?.mode === "revise" || role?.mode === "replan") throw Error("invalid_revision");
            const reply = trialResponse(raw, data, query, role);
            await attempt.observe({ adapter: "accepted" });
            // A live result may land even during the observation RPC.
            // Keep this authorization check last before release to Codex.
            if (action !== "message" && !role?.liveSummary && (await thread.modelMode(id)).liveSummary) {
              await attempt.observe({ action, adapter: "rejected", reason: "tool_not_allowed" }, true);
              await record("tool_not_allowed");
              return reject(502);
            }
            return reply;
          }
          const { call, params, usage } = tool;
          // Only the correction request has a narrowed tool schema.
          query = prior ?? query;
          prior = undefined;
          if (call.name === "read_source") {
            if (role?.mode !== "node" || reads >= maxSourcePages) throw Error("forbidden");
            const page = await thread.readSource(id, sourceArgs.parse(params).page);
            query = withSourcePage(query, call, page, ++reads);
            continuation = "read_source";
            await attempt.observe({ adapter: "accepted" });
            continue;
          }
          if (call.name === "inspect_candidates") {
            if (inspected || role?.mode !== "reviewer") throw Error("forbidden");
            continuation = "inspect_candidates";
            z.strictObject({}).parse(params);
            const result = await thread.reviewCandidates(id);
            query = withCandidates(query, call, result.output);
            inspected = result.candidate;
            await attempt.observe({ adapter: "accepted" });
            continue;
          }
          if (call.name === "submit_review") {
            const text = await thread.stageReview(id, params, inspected);
            await attempt.observe({ adapter: "accepted" });
            return codexEvents(model, { text }, usage);
          }
          if (call.name !== "get_dag_results") {
            const text = await thread.stageDag(id, call.name, params).catch((error: unknown) => {
              if (error instanceof Error && error.message === "forbidden") throw new Denied("plan_wrong_phase");
              if (error instanceof Error && error.message === "invalid_request") throw new Denied("plan_invalid_inputs");
              if (error instanceof Error && error.message === "idempotency_conflict") throw new Denied("plan_call_replayed");
              throw error;
            });
            await attempt.observe({ adapter: "accepted" });
            return codexEvents(model, { text }, usage);
          }
          continuation = "get_dag_results";
          const output = await thread.dagResult(id, resultArgs.parse(params).id);
          query = withResult(query, call, output, role);
          await attempt.observe({ adapter: "accepted" });
        } catch (error) {
          if (!settled) {
            await attempt.settle({ status: "failed", reason: "provider_failed" }).catch(() => {});
            await record("provider_failed");
            return reject(502);
          }
          let reason = providerReason ?? rejectionReason(error);
          if (error instanceof InvalidArguments && error.ranges.length) {
            try { await thread.checkPlanRanges(id, error.tool, error.ranges); }
            catch (scopeError) {
              reason = scopeError instanceof Error && scopeError.message === "invalid_request" ? "plan_invalid_inputs"
                : scopeError instanceof Error && scopeError.message === "forbidden" ? "plan_wrong_phase"
                : rejectionReason(scopeError);
            }
          }
          const observed = await attempt.observe({ adapter: "rejected", reason });
          if (publicFailure(reason).retryClass === "correct" && observed && verified && !corrected && error instanceof InvalidArguments && !request.signal.aborted &&
              (error.tool !== "submit_review" || !!inspected)) {
            const next = correctionRequest(query, error, data, attempt.remaining);
            if (next) {
              corrected = true;
              continuation = "correction";
              prior = query;
              query = next;
              continue;
            }
          }
          await record(reason);
          return reject(502);
        }
      }
      return reject(502);
    }

    const providerQuery = { ...safe, store: false, max_output_tokens: liveLimits.output };
    const attempt = await claim(baseId, providerQuery);
    if (attempt instanceof Response) return attempt;
    try {
      const response = fake
        ? await simulatedResponses(model, data.input, (await thread.readExecutionEnvelope(id)).text)
        : await this.env.AI!.gateway(this.env.AI_GATEWAY_ID!).run(
            {
              provider: "openai",
              endpoint: "responses",
              headers: {
                "Content-Type": "application/json",
                "cf-aig-collect-log": "false",
                "cf-aig-collect-log-payload": "false",
                "cf-aig-skip-cache": "true",
                "cf-aig-max-attempts": "1",
              },
              query: { ...providerQuery, max_output_tokens: attempt.output },
            },
            { signal: AbortSignal.timeout(120000) },
          );
      await attempt.observe({ responseAt: Date.now() });
      if (
        response.status !== 200 ||
        response.redirected ||
        !response.body ||
        response.headers.get("content-type")?.split(";")[0].trim() !== "text/event-stream"
      ) {
        await response.body?.cancel();
        throw Error("gateway_failed");
      }
      return new Response(measured(response.body, attempt.settle), {
        headers: { "content-type": "text/event-stream" },
      });
    } catch {
      await attempt.settle({ status: "failed" }).catch(() => {});
      return reject(502);
    }
  }
}
