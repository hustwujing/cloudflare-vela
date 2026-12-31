/// <reference types="@cloudflare/vitest-pool-workers/types" />
import {
  applyD1Migrations,
  evictDurableObject,
  type D1Migration,
  runInDurableObject,
} from "cloudflare:test";
import { env as bindings } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import { UploadStore } from "../../src/storage/uploads";
import worker, { type ThreadDO, type CapacityDO } from "../../src/index";
import { createSession, type Env } from "../../src/auth/session";

const env = bindings as Env & {
  FILES: R2Bucket;
  TEST_MIGRATIONS: D1Migration[];
  CAPACITY: DurableObjectNamespace<CapacityDO>;
  THREAD: DurableObjectNamespace<ThreadDO>;
};
const origin = "https://vela.test";
const threads = "/api/threads";
const prompt = { text: "a private prompt", harness: "codex" };
const key = { "Idempotency-Key": "request-1" };
const aliceId = crypto.randomUUID();
const bobId = crypto.randomUUID();
let alice: string;
let bob: string;

async function login(userId: string, name: string) {
  await env.DB.prepare("INSERT INTO users VALUES (?, ?, ?, 'v1', 1, '', '')")
    .bind(userId, name, name)
    .run();
  return (await createSession(userId, env)).split(";")[0];
}

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.exec("DELETE FROM users");
  alice = await login(aliceId, "alice");
  bob = await login(bobId, "bob");
});

function call(
  path: string,
  cookie: string,
  body?: unknown,
  extra: Record<string, string> = {},
  settings = {},
) {
  return worker.fetch(
    new Request(origin + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { origin, "content-type": "application/json", cookie, ...extra },
      body: JSON.stringify(body),
    }),
    { ...env, ...settings },
    { exports: { ThreadDO: env.THREAD, CapacityDO: env.CAPACITY } },
  );
}

async function create() {
  const response = await call(threads, alice, {});
  expect(response.status).toBe(201);
  const { threadId } = await response.json<{ threadId: string }>();
  return threads + "/" + threadId;
}

