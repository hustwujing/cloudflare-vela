import { isNode } from "../contracts/dag";
import { requireIdentity, type Env } from "../auth/session";
import { publicError } from "../contracts/errors";
import type { ThreadDO } from "../durable-objects/thread-do";
import { ObjectStore } from "../storage/objects";
import { ProjectionRepository } from "../storage/projection-repository";

export async function download(
  request: Request,
  env: Env & { FILES?: R2Bucket },
  threads: DurableObjectNamespace<ThreadDO>,
  artifactId: string,
) {
  const headers = new Headers();
  const { userId: ownerId } = await requireIdentity(request, env, headers);
  const [threadId, turnId, index, ...rest] = artifactId.split(".");
  if (
    !threadId || isNode(threadId) ||
    !turnId ||
    !/^\d+$/.test(index) ||
    rest.length ||
    (await new ProjectionRepository(env.DB).resolveTurn(ownerId, turnId)) !== threadId
  )
    return publicError("not_found", 404);
  const file = await threads
    .getByName(threadId)
    .getArtifact({ ownerId, threadId, artifactId })
    .catch(() => null);
  return serveArtifact(env.FILES,file,headers);
}
export async function serveArtifact(files:R2Bucket|undefined,
  file:{name:string;size:number;sha256:string;objectKey:string;objectVersion?:string}|null,headers:Headers) {
  if (!file || !files) return publicError("not_found", 404);
  const object = await new ObjectStore(files).openAuthorizedArtifact(file);
  if (!object) return publicError("not_found", 404);
  const name = encodeURIComponent(file.name.split("/").at(-1)!).replace(
    /['()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16),
  );
  headers.set("content-disposition", `attachment; filename="download"; filename*=UTF-8''${name}`);
  headers.set("content-type", "application/octet-stream");
  headers.set("content-length", String(file.size));
  headers.set("content-security-policy", "sandbox");
  return new Response(object.body, { headers });
}
