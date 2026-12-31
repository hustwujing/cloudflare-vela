import { newFile, partSize, type FileView } from "../contracts/files";
import { publicError } from "../contracts/errors";
import type { ThreadDO, ThreadRef } from "../durable-objects/thread-do";

const invalid = () => publicError("invalid_request", 400);
export async function uploadRoutes(
  request: Request,
  path: string,
  stub: DurableObjectStub<ThreadDO>,
  ref: ThreadRef,
  bucket: R2Bucket,
  json: (r: Request) => Promise<unknown>,
) {
  const method = request.method;
  if (!path) {
    if (method === "GET")
      return Response.json(await stub.upload(ref, { op: "list" }));
    if (method === "POST") {
      const input = newFile.safeParse(await json(request)).data;
      if (!input) return invalid();
      return Response.json(await stub.upload(ref, { op: "start", input }), {
        status: 201,
      });
    }
  }
  const match =
    /^\/([a-f0-9-]{36})(?:\/(complete|content|parts\/([1-9]\d?)))?$/.exec(path);
  if (!match) return publicError("not_found", 404);
  const [, id, action, n] = match;
  if (!action && method === "DELETE") {
    await stub.upload(ref, { op: "delete", id });
    return new Response(null, { status: 204 });
  }
  if (n && method === "PUT") {
    const sha256 = request.headers.get("x-content-sha256");
    if (!request.body || !sha256 || !/^[a-f0-9]{64}$/.test(sha256))
      return invalid();
    const length = Number(request.headers.get("content-length"));
    if (length > partSize) return invalid();
    const data = new Uint8Array(length || partSize);
    let offset = 0;
    for await (const chunk of request.body) {
      if (offset + chunk.length > data.length) return invalid();
      data.set(chunk, offset);
      offset += chunk.length;
    }
    if (length && length !== offset) return invalid();
    return Response.json(
      await stub.upload(ref, {
        op: "put",
        id,
        number: Number(n),
        sha256,
        data: data.subarray(0, offset),
      }),
    );
  }
  if (action === "complete" && method === "POST") {
    const input = await json(request);
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      Object.keys(input).length
    )
      return invalid();
    return Response.json(await stub.upload(ref, { op: "complete", id }));
  }
  if (action === "content" && (method === "GET" || method === "HEAD")) {
    const result = await stub.upload(ref, { op: "open", id });
    if (result && "file" in result && result.file)
      return content(request, bucket, result);
  }
  return publicError("not_found", 404);
}
function parseRange(range: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match || !size || (!match[1] && !match[2])) return null;
  const first = Number(match[1]),
    last = Number(match[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return null;
  const offset = match[1] ? first : Math.max(0, size - last);
  const end = match[1] && match[2] ? Math.min(size - 1, last) : size - 1;
  return offset <= end ? { offset, length: end - offset + 1 } : null;
}
export async function content(
  request: Request,
  bucket: R2Bucket,
  { file, key, etag, objectVersion }: {
    file: Pick<FileView, "size" | "mime" | "name">;
    key: string;
    etag: string;
    objectVersion?: string;
  },
) {
  const { size, name, mime } = file;
  const range = request.headers.get("range");
  const span =
    range === null ? { offset: 0, length: size } : parseRange(range, size);
  if (!span)
    return new Response(null, {
      status: 416,
      headers: { "content-range": "bytes */" + size },
    });
  const head = request.method === "HEAD";
  const saved = head
    ? await bucket.head(key)
    : await bucket.get(key, range ? { range: span } : {});
  if (!saved || saved.etag !== etag || saved.size !== size ||
      (objectVersion !== undefined && saved.version !== objectVersion)) {
    if (saved && "body" in saved) await (saved.body as ReadableStream).cancel();
    return publicError("not_found", 404);
  }
  const download =
    mime === "application/octet-stream" ||
    new URL(request.url).searchParams.get("download") === "1";
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16),
  );
  return new Response(
    saved && "body" in saved ? (saved.body as ReadableStream) : null,
    {
      status: range ? 206 : 200,
      headers: {
        "accept-ranges": "bytes",
        "content-type": mime,
        "content-length": String(span.length),
        "content-disposition":
          (download ? "attachment" : "inline") +
          "; filename*=UTF-8''" +
          encoded,
        "content-security-policy":
          "sandbox; default-src 'none'; frame-ancestors 'self'",
        "cross-origin-resource-policy": "same-origin",
        ...(range
          ? {
              "content-range": `bytes ${span.offset}-${span.offset + span.length - 1}/${size}`,
            }
          : {}),
      },
    },
  );
}