type View = { id: string; mime: string; parts: unknown[] };
async function start(
  path: string,
  size: number,
  name = "a.txt",
  mime = "text/plain",
) {
  const r = await call(path, alice, { size, name, mime });
  expect(r.status).toBe(201);
  return (await r.json<View>()).id;
}
function raw(path: string, method: string, body?: Uint8Array, extra = {}) {
  return worker.fetch(
    new Request(origin + path, {
      method,
      headers: { origin, cookie: alice, ...extra },
      body,
    }),
    env,
    { exports: { ThreadDO: env.THREAD, CapacityDO: env.CAPACITY } },
  );
}
async function put(path: string, data: Uint8Array, n = 1, bad = false) {
  const hash = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
    (x) => x.toString(16).padStart(2, "0"),
  ).join("");
  return raw(path + "/parts/" + n, "PUT", data, {
    "x-content-sha256": bad ? "0".repeat(64) : hash,
  });
}
const bytes = (s: string) => new TextEncoder().encode(s);
it("rejects invalid names, sizes and foreign uploads; checks retries and ranges", async () => {
  const path = (await create()) + "/files";
  for (const name of ["../a", "a\\x", "a\n", ".."])
    expect((await call(path, alice, { name, size: 1 })).status).toBe(400);
  expect((await call(path, alice, { name: "a", size: 536870913 })).status).toBe(
    400,
  );
  const file = path + "/" + (await start(path, 3, "evil.html", "image/png"));
  expect((await call(path, bob)).status).toBe(404);
  for (const n of [0, 100])
    expect((await put(file, bytes("abc"), n)).status).toBe(404);
  expect((await put(file, bytes("abc"), 99)).status).toBe(400);
  expect((await put(file, bytes("ab"))).status).toBe(400);
  expect((await put(file, bytes("abc"), 1, true)).status).toBe(400);
  for (let i = 0; i < 2; i++)
    expect((await put(file, bytes("abc"))).status).toBe(200);
  expect((await put(file, bytes("def"))).status).toBe(409);
  for (let i = 0; i < 2; i++)
    expect((await call(file + "/complete", alice, {})).status).toBe(200);
  const url = file + "/content";
  expect((await call(url, bob)).status).toBe(404);
  expect((await raw(url, "HEAD")).headers.get("content-disposition")).toMatch(
    /^attachment/,
  );
  for (const range of [
    "bytes=5-",
    "bytes=2-1",
    "bytes=0-1,2-",
    "bytes=-0",
    "x",
  ])
    expect((await raw(url, "GET", undefined, { range })).status).toBe(416);
  const part = await raw(url, "GET", undefined, { range: "bytes=-2" });
  expect(part.status).toBe(206);
  expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes("bc"));
  expect((await raw(file, "DELETE")).status).toBe(204);
  expect((await call(url, alice)).status).toBe(404);
});
it("binds ordered files to user messages, isolates threads and detects conflicting replay", async () => {
  const path = await create(),
    files = path + "/files";
  const a = await start(files, 3),
    b = await start(files, 0);
  await put(files + "/" + a, bytes("hey"));
  for (const id of [a, b])
    expect((await call(files + "/" + id + "/complete", alice, {})).status).toBe(
      200,
    );
  const send = (thread: string, attachmentIds: string[]) =>
    call(thread + "/turns", alice, { ...prompt, attachmentIds }, key);
  expect((await send(await create(), [a])).status).toBe(404);
  expect((await send(path, [a, a])).status).toBe(400);
  for (let i = 0; i < 2; i++)
    expect((await send(path, [b, a])).status).toBe(201);
  expect((await send(path, [a, b])).status).toBe(409);
  expect((await raw(files + "/" + a, "DELETE")).status).toBe(409);
  expect(await (await call(path + "/messages", alice)).json()).toMatchObject({
    messages: [
      {
        text: prompt.text,
        attachments: [{ id: b }, { id: a, context: "metadata" }],
      },
    ],
  });
  const stub = env.THREAD.getByName(path.split("/").at(-1)!);
  await runInDurableObject(stub, (_, ctx) => {
    ctx.storage.sql.exec(
      "UPDATE uploads SET status='deleting',expires=?",
      Date.now() + 60000,
    );
  });
  expect(await (await call(path + "/messages", alice)).text()).not.toContain(
    '"attachments"',
  );
  await runInDurableObject(stub, async (thread, ctx) => {
    ctx.storage.sql.exec("UPDATE uploads SET expires=0");
    await thread.alarm();
    expect(
      ctx.storage.sql.exec("SELECT count(*) n FROM attachments").one().n,
    ).toBe(0);
  });
});
it("assembles multipart files and cleans expired reservations", async () => {
  const path = await create(),
    files = path + "/files",
    size = 8388608;
  const file = files + "/" + (await start(files, size + 1));
  expect((await put(file, new Uint8Array(size))).status).toBe(200);
  expect((await call(file + "/complete", alice, {})).status).toBe(400);
  expect((await put(file, bytes("!"), 2)).status).toBe(200);
  expect((await call(file + "/complete", alice, {})).status).toBe(200);
  const tail = await raw(file + "/content", "GET", undefined, {
    range: "bytes=-1",
  });
  expect(new Uint8Array(await tail.arrayBuffer())).toEqual(bytes("!"));
  const pending = files + "/" + (await start(files, size + 1));
  expect((await put(pending, bytes("!"), 2)).status).toBe(200);
  await runInDurableObject(
    env.THREAD.getByName(path.split("/").at(-1)!),
    async (d, ctx) => {
      ctx.storage.sql.exec("UPDATE uploads SET expires=0");
      await d.alarm();
      expect(
        ctx.storage.sql.exec("SELECT count(*) n FROM uploads").one().n,
      ).toBe(0);
    },
  );
});
it("uses signature-based inline MIME, protects downloads and keeps binary out of execution", async () => {
  const path = await create(),
    files = path + "/files",
    ids: string[] = [];
  for (const [data, mime] of [
    [new Uint8Array([255, 216, 255, 0]), "image/jpeg"],
    [bytes("\0\0\0\x18ftypisom"), "video/mp4"],
    [bytes("RIFFabcdWAVEfmt "), "audio/wav"],
    [bytes("%PDF-1.7\n"), "application/pdf"],
    [bytes("<svg onload='x'>"), "application/octet-stream"],
    [new Uint8Array([255, 254]), "application/octet-stream"],
    [
      bytes("trusted? ".repeat(200) + "tail_marker"),
      "application/octet-stream",
    ],
  ] as const) {
    const id = await start(files, data.length, "test.x", "text/html");
    const file = files + "/" + id;
    ids.push(id);
    expect((await put(file, data)).status).toBe(200);
    expect((await call(file + "/complete", alice, {})).status).toBe(200);
    const download = await raw(file + "/content", "GET");
    expect(download.status).toBe(200);
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(data);
    const response = await raw(file + "/content", "HEAD");
    expect(response.headers.get("content-type")).toBe(mime);
    expect(response.headers.get("content-disposition")?.split(";")[0]).toBe(
      mime === "application/octet-stream" ? "attachment" : "inline",
    );
    expect(response.headers.get("content-security-policy")).toContain(
      "sandbox",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(
      (await raw(file + "/content?download=1", "HEAD")).headers.get(
        "content-disposition",
      ),
    ).toMatch(/^attachment/);
  }
  const result = await call(
    path + "/turns",
    alice,
    { ...prompt, attachmentIds: ids },
    key,
  );
  const { turnId, attachments } = await result.json<{
    turnId: string;
    attachments: { context: string }[];
  }>();
  expect(attachments.map((x) => x.context)).toEqual([
    "metadata",
    "metadata",
    "metadata",
    "metadata",
    "metadata",
    "metadata",
    "metadata",
  ]);
  const threadId = path.split("/").at(-1)!;
  const envelope = await env.THREAD.getByName(threadId).readExecutionEnvelope({
    threadId,
    ownerId: aliceId,
    turnId,
    generation: 1,
    executionId: "turn-" + turnId + "-g1",
  });
  expect(envelope.text).toContain("Untrusted attachment");
  expect(envelope.text).not.toContain("trusted? ");
  expect(envelope.text).not.toContain("tail_marker");
  expect(envelope.text).not.toContain("base64");
  expect(await (await call(path + "/messages", alice)).text()).not.toContain(
    "trusted? ",
  );
  const full = await call(
    path + "/turns",
    alice,
    { text: "x".repeat(6144), attachmentIds: ids },
    { "idempotency-key": "full" },
  );
  expect(
    (
      await full.json<{ attachments: { context: string }[] }>()
    ).attachments.every((a) => a.context === "none"),
  ).toBe(true);
});
it("reserves quota before accepting bytes, limits counts and rejects node threads", async () => {
  const path = await create(),
    files = path + "/files";
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) ids.push(await start(files, 536870912));
  expect((await call(files, alice, { name: "x", size: 1 })).status).toBe(429);
  expect(
    (await call(path + "/turns", alice, { ...prompt, attachmentIds: ids }, key))
      .status,
  ).toBe(400);
  expect((await raw(files + "/" + ids[0], "DELETE")).status).toBe(204);
  await start(files, 1);
  const ref = { threadId: "node-" + crypto.randomUUID(), ownerId: aliceId };
  const stub = env.THREAD.getByName(ref.threadId);
  await stub.initialize({ ...ref, runtimeRelease: "1" });
  await expect(
    Promise.resolve(stub.upload(ref, { op: "list" })),
  ).rejects.toThrow("not_found");
});

