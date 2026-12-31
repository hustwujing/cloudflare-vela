import { commandKey, projectReference } from "../contracts/task-center";
import { projectCommand } from "../contracts/project";
import { publicError } from "../contracts/errors";
import type { ThreadDO, ThreadRef } from "../durable-objects/thread-do";
import { content } from "./uploads";

type Stub = DurableObjectStub<ThreadDO>;
const invalid = () => publicError("invalid_request", 400);
async function lines(stub: Stub, ref: ThreadRef, bucket: R2Bucket, version: number) {
  const { file, key, etag, sha256, objectVersion } = await stub.projectOpen(ref, version);
  if (file.size > 65536) throw Error("invalid_request");
  const obj = await bucket.get(key);
  if (!obj || obj.etag !== etag || obj.size !== file.size ||
      (objectVersion !== undefined && obj.version !== objectVersion)) {
    await obj?.body.cancel();
    throw Error("not_found");
  }
  const data = await obj.arrayBuffer();
  if (
    file.size &&
    sha256 !==
      Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("")
  )
    throw Error("not_found");
  let text;
  try {
    text = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    throw Error("invalid_request");
  }
  if (text.includes("\0")) throw Error("invalid_request");
  const lines = text.split("\n");
  if (lines.length > 2048) throw Error("invalid_request");
  return lines;
}
// A single replacement hunk keeps worst-case time and memory linear.
function diff(a: string[], b: string[]) {
  let start = 0,
    end = 0;
  while (start < Math.min(a.length, b.length) && a[start] === b[start]) start++;
  while (end < Math.min(a.length, b.length) - start && a.at(-1 - end) === b.at(-1 - end)) end++;
  const group = (op: string, lines: string[]) => lines.map((text) => ({ op, text }));
  return {
    lines: [
      ...group(" ", a.slice(0, start)),
      ...group("-", a.slice(start, a.length - end)),
      ...group("+", b.slice(start, b.length - end)),
      ...group(" ", a.slice(a.length - end)),
    ],
  };
}
export async function projectRoutes(
  request: Request,
  path: string,
  stub: Stub,
  ref: ThreadRef,
  bucket: R2Bucket,
  json: (r: Request) => Promise<unknown>,
) {
  if (path === "/reference" && request.method === "POST") {
    await stub.assertWritable(ref);
    const input = projectReference.safeParse(await json(request)).data;
    const key = commandKey.safeParse(request.headers.get("Idempotency-Key")).data;
    if (!input || !key) return invalid();
    return Response.json(await stub.referenceProject(ref, input, key), { status: 201 });
  }
  if (!path && request.method === "POST") {
    const command = projectCommand.safeParse(await json(request)).data;
    const key = request.headers.get("Idempotency-Key");
    if (!command || !key) return invalid();
    return Response.json(await stub.projectWrite(ref, command, key));
  }
  if (request.method === "GET") {
    if (!path || path === "/history") return Response.json(await stub.projectList(ref, !!path));
    if (path === "/diff") {
      const params = new URL(request.url).searchParams;
      const versions = ["from", "to"].map((k) => params.get(k) ?? "");
      if (versions.some((v) => !/^\d{1,15}$/.test(v))) return invalid();
      const [a, b] = await Promise.all(versions.map((v) => lines(stub, ref, bucket, Number(v))));
      return Response.json(diff(a, b));
    }
  }
  const version = /^\/versions\/([1-9]\d{0,14})\/content$/.exec(path)?.[1];
  if (version && ["GET", "HEAD"].includes(request.method))
    return content(request, bucket, await stub.projectOpen(ref, Number(version)));
  return publicError("not_found", 404);
}
