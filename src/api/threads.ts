import { centerRoutes } from "./task-center";
import { prioritySettings } from "../contracts/admission";
import { controlAction } from "../contracts/control";
import { projectRoutes } from "./project";
import type { CapacityDO } from "../durable-objects/capacity-do";
import { uploadRoutes } from "./uploads";
import { examples } from "../contracts/examples";
import { attachmentIds } from "../contracts/files";
import { dagRoutes } from "./dags";
import { isNode } from "../contracts/dag";
import type { DagDO } from "../durable-objects/dag-do";
import { trialPromptBytes, trialPromptLimit } from "../contracts/trial-prompt";
import { runtimeRelease } from "../config";
import { z } from "zod";
import { requireSession, type Env } from "../auth/session";
import { publicError, threadError } from "../contracts/errors";
import type { ThreadDO } from "../durable-objects/thread-do";
import { ProjectionRepository } from "../storage/projection-repository";

const newThread = z.strictObject({});
const newTurn = z.strictObject({
  exampleId: z.enum(examples.map(e => e.exampleId)).optional(),
  attachmentIds: attachmentIds.optional(),
  text: z.string(),
  harness: z.literal("codex").default("codex"),
  firstTurnOnly: z.literal(true).optional(),
});
const cancel = z.strictObject({ generation: z.int().positive() });

async function body(request: Request) {
  if (!request.body) return {};
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return null;
  }
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0;
    let json = "";
    for await (const chunk of request.body) {
      bytes += chunk.length;
      if (bytes > 400_000) return null;
      json += decoder.decode(chunk, { stream: true });
    }
    return JSON.parse(json + decoder.decode());
  } catch {
    return null;
  }
}

async function projectAfterCommit(write: () => Promise<void>) {
  try {
    await write();
  } catch {
    // The DO committed both the mutation and its pending projection event atomically.
    // A failed snapshot read or D1 write leaves that event available for replay.
  }
}