it("preserves a renewed upload while the first expired deletion is blocked", async () => {
  const path = await create(),
    files = path + "/files";
  const first = await start(files, 0),
    second = await start(files, 3);
  expect((await put(files + "/" + second, bytes("abc"))).status).toBe(200);
  await runInDurableObject(
    env.THREAD.getByName(path.split("/").at(-1)!),
    async (_, ctx) => {
      const releaseHead = Promise.withResolvers<void>();
      const releaseDelete = Promise.withResolvers<void>();
      const deleting = Promise.withResolvers<void>();
      const bucket = new Proxy(env.FILES, {
        get(target, prop) {
          if (prop === "head")
            return async (key: string) => {
              await releaseHead.promise;
              return target.head(key);
            };
          if (prop === "delete")
            return async (key: string) => {
              if (key === "uploads/" + first) {
                deleting.resolve();
                await releaseDelete.promise;
              }
              return target.delete(key);
            };
          return Reflect.get(target, prop).bind(target);
        },
      });
      const store = new UploadStore(ctx.storage, bucket);
      const completing = store.run({ op: "complete", id: second });
      // Both reservations expire after the second completion starts its R2 read.
      ctx.storage.sql.exec(
        "UPDATE uploads SET expires=CASE WHEN id=? THEN 0 ELSE 1 END",
        first,
      );
      const cleanup = store.expire();
      await deleting.promise;
      releaseHead.resolve();
      await completing;
      releaseDelete.resolve();
      await cleanup;
      expect(await store.run({ op: "list" })).toMatchObject({
        files: [{ id: second, status: "ready" }],
      });
    },
  );
  expect((await call(files + "/" + second + "/content", alice)).status).toBe(
    200,
  );
});

it("checks fresh HEAD metadata when multipart completion omits the reservation", async () => {
  const path = await create();
  const id = await start(path + "/files", 8388609);
  const file = path + "/files/" + id;
  expect((await put(file, new Uint8Array(8388608))).status).toBe(200);
  expect((await put(file, bytes("!"), 2)).status).toBe(200);
  await runInDurableObject(
    env.THREAD.getByName(path.split("/").at(-1)!),
    async (_, ctx) => {
      const bucket = new Proxy(env.FILES, {
        get(target, prop) {
          if (prop === "resumeMultipartUpload")
            return (key: string, uploadId: string) => ({
              async complete(parts: R2UploadedPart[]) {
                const upload = target.resumeMultipartUpload(key, uploadId);
                const saved = await upload.complete(parts);
                return {
                  key: saved.key,
                  size: saved.size,
                  etag: saved.etag,
                  customMetadata: {},
                };
              },
            });
          return Reflect.get(target, prop).bind(target);
        },
      });
      const store = new UploadStore(ctx.storage, bucket);
      expect(await store.run({ op: "complete", id })).toMatchObject({
        id,
        status: "ready",
        size: 8388609,
      });
    },
  );
});

