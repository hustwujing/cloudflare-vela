import { z } from "zod";
import { runtimeRelease } from "../config";
import { isNode } from "../contracts/dag";
import { publicError } from "../contracts/errors";
import { commandKey, isTask, lifecycleAction, statusBatch, taskDraft, taskId, taskInput } from "../contracts/task-center";
import { trialPromptBytes, trialPromptLimit } from "../contracts/trial-prompt";
import type { ThreadDO } from "../durable-objects/thread-do";
import { openCursor, sealCursor } from "../services/workspace-cursor";
import type { ProjectionRepository } from "../storage/projection-repository";

const invalid = () => publicError("invalid_request", 400);
const missing = () => publicError("not_found", 404);
const params = z.object({
  limit: z.string().regex(/^[1-9]\d?$/).transform(Number).pipe(z.int().max(50)).default(20),
  cursor: z.string().regex(/^[0-9a-f]{58,512}$/).optional(),
  archived: z.enum(["0", "1"]).optional(),
  active: z.enum(["0", "1"]).optional(),
  q: z.string().trim().max(160).optional(),
});

type Index = {
  cursorSecret?: string;
  ownerId: string;
  repo: ProjectionRepository;
  threads: DurableObjectNamespace<ThreadDO>;
};

// Only the owning object supplies titles/statuses. Limit each request to
// fifty candidates even for an empty search result on a large account.
async function page(url: URL, tasks: boolean, { ownerId, repo, threads, cursorSecret }: Index) {
  const query = params.safeParse(Object.fromEntries(url.searchParams)).data;
  if (!query || (tasks && query.archived === "1")) return invalid();
  const filter = query.q?.toLowerCase();
  const context = JSON.stringify([ownerId, tasks, query.archived === "1", query.active === "1", filter || ""]);
  const after = query.cursor ? await openCursor(query.cursor, context, cursorSecret) : undefined;
  const count = 50;
  const rows = await repo.list(ownerId, tasks, after, count + 1);
  const results = [];
  let scanned = 0;
  while (scanned < Math.min(count, rows.length) && results.length < query.limit) {
    const end = Math.min(count, scanned + 6, scanned + query.limit - results.length);
    const views = await Promise.all(rows.slice(scanned, end).map(async ({ threadId }) => {
      if (isNode(threadId)) return;
      const ref = { ownerId, threadId };
      const stub = threads.getByName(threadId);
      try {
        return tasks ? await stub.summary(ref) : await stub.metadata(ref);
      } catch (error) {
        if (error instanceof Error && error.message === "not_found") return;
        throw error;
      }
    }));
    for (const view of views) {
      scanned++;
      if (!view) continue;
      if (view.status === "draft" || view.archived !== (query.archived === "1") ||
          (filter && !view.title?.toLowerCase().includes(filter)) || (query.active === "1" && view.idle)) continue;
      results.push(view);
    }
  }
  const nextCursor = rows.length > scanned
    ? await sealCursor(rows[scanned - 1], context, cursorSecret) : null;
  if (tasks) return Response.json({ tasks: results, nextCursor });
  return Response.json({ threads: results, ...(nextCursor ? { nextCursor } : {}) });
}

export async function centerRoutes(
  request: Request, index: Index, body: (request: Request) => Promise<unknown>,
  assertEnabled: () => Promise<void>, trial: boolean,
) {
  const url = new URL(request.url);
  const path = url.pathname;
  const { ownerId, repo, threads } = index;
  const post = request.method === "POST";
  const get = request.method === "GET";
  const key = commandKey.safeParse(request.headers.get("Idempotency-Key")).data;
  if (get && (path === "/api/threads" || path === "/api/tasks")) return page(url, path === "/api/tasks", index);
  if (post && path === "/api/tasks") {
    const input = taskDraft.safeParse(await body(request)).data;
    if (!input || !key) return invalid();
    const threadId = await taskId(ownerId, key);
    const ref = { ownerId, threadId };
    const stub = threads.getByName(threadId);
    const view = await stub.initialize({ ...ref, runtimeRelease, taskTitle: input.title });
    await repo.project(ownerId, view).catch(() => {}); // durable projection outbox
    return Response.json(await stub.metadata(ref), { status: 201 });
  }
  if (post && path === "/api/threads/status") {
    const input = statusBatch.safeParse(await body(request)).data;
    if (!input) return invalid();
    if (!(await repo.ownsAll(ownerId, input.threadIds))) return missing();
    const views = await Promise.all(input.threadIds.map(threadId =>
      threads.getByName(threadId).summary({ ownerId, threadId })));
    return Response.json({ threads: views });
  }

  const lifecycle = /^\/api\/threads\/([\w-]+)\/lifecycle$/.exec(path);
  const task = /^\/api\/tasks\/([\w-]+)(\/submit)?$/.exec(path);
  const id = lifecycle?.[1] ?? task?.[1];
  if (!id || isNode(id) || (task && !isTask(id))) return missing();
  const threadId = await repo.resolveThread(ownerId, id);
  if (!threadId) return missing();
  const ref = { ownerId, threadId };
  const stub = threads.getByName(threadId);
  if (task && get && !task[2]) return Response.json(await stub.summary(ref));
  if (!post) return missing();
  await stub.getThread(ref);
  if (lifecycle) {
    const input = lifecycleAction.safeParse(await body(request)).data;
    if (!input) return invalid();
    const result = await stub.lifecycle(ref, input);
    if ("deleted" in result) await repo.retire(ownerId, threadId).catch(() => {}); // alarm retries
    return Response.json(result);
  }
  if (!task?.[2]) return missing();
  const input = taskInput.safeParse(await body(request)).data;
  if (!input || !key) return invalid();
  const command = { ...ref, ...input, harness: "codex", idempotencyKey: key };
  let turn = await stub.replayStandalone(command);
  if (!turn) {
    if (trial && trialPromptBytes(command.text) > trialPromptLimit) return invalid();
    await assertEnabled();
    turn = await stub.createStandaloneTurn(command);
  }
  try {
    await repo.project(ownerId, await stub.getThread(ref), turn.turnId);
  } catch {
    // The committed submission is recovered by the same key or outbox.
  }
  return Response.json(turn, { status: 201 });
}