async function handle(
  request: Request, ownerId: string, repo: ProjectionRepository, threads: DurableObjectNamespace<ThreadDO>,
  assertEnabled: () => Promise<void>, tokenHash: string, trial: boolean, bucket?: R2Bucket, capacity?: DurableObjectNamespace<CapacityDO>,
  cursorSecret?: string,
) {
  const url = new URL(request.url);
  const get = request.method === "GET";
  const post = request.method === "POST";
  if (url.pathname === "/api/account/priority" && capacity) {
    const account = capacity.getByName("global");
    if (get) return Response.json(await account.accountPriority(ownerId));
    if (post) {
      const input = prioritySettings.safeParse(await body(request)).data;
      if (!input) return publicError("invalid_request", 400);
      return Response.json(await account.setAccountPriority(ownerId, input.defaultPriority));
    }
  }
  if ((get && url.pathname === "/api/threads") || /^\/api\/(tasks(?:\/|$)|threads\/(status$|[^/]+\/lifecycle$))/.test(url.pathname))
    return centerRoutes(request, { ownerId, repo, threads, cursorSecret }, body, assertEnabled, trial);
  if (url.pathname === "/api/threads") {
    if (post) {
      if (!newThread.safeParse(await body(request)).success) return publicError("invalid_request", 400);
      const threadId = crypto.randomUUID();
      const view = await threads.getByName(threadId).initialize({ threadId, ownerId, runtimeRelease });
      await projectAfterCommit(() => repo.project(ownerId, view));
      return Response.json(view, { status: 201 });
    }
  }

  const cancelMatch = /^\/api\/turns\/([^/]+)\/cancel$/.exec(url.pathname);
  if (post && cancelMatch) {
    const turnId = cancelMatch[1];
    const threadId = await repo.resolveTurn(ownerId, turnId);
    if (!threadId || isNode(threadId)) return publicError("not_found", 404);
    const stub = threads.getByName(threadId);
    const ref = { ownerId, threadId };
    await stub.assertTurnOwner({ ...ref, turnId });
    const input = cancel.safeParse(await body(request)).data;
    if (!input) return publicError("invalid_request", 400);
    const turn = await stub.cancelTurn({ ...ref, turnId, generation: input.generation });
    await projectAfterCommit(async () => repo.project(ownerId, await stub.getThread(ref)));
    return Response.json(turn);
  }

  const admission = /^\/api\/threads\/([^/]+)\/turns\/([^/]+)\/admission$/.exec(url.pathname);
  if (get && admission) {
    const threadId = await repo.resolveThread(ownerId, admission[1]);
    if (!threadId || isNode(threadId)) return publicError("not_found", 404);
    return Response.json(await threads.getByName(threadId).admission({ ownerId, threadId, turnId: admission[2] }));
  }

  const execution = /^\/api\/threads\/([^/]+)\/turns\/([^/]+)\/execution$/.exec(url.pathname);
  if (get && execution) {
    const threadId = await repo.resolveThread(ownerId, execution[1]);
    if (!threadId || isNode(threadId)) return publicError("not_found", 404);
    const cursor = url.searchParams.get("cursor") ?? "0";
    if (!/^(0|[1-9]\d{0,8})$/.test(cursor)) return publicError("invalid_request", 400);
    return Response.json(await threads.getByName(threadId).execution(
      { ownerId, threadId, turnId: execution[2] }, Number(cursor),
    ));
  }

  const usage = /^\/api\/threads\/([^/]+)\/turns\/([^/]+)\/usage$/.exec(url.pathname);
  if (get && usage && capacity) {
    const threadId = await repo.resolveThread(ownerId, usage[1]);
    if (!threadId || isNode(threadId)) return publicError("not_found", 404);
    const ref = { ownerId, threadId, turnId: usage[2] };
    await threads.getByName(threadId).assertTurnOwner(ref);
    return Response.json(await capacity.getByName("global").taskUsage(ref));
  }

  const files = /^\/api\/threads\/([^/]+)\/(files|project)(\/.*)?$/.exec(url.pathname);
  if (files && bucket) {
    const threadId = await repo.resolveThread(ownerId, files[1]);
    if (!threadId || isNode(threadId)) return publicError("not_found", 404);
    const route = files[2] === "project" ? projectRoutes : uploadRoutes;
    return route(request, files[3] ?? "", threads.getByName(threadId), { ownerId, threadId }, bucket, body);
  }

  const match = /^\/api\/threads\/([^/]+)(?:\/(messages|turns|events|control))?$/.exec(url.pathname);
  if (!match) return publicError("not_found", 404);
  const threadId = await repo.resolveThread(ownerId, match[1]);
  if (!threadId || isNode(threadId)) return publicError("not_found", 404);
  const stub = threads.getByName(threadId);
  const ref = { ownerId, threadId };
  if (match[2] === "control") {
    if (get) return Response.json(await stub.controlView(ref), { headers: { "cache-control": "no-store" } });
    if (post) {
      const action = controlAction.safeParse(await body(request)).data;
      const key = request.headers.get("Idempotency-Key");
      if (!action || !key || !/^[!-~]{1,128}$/.test(key)) return publicError("invalid_request", 400);
      if (
        ["steer", "queue", "resume", "approve", "answer"].includes(action.action) &&
        !(await stub.replayControl(ref, action, key))
      )
        await assertEnabled();
      return Response.json(await stub.control(ref, action, key), {
        headers: { "cache-control": "no-store" },
      });
    }
  }
  if (get && !match[2]) return Response.json(await stub.metadata(ref));
  if (get && match[2] === "events") {
    await stub.getThread(ref);
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      if (request.headers.get("origin") !== url.origin) return publicError("forbidden", 403);
      const response = await stub.fetch("https://thread/events", { headers: { upgrade: "websocket", "x-vela-owner": ownerId, "x-vela-session": tokenHash } });
      if (!response.webSocket) return publicError("internal_error", 500);
      return new Response(null, { status: 101, webSocket: response.webSocket });
    }
    const cursor = url.searchParams.get("cursor") ?? "0";
    if (!/^(0|[1-9]\d*)$/.test(cursor)) return publicError("invalid_request", 400);
    return Response.json(await stub.listEvents(Number(cursor)));
  }
  if (get && match[2] === "messages") {
    const cursor = url.searchParams.get("cursor") ?? undefined;
    return Response.json(await stub.listMessages({ ...ref, cursor }));
  }
  if (post && match[2] === "turns") {
    await stub.assertWritable(ref);
    const idempotencyKey = request.headers.get("Idempotency-Key");
    const input = newTurn.safeParse(await body(request)).data;
    if (!input || !idempotencyKey) return publicError("invalid_request", 400);
    const command = { ...ref, ...input, idempotencyKey };
    let turn = await stub.replayTurn(command);
    if (!turn) {
      if (trial && trialPromptBytes(input.text) > trialPromptLimit) return publicError("invalid_request", 400);
      await assertEnabled();
      turn = await stub.createTurn(command);
    }
    await projectAfterCommit(async () => repo.project(ownerId, await stub.getThread(ref), turn.turnId));
    return Response.json(turn, { status: 201 });
  }
  return publicError("not_found", 404);
}

export async function threadRoutes(
  request: Request, env: Env & { VELA_CAPABILITY_KEY?: string; VELA_MODEL_MODE?: string; FILES?:R2Bucket }, namespace: DurableObjectNamespace<ThreadDO>,
  assertEnabled: () => Promise<void>, dags?:DurableObjectNamespace<DagDO>,
  capacity?: DurableObjectNamespace<CapacityDO>,
): Promise<Response> {
  const headers = new Headers();
  const { identity: { userId }, tokenHash } = await requireSession(request, env, headers);
  const repo=new ProjectionRepository(env.DB);
  const response = await (dags && /^\/api\/threads\/[^/]+\/dags(?:\/|$)/.test(new URL(request.url).pathname)
    ? dagRoutes(request,userId,repo,namespace,dags,env.FILES)
    : handle(request, userId, repo, namespace, assertEnabled, tokenHash, env.VELA_MODEL_MODE === "workers-ai", env.FILES, capacity, env.VELA_CAPABILITY_KEY))
    .catch(threadError);
  for (const [name, value] of headers) response.headers.append(name, value);
  return response;
}