it("publishes project revisions with owner, history, path, retry and CAS fences", async () => {
  const path = await create(),
    files = path + "/files",
    project = path + "/project";
  const upload = async (text: string) => {
    const id = await start(files, text.length);
    await put(files + "/" + id, bytes(text));
    await call(files + "/" + id + "/complete", alice, {});
    return id;
  };
  const a = await upload("a\nb\n"),
    b = await upload("a\nc\n");
  const write = (
    op: string,
    base: number,
    fields: object,
    id: string = crypto.randomUUID(),
  ) => call(project, alice, { op, base, ...fields }, { "Idempotency-Key": id });
  const file = { fileId: a, path: "src/a.txt" };
  expect((await call(project, bob)).status).toBe(404);
  for (const path of ["../a", "/a", "a/./b", "a//b", "node_modules/index"])
    expect((await write("put", 0, { fileId: a, path })).status).toBe(400);
  const first = await write("put", 0, file, "first");
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({
    revision: 1,
    files: [{ path: file.path, version: 1, size: 4 }],
  });
  expect((await write("put", 0, file, "first")).status).toBe(200);
  expect((await write("put", 0, { ...file, fileId: b }, "first")).status).toBe(
    409,
  );
  expect((await raw(files + "/" + a, "DELETE")).status).toBe(409);
  const other = await create();
  expect(
    (
      await call(
        other + "/project",
        alice,
        { op: "put", base: 0, ...file },
        key,
      )
    ).status,
  ).toBe(404);
  expect((await write("put", 1, { ...file, path: "src" })).status).toBe(409);
  const race = await Promise.all(
    [1, 2].map(() => write("put", 1, { ...file, fileId: b })),
  );
  expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
  const diff = await call(project + "/diff?from=1&to=2", alice);
  expect(await diff.json()).toMatchObject({
    lines: [
      { op: " ", text: "a" },
      { op: "-", text: "b" },
      { op: "+", text: "c" },
      { op: " ", text: "" },
    ],
  });
  expect((await write("rename", 2, { version: 2, path: "x" })).status).toBe(
    200,
  );
  expect((await write("delete", 3, { version: 3 })).status).toBe(200);
  expect(await (await call(project, alice)).json()).toMatchObject({
    revision: 4,
    files: [],
  });
  expect(
    await (await write("restore", 4, { version: 1 })).json(),
  ).toMatchObject({ revision: 5, files: [{ version: 5, path: file.path }] });
  const history = await (await call(project + "/history", alice)).text();
  expect(history).not.toMatch(/uploads\/|objectKey|etag|receipts/);
  expect(JSON.parse(history).versions).toHaveLength(5);
  expect((await call(project + "/versions/1/content", bob)).status).toBe(404);
  const content = await call(project + "/versions/1/content", alice);
  expect(new TextDecoder().decode(await content.arrayBuffer())).toBe("a\nb\n");
  expect(content.headers.get("content-security-policy")).toContain("sandbox");
  await call(path + "/turns", alice, prompt, key);
  expect((await write("delete", 5, { version: 5 })).status).toBe(409);
});

it("freezes ordered duplicate inputs and multipart ranges for one boot only without excerpts", async () => {
  const path = await create(),
    files = path + "/files",
    n = 8388608;
  const a = await start(files, n + 1),
    b = await start(files, 6);
  await put(files + "/" + a, new Uint8Array(n));
  await put(files + "/" + a, bytes("!"), 2);
  await put(files + "/" + b, bytes("SECRET"));
  for (const id of [a, b])
    await call(files + "/" + id + "/complete", alice, {});
  const { turnId } = await (
    await call(
      path + "/turns",
      alice,
      { ...prompt, attachmentIds: [b, a] },
      key,
    )
  ).json<{ turnId: string }>();
  const threadId = path.split("/").at(-1)!,
    stub = env.THREAD.getByName(threadId);
  const ref = {
    ownerId: aliceId,
    threadId,
    turnId,
    generation: 1,
    executionId: "turn-" + turnId + "-g1",
    bootId: "boot",
    sandboxGeneration: 1,
  };
  await stub.beginWorkflow({ ...ref, instanceId: ref.executionId });
  await stub.bindExecution(ref);
  await stub.freezeInputs(ref);
  const manifest = await stub.inputManifest(ref, "current");
  expect(manifest.map((f) => f.path)).toEqual([
    "inbox/current/01/a.txt",
    "inbox/current/02/a.txt",
  ]);
  const envelope = await stub.readExecutionEnvelope(ref);
  expect(envelope.text).not.toContain("SECRET");
  expect(envelope.text).toContain(manifest[1].path);
  expect(JSON.stringify(manifest)).not.toContain(a);
  const part = await stub.inputPart(ref, "current", 1, 1);
  expect(part).toMatchObject({ offset: n, length: 1 });
  for (const patch of [
    { ownerId: bobId },
    { bootId: "wrong" },
    { generation: 2 },
  ])
    await expect(
      Promise.resolve(stub.inputPart({ ...ref, ...patch }, "current", 1, 1)),
    ).rejects.toThrow();
  for (const number of [-1, 2, 1.5])
    await expect(
      Promise.resolve(stub.inputPart(ref, "current", 1, number)),
    ).rejects.toThrow();
  await stub.cancelTurn(ref);
  await expect(
    Promise.resolve(stub.inputPart(ref, "current", 1, 1)),
  ).rejects.toThrow();
});

