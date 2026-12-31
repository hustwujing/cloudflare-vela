import { z } from "zod";
import { command, isNode } from "../contracts/dag";
import { publicError } from "../contracts/errors";
import type { DagDO } from "../durable-objects/dag-do";
import type { ThreadDO } from "../durable-objects/thread-do";
import type { ProjectionRepository } from "../storage/projection-repository";
import { readJson } from "../services/capability";
import { serveArtifact } from "./artifacts";

const input = z.strictObject({
  turnId: z.string(),
  version: z.number(),
  digest: z.string(),
  text: z.string().optional(),
  nodeId: z.string().optional(),
  attempt: z.number().optional(),
  run: z.number().optional(),
});

export async function dagRoutes(
  request: Request,
  ownerId: string,
  repo: ProjectionRepository,
  threads: DurableObjectNamespace<ThreadDO>,
  dags: DurableObjectNamespace<DagDO>,
  files?: R2Bucket,
) {
  const path = new URL(request.url).pathname;
  const match = /^\/api\/threads\/([\w-]+)\/dags(.*)$/.exec(path);
  const missing = () => publicError("not_found", 404);
  if (!match || isNode(match[1])) return missing();
  const threadId = await repo.resolveThread(ownerId, match[1]);
  if (!threadId) return missing();
  const ref = { ownerId, threadId };
  await threads.getByName(threadId).getThread(ref);
  const dag = dags.getByName(threadId);
  const suffix = match[2];
  if (request.method === "GET") {
    if (!suffix) return Response.json(await dag.list(ref));
    const detail = /^\/([\w-]+)\/([1-9]\d*)\/nodes\/([\w-]{1,32})(?:\/artifacts\/(\d+))?$/.exec(suffix);
    if (!detail) return missing();
    const [, turnId, version, id, index] = detail;
    const params = new URL(request.url).searchParams;
    const raw = params.get("attempt");
    if (raw !== null && !/^[1-9]\d{0,7}$/.test(raw)) return publicError("invalid_request", 400);
    const attempt = raw === null ? undefined : Number(raw);
    if (index !== undefined) {
      const file = await dag.artifact(ref, turnId, Number(version), id, index, attempt);
      return serveArtifact(files, file, new Headers());
    }
    const cursor = params.get("cursor") ?? undefined;
    return Response.json(await dag.detail(ref, turnId, Number(version), id, cursor, attempt));
  }
  if (request.method !== "POST" || !/^\/(confirm|reject|direct|replan|revise|cancel|retry)$/.test(suffix)) return missing();
  await threads.getByName(threadId).assertWritable(ref);
  const body = input.safeParse(await readJson(request, 8192)).data;
  const c = command.safeParse({
    ...body,
    ...ref,
    key: request.headers.get("Idempotency-Key"),
    action: suffix.slice(1),
  }).data;
  if (!c) return publicError("invalid_request", 400);
  return Response.json(await dag.command(c));
}