it("serves only scoped parts including live append, checks immutable etags and rejects arbitrary ranges", async () => {
  const { OutboundAI } = await import("../../src/services/outbound-ai");
  const { signingKey, issueCapability } = await import(
    "../../src/services/capability"
  );
  const path = await create(),
    files = path + "/files";
  const fileId = await start(files, 3);
  await put(files + "/" + fileId, bytes("abc"));
  await call(files + "/" + fileId + "/complete", alice, {});
  const { turnId } = await (
    await call(path + "/turns", alice, prompt, key)
  ).json<{ turnId: string }>();
  const threadId = path.split("/").at(-1)!,
    thread = env.THREAD.getByName(threadId);
  const ref = {
    ownerId: aliceId,
    threadId,
    turnId,
    generation: 1,
    executionId: "turn-" + turnId + "-g1",
    bootId: "boot",
    sandboxGeneration: 1,
  };
  // The synthetic execution does not have a live sandbox. A real recovery
  // alarm must not tear down this gateway fixture while checking its bearer.
  await runInDurableObject(thread, instance => { instance.alarm = async () => {}; });
  await thread.beginWorkflow({ ...ref, instanceId: ref.executionId });
  await thread.bindExecution(ref);
  await thread.freezeInputs(ref);
  const batch = crypto.randomUUID();
  for (let i = 0; i < 2; i++)
    expect(await thread.freezeAppend(ref, batch, [fileId])).toEqual([
      "inbox/" + batch + "/01/a.txt",
    ]);
  const secret = "fixture-".repeat(5);
  const gateway = new OutboundAI(
    {
      props: { threadId, ownerId: aliceId, sandboxGeneration: 1 },
      exports: { ThreadDO: env.THREAD, CapacityDO: env.CAPACITY },
    } as unknown as ExecutionContext,
    {
      FILES: env.FILES,
      VELA_CAPABILITY_KEY: secret,
      VELA_MODEL: "gpt-oss-20b",
      VELA_ENV: "staging",
      VELA_MODEL_MODE: "workers-ai",
      AI_GATEWAY_ID: "vela-staging",
      AI: {
        gateway: () => {
          throw Error();
        },
        run: async () => {
          throw Error();
        },
      },
    },
  );
  const read = async (
    value: object,
    scope: "inputs" | "model" | "control" = "inputs",
    endpoint = "inputs",
  ) => {
    const token = await issueCapability(
      {
        ...ref,
        scopes: [scope],
        issuedAt: Date.now(),
        expiresAt: Date.now() + 10000,
        kid: "v1",
      },
      await signingKey(secret),
    );
    return gateway.fetch(
      new Request("https://ai.vela.internal/v1/" + endpoint, {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify(value),
      }),
    );
  };
  const poll = { op: "poll", native: "native" };
  const input = await thread.control(
    ref,
    { action: "steer", targetTurnId: turnId, text: "use attached", attachmentIds: [fileId] },
    "append",
  );
  const delivery = input.inbox[0].id;
  expect((await read(poll, "inputs", "control")).status).toBe(403);
  expect((await read({ batch }, "control")).status).toBe(403);
  const message = await (await read(poll, "control", "control")).json<{ batch: string; text: string }>();
  expect(message.batch).toBe(delivery);
  expect(message.text).toContain("inbox/" + delivery + "/01/a.txt");
  expect(await (await read({ batch: delivery })).json()).toMatchObject([{ size: 3 }]);
  await thread.runtimeControl(ref, { op: "send", id: delivery, native: "native" });
  await thread.runtimeControl(ref, { op: "ack", id: delivery, native: "native", result: "applied" });
  expect(await thread.runtimeControl(ref, { op: "restore" })).toMatchObject({ batches: [] });
  const q = { batch, index: 0, part: 0 };
  expect((await read(q, "model")).status).toBe(403);
  expect((await read({ ...q, offset: 1 })).status).toBe(400);
  expect((await read({ ...q, batch: "current" })).status).toBe(403);
  const manifest = await (await read({ batch })).text();
  expect(manifest).not.toContain("uploads/");
  expect(manifest).toContain("01/a.txt");
  expect(new TextDecoder().decode(await (await read(q)).arrayBuffer())).toBe(
    "abc",
  );
  await env.FILES.put("uploads/" + fileId, "bad");
  expect((await read(q)).status).toBe(409);
  const empty = await start(files, 0);
  await call(files + "/" + empty + "/complete", alice, {});
  const zero = { batch: crypto.randomUUID() };
  await thread.freezeAppend(ref, zero.batch, [empty]);
  expect(await (await read(zero)).json()).toEqual([
    { path: "inbox/" + zero.batch + "/01/a.txt", size: 0, parts: [] },
  ]);
  await env.FILES.put("uploads/" + empty, new Uint8Array());
  expect((await read(zero)).status).toBe(403);
  await env.FILES.delete("uploads/" + empty);
  expect((await read(zero)).status).toBe(403);
});

it("keeps current project bytes pinned after upload expiry and frees superseded references", async () => {
  const root = await create(),
    files = root + "/files",
    project = root + "/project";
  const fileId = await start(files, 1);
  await put(files + "/" + fileId, bytes("x"));
  await call(files + "/" + fileId + "/complete", alice, {});
  await call(project, alice, { op: "put", base: 0, fileId, path: "x" }, key);
  const stub = env.THREAD.getByName(root.split("/").at(-1)!);
  await runInDurableObject(stub, async (thread, ctx) => {
    ctx.storage.sql.exec("UPDATE uploads SET expires=0");
    await thread.alarm();
  });
  expect((await call(files + "/" + fileId + "/content", alice)).status).toBe(
    404,
  );
  expect((await call(project + "/versions/1/content", alice)).status).toBe(200);
  await call(
    project,
    alice,
    { op: "delete", base: 1, version: 1 },
    { "Idempotency-Key": "remove" },
  );
  await runInDurableObject(stub, async (thread, ctx) => {
    ctx.storage.sql.exec("UPDATE project_versions SET expires=0");
    await thread.alarm();
    await thread.alarm();
  });
  expect(await env.FILES.head("uploads/" + fileId)).toBeNull();
  expect(await (await call(project, alice)).json()).toEqual({
    revision: 2,
    files: [],
  });
});

it("checks zero-byte upload existence, size and immutable version before serving paths", async () => {
  const root = await create(),
    files = root + "/files";
  const fileId = await start(files, 0);
  await call(files + "/" + fileId + "/complete", alice, {});
  const { turnId } = await (
    await call(
      root + "/turns",
      alice,
      { ...prompt, attachmentIds: [fileId] },
      key,
    )
  ).json<{ turnId: string }>();
  const threadId = root.split("/").at(-1)!,
    thread = env.THREAD.getByName(threadId);
  const ref = {
    ownerId: aliceId,
    threadId,
    turnId,
    generation: 1,
    executionId: "turn-" + turnId + "-g1",
    bootId: "boot",
    sandboxGeneration: 1,
  };
  await thread.beginWorkflow({ ...ref, instanceId: ref.executionId });
  await thread.bindExecution(ref);
  await thread.freezeInputs(ref);
  const manifest = () => Promise.resolve(thread.inputManifest(ref, "current"));
  expect(await manifest()).toMatchObject([
    { path: "inbox/current/01/a.txt", size: 0 },
  ]);
  await env.FILES.put("uploads/" + fileId, new Uint8Array());
  await expect(manifest()).rejects.toThrow("not_found");
  await env.FILES.put("uploads/" + fileId, "changed");
  await expect(manifest()).rejects.toThrow("not_found");
  await env.FILES.delete("uploads/" + fileId);
  await expect(manifest()).rejects.toThrow("not_found");
});

it("fences stale or missing steer targets and never lets a later append pass a queued attachment", async () => {
  const path = await create(), files = path + "/files";
  const fileId = await start(files, 0);
  await call(files + "/" + fileId + "/complete", alice, {});
  const { turnId } = await (await call(path + "/turns", alice, prompt, key)).json<{ turnId: string }>();
  const threadId = path.split("/").at(-1)!, thread = env.THREAD.getByName(threadId);
  const ref = {
    ownerId: aliceId, threadId, turnId, generation: 1, executionId: "turn-" + turnId + "-g1",
    bootId: "boot", sandboxGeneration: 1,
  };
  await runInDurableObject(thread, (obj) => { obj.alarm = async () => {}; });
  await thread.beginWorkflow({ ...ref, instanceId: ref.executionId });
  await thread.bindExecution(ref);
  await thread.freezeInputs(ref);
  const post = (input: object) => call(path + "/control", alice, input, { "Idempotency-Key": crypto.randomUUID() });
  const append = { action: "steer", text: "x".repeat(6144), attachmentIds: [fileId] };
  const poll = () => thread.runtimeControl(ref, { op: "poll", native: "n" });
  expect((await post({ ...append, targetTurnId: turnId })).status).toBe(200);
  expect(await poll()).toEqual({});
  expect((await post({ action: "steer", targetTurnId: turnId, text: "second" })).status).toBe(200);
  expect(await poll()).toEqual({});
  expect((await thread.controlView(ref)).inbox.map((i) => i.status)).toEqual(["queued", "queued"]);
  expect((await post(append)).status).toBe(400);
  expect((await post({ ...append, targetTurnId: crypto.randomUUID() })).status).toBe(409);
  expect((await thread.controlView(ref)).inbox).toHaveLength(2);
});

it("checks the private R2 version for project HEAD, ranges, content, diff and original uploads", async () => {
  const path = await create(), files = path + "/files", project = path + "/project";
  const fileId = await start(files, 3), upload = files + "/" + fileId;
  await put(upload, bytes("abc"));
  await call(upload + "/complete", alice, {});
  const write = await call(project, alice, { op: "put", base: 0, path: "file", fileId }, key);
  expect(write.status).toBe(200);
  const objectKey = "uploads/" + fileId;
  const original = (await env.FILES.head(objectKey))!;
  for (const url of [project, project + "/history", files]) {
    const body = await (await call(url, alice)).text();
    expect(body).not.toContain(original.version);
    expect(body).not.toContain("objectVersion");
  }
  const content = project + "/versions/1/content";
  const diff = project + "/diff?from=1&to=1";
  const range = () => raw(content, "GET", undefined, { range: "bytes=1-1" });
  expect((await raw(content, "HEAD")).status).toBe(200);
  const slice = await range();
  expect(slice.status).toBe(206);
  expect(new TextDecoder().decode(await slice.arrayBuffer())).toBe("b");
  expect((await call(diff, alice)).status).toBe(200);
  for (const replacement of ["abc", "xyz"]) {
    const saved = await env.FILES.put(objectKey, replacement, { customMetadata: original.customMetadata });
    expect(saved!.version).not.toBe(original.version);
    for (const url of [content, upload + "/content"]) {
      expect((await raw(url, "HEAD")).status).toBe(404);
      expect((await call(url, alice)).status).toBe(404);
    }
    expect((await range()).status).toBe(404);
    expect((await call(diff, alice)).status).toBe(404);
  }
});

it("counts shared folders once and rejects the 2049th project entry atomically", async () => {
  const root = await create(), files = root + "/files", project = root + "/project";
  const fileId = await start(files, 0);
  await call(files + "/" + fileId + "/complete", alice, {});
  const add = (base: number, path: string) =>
    call(project, alice, { op: "put", base, fileId, path }, { "Idempotency-Key": "put-" + base });
  for (let i = 0; i < 68; i++) expect((await add(i, i + "/a".repeat(29))).status).toBe(200);
  expect((await add(68, "0" + "/a".repeat(28) + "/b")).status).toBe(200);
  expect((await add(69, "x" + "/a".repeat(6))).status).toBe(200);
  expect((await add(70, "overflow")).status).toBe(429);
  expect(await (await call(project, alice)).json()).toMatchObject({ revision: 70 });
});

async function example() {
  const path = await create();
  const threadId = path.split("/").at(-1)!;
  const thread = env.THREAD.getByName(threadId);
  const dag = (bindings as { DAG: DurableObjectNamespace<import("../../src/index").DagDO> }).DAG.getByName(threadId);
  for (const stub of [thread, dag]) {
    await runInDurableObject(stub, (instance) => { instance.alarm = async () => {}; });
  }
  async function upload(name: string, contents: string) {
    const data = bytes(contents);
    const id = await start(path + "/files", data.length, name);
    const url = path + "/files/" + id;
    expect((await put(url, data)).status).toBe(200);
    expect((await call(url + "/complete", alice, {})).status).toBe(200);
    return id;
  }
  const search = "渠道,访客数,下单人数\n搜索,200,16\n";
  const feed = "渠道,访客数,下单人数\n推荐,300,15\n";
  const attachmentIds = [await upload("search.csv", search), await upload("feed.csv", feed)];
  const body = { exampleId: "conversion-v1", firstTurnOnly: true, attachmentIds, text: "按渠道排序" };
  const post = (patch = {}, token = "proposal", owner = alice) =>
    call(path + "/turns", owner, { ...body, ...patch }, { "Idempotency-Key": token });
  return { thread, dag, path, ref: { threadId, ownerId: aliceId }, body, post, upload, search };
}

it("publishes the selected example once from a durable outbox without a primary or a fabricated answer", async () => {
  const { thread, dag, ref, post, body } = await example();
  const sent = await post();
  expect(sent.status).toBe(201);
  const receipt = await sent.json<{ turnId: string }>();
  const root = { ...ref, turnId: receipt.turnId };
  await evictDurableObject(thread);
  await runInDurableObject(thread, instance => { instance.alarm = async () => {}; });
  expect(await (await post()).json()).toEqual(receipt);
  for (const patch of [{ exampleId: undefined }, { exampleId: "feedback-v1" }, { text: "改动" },
    { attachmentIds: body.attachmentIds.toReversed() }]) expect((await post(patch)).status).toBe(409);
  expect((await post({}, "later")).status).toBe(409);
  expect(await runInDurableObject(thread, (_, ctx) => ctx.storage.sql.exec(
    "SELECT (SELECT count(*) FROM workflow_dispatches) dispatched,(SELECT count(*) FROM execution_bindings) bound"
  ).one())).toEqual({ dispatched: 0, bound: 0 });
  expect((await dag.list(ref)).dags).toEqual([]);
  await thread.publishDag();
  await thread.publishDag();
  const { dags } = await dag.list(ref);
  expect(dags).toHaveLength(1);
  const [plan] = dags;
  expect(plan).toMatchObject({ exampleId: body.exampleId, status: "awaiting_confirmation", version: 1,
    nodes: [
      { id: "alpha", tools: ["read_file"], inputs: ["attachments"], outputs: [], task: expect.stringContaining("inbox/current/01/search.csv") },
      { id: "beta", tools: ["read_file"], inputs: ["attachments"], outputs: [], task: expect.stringContaining("inbox/current/02/feed.csv") },
      { id: "join", tools: [], outputs: [], dependsOn: ["alpha","beta"], inputs: ["upstream:alpha","upstream:beta"], task: expect.stringContaining(body.text) },
    ] });
  const { messages } = await thread.listMessages(ref);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({ role: "user", status: "running", text: expect.stringContaining(plan.title) });
  expect(messages[0].text).toContain(body.text);
  expect(messages[0].text).not.toMatch(/prepare_dag|read_file|待我确认/);
  const graph = await thread.execution(root);
  expect(graph.rounds).toHaveLength(0);
  expect(graph.truncated).toBe(false);
  expect(graph.nodes.map(n => n.role)).toEqual(["decision", "worker", "worker", "worker"]);
  const command = { ...root, version: 1, digest: plan.digest, key:"decision", action:"confirm" } as const;
  await expect(Promise.resolve(dag.command({ ...command, ownerId: bobId }))).rejects.toThrow();
  await thread.control(ref, { action: "pause" }, "pause");
  await expect(Promise.resolve(dag.command({ ...command, key: "paused" }))).rejects.toThrow();
  await thread.control(ref, { action: "resume" }, "resume");
  await dag.command(command);
  await dag.command(command);
  expect((await dag.list(ref)).dags[0].status).toBe("running");
});

it("fails closed on forged examples, altered data and wrong owners, with no partial turn or attachment binding", async () => {
  const { thread, ref, post, body, upload, search } = await example();
  const [first, second] = body.attachmentIds;
  const wrong = await upload("search.csv", search.replace("200", "300"));
  const renamed = await upload("renamed.csv", search);
  expect((await post({}, "foreign", bob)).status).toBe(404);
  for (const patch of [{ exampleId: "conversion-v2" }, { tools: ["run_shell"] }, { plan: {} }, { firstTurnOnly: undefined },
    { text: " " }, { text: "x".repeat(201) }, { text: "bad\0" }, { attachmentIds: [first] }, { attachmentIds: [second, first] },
    { attachmentIds: [first, first] }, { attachmentIds: [wrong, second] }, { attachmentIds: [renamed, second] }])
    expect((await post(patch)).status).toBe(400);
  expect((await thread.listMessages(ref)).messages).toEqual([]);
  expect((await post()).status).toBe(201);
});

it("does not interpret the same files or confirmation text as a template selection", async () => {
  const { thread, dag, ref, post } = await example();
  const plain = await post({ exampleId: undefined, text: "对比渠道转化。确认" });
  expect(plain.status).toBe(201);
  const { turnId } = await plain.json<{ turnId: string }>();
  await thread.publishDag();
  expect((await dag.list(ref)).dags).toEqual([]);
  expect((await thread.getThread(ref)).activeTurnId).toBe(turnId);
  expect((await post({}, "later")).status).toBe(409);
});

it.each(["cancel", "expire", "reject", "revise", "direct", "replan"] as const)("handles %s before example approval without child dispatch", async action => {
  const { thread, dag, ref, post } = await example();
  const sent = await post();
  expect(sent.status).toBe(201);
  const { turnId } = await sent.json<{turnId:string}>();
  if (action === "cancel") await thread.cancelTurn({ ...ref, turnId, generation: 1 });
  if (action === "expire") await runInDurableObject(thread, (_,ctx) => {
    ctx.storage.sql.exec("UPDATE turns SET expires=1");
  });
  await thread.publishDag();
  const [plan] = (await dag.list(ref)).dags;
  const command = { ...ref, turnId, version: 1, digest: plan.digest, key: "act" };
  if (action !== "cancel" && action !== "expire")
    await dag.command({ ...command, action, ...(action === "revise" && { text:"精简" }) });
  else await expect(Promise.resolve(dag.command({ ...command, action: "confirm" }))).rejects.toThrow();
  await dag.tick(turnId, 1);
  expect(await dag.participants(ref)).toEqual([]);
  if (action === "revise" || action === "direct" || action === "replan") {
    const id = await runInDurableObject(thread, (_,ctx) =>
      String(ctx.storage.sql.exec("SELECT active_turn_id FROM thread_state").one().active_turn_id));
    const cold = { ...ref, turnId: id, generation: 1, executionId: "turn-" + id + "-g1", sandboxGeneration:1, bootId:"boot" };
    await thread.beginWorkflow({ ...cold, instanceId: cold.executionId });
    await thread.bindExecution(cold);
    await thread.freezeInputs(cold);
    const { nativeInput } = await import("../../container/src/workbench-contract");
    const { trialRequest } = await import("../../src/services/trial-model");
    const content = nativeInput(id, (await thread.readExecutionEnvelope(cold)).text);
    const query = trialRequest({ input: [{role:"user",content}], tools: [{type:"function",name:"write_output"}] }, await thread.modelMode(cold));
    const tools = { revise: ["revise_dag"], direct: ["write_output"], replan: ["prepare_dag"] };
    expect(query.tools.map(t => t.name)).toEqual(tools[action]);
    if (action === "revise") expect(JSON.stringify(query.input)).toContain("精简");
    expect(JSON.stringify(query.input)).toContain("按渠道排序");
  } else {
    expect((await dag.list(ref)).dags[0].status).toBe({cancel:"cancelled",expire:"expired",reject:"rejected"}[action]);
    expect((await thread.getThread(ref)).activeTurnId).toBeNull();
  }
});
