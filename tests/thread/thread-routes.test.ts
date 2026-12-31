/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { evictDurableObject, applyD1Migrations, type D1Migration, listDurableObjectIds, runInDurableObject } from "cloudflare:test";
import { env as bindings } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import worker, { type ThreadDO,type CapacityDO } from "../../src/index";
import { createSession, type Env } from "../../src/auth/session";
import { PublicErrorSchema } from "../../src/contracts/errors";

const env = bindings as Env & { TEST_MIGRATIONS: D1Migration[]; CAPACITY: DurableObjectNamespace<CapacityDO>; THREAD: DurableObjectNamespace<ThreadDO> };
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
    .bind(userId, name, name).run();
  return (await createSession(userId, env)).split(";")[0];
}

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.exec("DELETE FROM users");
  alice = await login(aliceId, "alice");
  bob = await login(bobId, "bob");
});

function call(path: string, cookie: string, body?: unknown, extra: Record<string, string> = {}, settings = {}) {
  return worker.fetch(new Request(origin + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { origin, "content-type": "application/json", cookie, ...extra },
    body: JSON.stringify(body),
  }), { ...env, ...settings }, { exports: { ThreadDO: env.THREAD,CapacityDO:env.CAPACITY } });
}

async function error(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const parsed = PublicErrorSchema.parse(await response.json());
  expect(parsed.code).toBe(code);
  return parsed;
}

async function create() {
  const response = await call(threads, alice, {});
  expect(response.status).toBe(201);
  const { threadId } = await response.json<{ threadId: string }>();
  return threads + "/" + threadId;
}

it("requires authentication on every route and blocks foreign writes", async () => {
  const id = crypto.randomUUID();
  for (const response of await Promise.all([
    call(threads, ""), call(threads, "", {}), call(threads + "/" + id, ""),
    call(threads + "/" + id + "/messages", ""), call(threads + "/" + id + "/turns", "", prompt, key),
    call("/api/turns/" + id + "/cancel", "", { generation: 1 }),
  ])) await error(response, 401, "unauthorized");
  await error(await call(threads, alice, {}, { origin: "https://other.test" }), 403, "forbidden");
});

it("lists only owned Threads and resolves both owners before addressing any DO", async () => {
  const path = await create();
  const sent = await call(path + "/turns", alice, prompt, key);
  expect(sent.status).toBe(201);
  const { turnId } = await sent.json<{ turnId: string }>();
  expect(await (await call(threads, alice)).json()).toMatchObject({
    threads: [{ activeTurnId: turnId, threadId: path.split("/").at(-1) }],
  });
  const spoof = { "x-user-id": aliceId, "x-owner-id": aliceId, ...key };
  expect(await (await call(threads + "?userId=" + aliceId, bob, undefined, spoof)).json()).toEqual({ threads: [] });
  const count = (await listDurableObjectIds(env.THREAD)).length;
  const missing = await error(await call(threads + "/" + crypto.randomUUID(), bob), 404, "not_found");
  for (const response of await Promise.all([
    call(path + "?ownerId=" + aliceId, bob, undefined, spoof), call(path + "/messages", bob),
    call(path + "/turns", bob, prompt, spoof),
    call("/api/turns/" + turnId + "/cancel", bob, { generation: 1 }, spoof),
  ])) expect(await error(response, 404, "not_found")).toEqual(missing);
  expect((await listDurableObjectIds(env.THREAD)).length).toBe(count);
  expect(await (await call(path, alice)).json()).toMatchObject({ activeTurnId: turnId });
});

it("retries creates, returns fixed conflicts and cancels only the exact generation", async () => {
  const path = await create();
  const post = () => call(path + "/turns", alice, prompt, key);
  const sent = await post();
  expect(sent.status).toBe(201);
  const turn = await sent.json<{ turnId: string }>();
  expect(await (await post()).json()).toEqual(turn);
  await error(await call(path + "/turns", alice, { ...prompt, text: "different" }, key),
    409, "idempotency_conflict");
  const cancel = "/api/turns/" + turn.turnId + "/cancel";
  await error(await call(cancel, alice, { generation: 2 }), 409, "stale_generation");
  expect(await (await call(cancel, alice, { generation: 1 })).json()).toMatchObject({ status: "cancelled" });
  expect(await (await call(path + "/messages", alice)).json()).toMatchObject({
    messages: [{ text: prompt.text, role: "user", status: "cancelled" }], nextCursor: null,
  });
  expect(await (await call(path + "/messages?cursor=1", alice)).json()).toEqual({ messages: [], nextCursor: null });
  expect(await (await call(path, alice)).json()).toMatchObject({ activeTurnId: null });
  expect(await (await call(threads, alice)).json()).toMatchObject({ threads: [{ activeTurnId: null }] });
});

it("rejects client identities, missing keys, invalid Harness and malformed cursors", async () => {
  await error(await call(threads, alice, { ownerId: bobId }), 400, "invalid_request");
  const path = await create();
  await error(await call(path + "/turns", alice, prompt), 400, "invalid_request");
  for (const patch of [{ harness: "bash" }, { userId: bobId }, { threadId: "spoof" }, { text: " " }]) {
    await error(await call(path + "/turns", alice, { ...prompt, ...patch }, key), 400, "invalid_request");
  }
  await error(await call(path + "/messages?cursor=1.5", alice), 400, "invalid_request");
  expect(await (await call(path + "/messages", alice)).json()).toEqual({ messages: [], nextCursor: null });
});

it("omits stale ownership from the list even when an active Turn is projected", async () => {
  const path = await create();
  const { turnId } = await (await call(path + "/turns", alice, prompt, key)).json<{ turnId: string }>();
  const stale = await env.DB.prepare(
    "UPDATE thread_projection SET owner_id = ? RETURNING thread_id, active_turn_id, created_at, updated_at",
  ).bind(bobId).first();
  expect(stale).toEqual({
    thread_id: path.split("/").at(-1), active_turn_id: turnId,
    created_at: expect.any(Number), updated_at: expect.any(Number),
  });
  const response = await call(threads, bob);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ threads: [] });
  const own = await (await call(threads, bob, {})).json<{ threadId: string }>();
  expect(await (await call(threads, bob)).json()).toMatchObject({ threads: [{ threadId: own.threadId }] });
});

it("does not reveal stale ownership through invalid payloads or cursors", async () => {
  const path = await create();
  const { turnId } = await (await call(path + "/turns", alice, prompt, key)).json<{ turnId: string }>();
  await env.DB.prepare("UPDATE thread_projection SET owner_id = ?").bind(bobId).run();
  const missing = await error(await call(threads + "/" + crypto.randomUUID() + "/turns", bob, {}),
    404, "not_found");
  for (const response of await Promise.all([
    call(path + "/turns", bob, {}), call(path + "/turns", bob, { harness: "bad" }, key),
    call(path + "/messages?cursor=bad", bob), call("/api/turns/" + turnId + "/cancel", bob, {}),
  ])) expect(await error(response, 404, "not_found")).toEqual(missing);
});

it("rechecks stale projection ownership at the object and forwards renewed cookies", async () => {
  const path = await create();
  await env.DB.prepare("UPDATE thread_projection SET owner_id = ?").bind(bobId).run();
  await error(await call(path, bob), 404, "not_found");
  await error(await call(path + "/messages", bob), 404, "not_found");
  await error(await call(path + "/turns", bob, prompt, key), 404, "not_found");
  await env.DB.exec("UPDATE login_sessions SET renewed_at = renewed_at - 86400001");
  expect((await call(threads, alice)).headers.getSetCookie()).toHaveLength(1);
  expect((await call(threads, alice)).headers.getSetCookie()).toHaveLength(0);
});

it("checks exact Turn membership before validating malformed cancellation bodies", async () => {
  const path = await create();
  const { turnId } = await (await call(path + "/turns", alice, prompt, key)).json<{ turnId: string }>();
  const cancel = "/api/turns/" + turnId + "/cancel";
  const other = await create();
  const otherTurn = await (await call(other + "/turns", alice, prompt, key)).json<{ turnId: string }>();
  await error(await call(cancel, alice, {}), 400, "invalid_request");
  const wrongOwner = await error(await call(cancel, bob, {}), 404, "not_found");
  await env.DB.prepare("UPDATE turn_locator SET thread_id = ? WHERE turn_id = ?")
    .bind(other.split("/").at(-1), turnId).run();
  const stale = await error(await call(cancel, alice, {}), 404, "not_found");
  await env.DB.prepare("DELETE FROM turn_locator WHERE turn_id = ?").bind(turnId).run();
  const missing = await error(await call(cancel, alice, {}), 404, "not_found");
  expect(stale).toEqual(missing);
  expect(wrongOwner).toEqual(missing);
  expect(await (await call(path, alice)).json()).toMatchObject({ activeTurnId: turnId });
  expect(await (await call(other, alice)).json()).toMatchObject({ activeTurnId: otherTurn.turnId });
});

it("refuses missing or misdirected Turn locators and repairs missing routing on retry", async () => {
  const path = await create();
  const turn = await (await call(path + "/turns", alice, prompt, key)).json<{ turnId: string }>();
  const cancel = "/api/turns/" + turn.turnId + "/cancel";
  const other = await create();
  await env.DB.prepare("UPDATE turn_locator SET thread_id = ?").bind(other.split("/").at(-1)).run();
  await error(await call(cancel, alice, { generation: 1 }), 404, "not_found");
  await env.DB.exec("DELETE FROM turn_locator");
  await error(await call(cancel, alice, { generation: 1 }), 404, "not_found");
  expect(await (await call(path, alice)).json()).toMatchObject({ activeTurnId: turn.turnId });
  expect(await (await call(path + "/turns", alice, prompt, key)).json()).toEqual(turn);
  expect((await call(cancel, alice, { generation: 1 })).status).toBe(200);
});

async function failProjectionWrites<T>(action: () => Promise<T>) {
  await env.DB.prepare(`CREATE TRIGGER reject_projection BEFORE INSERT ON thread_projection
    BEGIN SELECT RAISE(ABORT, 'projection unavailable'); END`).run();
  try {
    return await action();
  } finally {
    await env.DB.exec("DROP TRIGGER reject_projection");
  }
}

function pending(threadId: string) {
  return runInDurableObject(env.THREAD.getByName(threadId), (_, ctx) =>
    ctx.storage.sql.exec("SELECT event_id, turn_id, active_turn_id FROM projection_outbox ORDER BY event_id")
      .toArray());
}

it("returns the committed Thread UUID when projection fails and denies unprojected routes", async () => {
  const path = await failProjectionWrites(create);
  const threadId = path.split("/").at(-1)!;
  expect(await pending(threadId)).toContainEqual({ event_id: 1, turn_id: null, active_turn_id: null });
  await error(await call(path, alice), 404, "not_found");
});

it("keeps an admitted Turn on projection failure and repairs its locator on a same-key replay", async () => {
  const path = await create();
  const threadId = path.split("/").at(-1)!;
  const submit = () => call(path + "/turns", alice, prompt, key);
  const response = await failProjectionWrites(submit);
  expect(response.status).toBe(201);
  const turn = await response.json<{ turnId: string }>();
  expect(turn).toMatchObject({ status: "active", generation: 1 });
  expect(await pending(threadId)).toContainEqual({
    event_id: 2, turn_id: turn.turnId, active_turn_id: turn.turnId,
  });
  const cancel = "/api/turns/" + turn.turnId + "/cancel";
  await error(await call(cancel, alice, { generation: 1 }), 404, "not_found");
  expect(await (await submit()).json()).toEqual(turn);
  expect(await (await call(path + "/messages", alice)).json()).toMatchObject({
    messages: [{ turnId: turn.turnId, text: prompt.text }],
  });
  const count = await runInDurableObject(env.THREAD.getByName(threadId), (_, ctx) =>
    ctx.storage.sql.exec("SELECT count(*) AS n FROM turns").one().n);
  expect(count).toBe(1);
  expect((await call(cancel, alice, { generation: 1 })).status).toBe(200);
});

it("keeps a committed cancellation visible when the D1 update fails", async () => {
  const path = await create();
  const { turnId } = await (await call(path + "/turns", alice, prompt, key)).json<{ turnId: string }>();
  const response = await failProjectionWrites(() =>
    call("/api/turns/" + turnId + "/cancel", alice, { generation: 1 }));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ turnId, status: "cancelled" });
  expect(await pending(path.split("/").at(-1)!)).toContainEqual({
    event_id: 3, turn_id: turnId, active_turn_id: null,
  });
  expect(await (await call(path, alice)).json()).toMatchObject({ activeTurnId: null });
});

it.each(["valid", "logout", "expired", "unavailable"])("checks %s session before live delivery", async mode => {
  const path = await create();
  const events = path + "/events";
  await error(await call(events, ""), 401, "unauthorized");
  await error(await call(events, bob), 404, "not_found");
  await error(await call(events + "?cursor=-1", alice), 400, "invalid_request");
  await error(
    await call(events, alice, undefined, { upgrade: "websocket", origin: "https://other" }),
    403,
    "forbidden",
  );
  const socket = (await call(events, alice, undefined, { upgrade: "websocket" })).webSocket!;
  expect(socket).toBeTruthy();
  socket.accept();
  const live = new Promise((resolve) =>
    {
      socket.addEventListener("message", (m) => resolve(JSON.parse(String(m.data))));
      socket.addEventListener("close", e => resolve(e.code));
    },
  );
  const { turnId, generation } = await (
    await call(path + "/turns", alice, prompt, key)
  ).json<{ turnId: string; generation: number }>();
  const threadId = path.split("/").at(-1)!;
  const stub = env.THREAD.getByName(threadId);
  const ref = {
    ownerId: aliceId,
    threadId,
    turnId,
    generation,
    executionId: "turn-" + turnId + "-g1",
    sandboxGeneration: 1,
    bootId: "boot",
  };
  await stub.beginWorkflow({ ...ref, instanceId: ref.executionId });
  await stub.bindExecution(ref);
  const event = { type: "public_text_delta" as const, delta: "hello" };
  await evictDurableObject(stub);
  if (mode === "logout") expect((await call("/api/auth/logout", alice, {})).status).toBe(204);
  if (mode === "expired") await env.DB.exec("UPDATE login_sessions SET expires_at=0");
  if (mode === "unavailable") await env.DB.exec("ALTER TABLE login_sessions RENAME TO unavailable");
  try {
    expect(await stub.appendRuntimeEvents({ ...ref, events: [{ sourceSequence: 1, event }] }))
      .toEqual({ acknowledgedThrough: 1 });
    if (mode !== "valid") {
      expect(await live).toBe(mode === "unavailable" ? 1011 : 1008);
      return;
    }
  } finally {
    if (mode === "unavailable") await env.DB.exec("ALTER TABLE unavailable RENAME TO login_sessions");
  }
  const record = { cursor: 1, event, turnId };
  expect(await live).toEqual(record);
  socket.close();
  expect(await (await call(events, alice)).json()).toEqual({ events: [record], nextCursor: null });
});

it("applies operator stop before admission while preserving reads and cancellation", async () => {
  const path = await create();
  const { turnId } = await (await call(path + "/turns", alice, prompt, key)).json<{ turnId: string }>();
  const capacity = env.CAPACITY.getByName("global");
  await capacity.setExecutionEnabled(false);
  try {
    await error(
      await call(path + "/turns", alice, prompt, { "Idempotency-Key": "second" }),
      403,
      "forbidden",
    );
    expect((await call(path + "/messages", alice)).status).toBe(200);
    expect((await call("/api/turns/" + turnId + "/cancel", alice, { generation: 1 })).status).toBe(200);
  } finally {
    await capacity.setExecutionEnabled(true);
  }
});

async function trialPost() {
  const path = await create();
  const settings = { VELA_MODEL_MODE: "workers-ai", VELA_ACCESS_CODE: "a".repeat(48) };
  const unlock = await worker.fetch(new Request(origin + "/internal/unlock", {
    method: "POST", headers: { origin }, body: "code=" + settings.VELA_ACCESS_CODE,
  }), { ...env, ...settings });
  const cookie = alice + "; " + unlock.headers.get("set-cookie")!.split(";")[0];
  return (text: string, id = "first", stop = false) =>
    call(path + "/turns", cookie, { text }, { "Idempotency-Key": id }, { ...settings, GLOBAL_STOP: String(stop) });
}

it.each(["quota", "operator", "global"])("recovers lost 201 under %s stop", async mode => {
  const post = await trialPost();
  const first = await post(prompt.text);
  expect(first.status).toBe(201);
  const capacity = env.CAPACITY.getByName("global");
  if (mode === "operator") await capacity.setExecutionEnabled(false);
  if (mode === "quota") await runInDurableObject(capacity, (_, { storage }) => {
    for (let i = 0; i < 32; i++) storage.sql.exec("INSERT INTO trial_calls VALUES(date('now'),'test')");
  });
  try {
    const retry = (text: string, id?: string) => post(text, id, mode === "global");
    const denied = await retry(prompt.text, "new");
    if (mode === "quota") await error(denied, 429, "trial_budget_exhausted");
    else await error(denied, 403, "forbidden");
    const replay = await retry(prompt.text);
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual(await first.json());
    await error(await retry("changed"), 409, "idempotency_conflict");
  } finally {
    await capacity.setExecutionEnabled(true);
    await runInDurableObject(capacity, (_, { storage }) => { storage.sql.exec("DELETE FROM trial_calls"); });
  }
});

it("rejects over 6144 escaped UTF-8 prompt bytes before trial admission", async () => {
  const post = await trialPost();
  await error(await post("字".repeat(2049)), 400, "invalid_request");
  await error(await post("\n".repeat(3072) + "x"), 400, "invalid_request");
  expect((await post("字".repeat(2048))).status).toBe(201);
  expect((await call(await create() + "/turns", alice, { text: "字".repeat(3000) }, key)).status).toBe(201);
});

it("exposes usage only to the owner of the matching public root without request metadata", async () => {
  const path = await create();
  const { turnId } = await (await call(path + "/turns", alice, prompt, key)).json<{ turnId: string }>();
  const url = path + "/turns/" + turnId + "/usage";
  await error(await call(url, ""), 401, "unauthorized");
  await error(await call(url, bob), 404, "not_found");
  await error(await call((await create()) + "/turns/" + turnId + "/usage", alice), 404, "not_found");
  const response = await call(url, alice);
  expect(response.status).toBe(200);
  const data = await response.json();
  expect(data).toMatchObject({ turnId, requests: 0, limit: 2_000_000, remaining: 2_000_000, nodes: [] });
  expect(JSON.stringify(data)).not.toMatch(/ownerId|threadId|requestId|private/);
  const capacity = env.CAPACITY.getByName("global");
  const child = { ownerId: aliceId, threadId: "node-" + crypto.randomUUID(), turnId: crypto.randomUUID(), generation: 1 };
  const container = await capacity.reserveContainer(child);
  const requestId = crypto.randomUUID();
  await capacity.claimUsage({
    ...child, requestId, model: "gpt-oss-20b", estimatedInput: 300,
    scope: { rootThreadId: path.split("/").at(-1)!, rootTurnId: turnId, node: { version: 2, nodeId: "A" } },
  });
  await capacity.recordUsage({ ...child, requestId, usage: { input: 20, cached: 9, cacheWrite: 3, output: 2 } });
  await capacity.releaseContainer(container);
  const totals = await (await call(url, alice)).json();
  expect(totals).toMatchObject({ requests: 1, consumed: 15, microUsd: 5,
    nodes: [{ nodeId: "A", version: 2, ordinary: 8, cached: 9, cacheWrite: 3, output: 2, consumed: 15 }] });
  for (const privateId of [requestId, child.threadId, child.turnId, aliceId])
    expect(JSON.stringify(totals)).not.toContain(privateId);
});

it("secures the durable control route and resumes a queued message exactly once across eviction", async () => {
  const path = await create();
  const url = path + "/control";
  const action = { action: "queue", text: "later" };
  await error(await call(url, bob, action, key), 404, "not_found");
  await error(await call(url, alice, action, { ...key, origin: "https://other.test" }), 403, "forbidden");
  await error(await call(url, alice, { ...action, ownerId: "fake" }, key), 400, "invalid_request");
  await error(await call(url, alice, action), 400, "invalid_request");
  expect(
    await (await call(url, alice, { action: "pause" }, { "Idempotency-Key": "p" })).json(),
  ).toMatchObject({ phase: "paused" });
  const view = await (
    await call(url, alice, action, key)
  ).json<{ inbox: { id: string; status: string }[] }>();
  expect(view.inbox[0].status).toBe("queued");
  const threadId = path.split("/").at(-1)!;
  await evictDurableObject(env.THREAD.getByName(threadId));
  expect(await (await call(url, alice, action, key)).json()).toEqual(view);
  await error(await call(url, alice, { ...action, text: "changed" }, key), 409, "idempotency_conflict");
  await call(url, alice, { action: "resume" }, { "Idempotency-Key": "r" });
  expect(await (await call(path, alice)).json()).toMatchObject({ activeTurnId: view.inbox[0].id });
  expect(
    (await (await call(path + "/messages", alice)).json<{ messages: unknown[] }>()).messages,
  ).toHaveLength(1);
});

it("exposes only the owner's first title and bounded public logical execution", async () => {
  const path = await create();
  const threadId = path.split("/").at(-1)!;
  const { turnId } = await (await call(path + "/turns", alice, { text: "  开始\n  工作 🎯  " }, key))
    .json<{ turnId: string }>();
  await call(path + "/turns", alice, prompt, { "Idempotency-Key": "later" });
  expect(await (await call(path, alice)).json()).toMatchObject({ title: "开始 工作 🎯" });
  const list = await (await call(threads, alice)).json<{ threads: unknown[] }>();
  expect(list.threads).toContainEqual(expect.objectContaining({ threadId, title: "开始 工作 🎯" }));
  expect(JSON.stringify(await env.DB.prepare("SELECT * FROM thread_projection").all())).not.toContain("开始");
  const route = path + "/turns/" + turnId + "/execution";
  await error(await call(route, ""), 401, "unauthorized");
  await error(await call(route, bob), 404, "not_found");
  await error(await call(route + "?cursor=-1", alice), 400, "invalid_request");
  const hidden = crypto.randomUUID();
  await runInDurableObject(env.THREAD.getByName(threadId), (_, { storage }) => {
    storage.sql.exec("INSERT INTO turns(turn_id,generation,harness,status,created_at,root_id,mode) VALUES(?,1,'codex','queued',?,?,'reject')",
      hidden, Date.now(), turnId);
  });
  await error(await call(path + "/turns/" + hidden + "/execution", alice), 404, "not_found");
  const response = await call(route, alice);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const data = await response.json();
  expect(data).toMatchObject({ threadId, turnId, rounds: [], nextCursor: null,
    nodes: [{ role: "primary", state: "active" }, { role: "primary", mode: "reject", state: "queued" }] });
  for (const secret of [aliceId, hidden, "开始", "private"]) expect(JSON.stringify(data)).not.toContain(secret);
  await env.DB.prepare("UPDATE thread_projection SET owner_id=? WHERE thread_id=?").bind(bobId,threadId).run();
  await error(await call(route, bob), 404, "not_found");
});

it("authenticates a strict account priority, keeps it private and freezes each submitted priority", async () => {
  const settings = "/api/account/priority";
  await error(await call(settings, ""), 401, "unauthorized");
  await error(await call(settings, "", { defaultPriority: 3 }), 401, "unauthorized");
  expect(await (await call(settings, alice)).json()).toEqual({ defaultPriority: 1 });
  await error(await call(settings, alice, { defaultPriority: 2 }, { origin: "https://else.test" }), 403, "forbidden");
  for (const bad of [0, 4, "1", 1.5, null])
    await error(await call(settings, alice, { defaultPriority: bad }), 400, "invalid_request");
  await error(await call(settings, alice, { defaultPriority: 3, ownerId: bobId }), 400, "invalid_request");
  const path = await create();
  await error(await call(path + "/turns", alice, { ...prompt, priority: 3 }, key), 400, "invalid_request");
  const send = (id: string) => call(path + "/turns", alice, prompt, { "Idempotency-Key": id });
  const first = await (await send("first")).json<{turnId: string}>();
  expect(await (await call(settings, alice, { defaultPriority: 3 })).json()).toEqual({ defaultPriority: 3 });
  expect(await (await call(settings, alice)).json()).toEqual({ defaultPriority: 3 });
  expect(await (await call(settings + "?ownerId=" + aliceId, bob)).json()).toEqual({ defaultPriority: 1 });
  const second = await (await send("second")).json<{turnId: string}>();
  expect(await (await send("first")).json()).toEqual(first);
  await call(settings, alice, { defaultPriority: 2 });
  const admission = (turnId: string, cookie = alice) => call(path + "/turns/" + turnId + "/admission", cookie);
  await error(await admission(first.turnId, bob), 404, "not_found");
  expect(await (await admission(first.turnId)).json()).toEqual({ status: "queued", priority: 1, position: null });
  expect(await (await admission(second.turnId)).json()).toEqual({ status: "queued", priority: 3, position: null });
});

it("atomically admits a single first turn, replays it and permits regular follow-ups", async () => {
  const path = await create();
  const post = (id: string) => call(path + "/turns", alice, { ...prompt, firstTurnOnly: true },
    { "Idempotency-Key": id });
  const responses = await Promise.all([post("left"), post("right")]);
  expect(responses.map(r => r.status).sort()).toEqual([201, 409]);
  const winner = responses.findIndex(r => r.status === 201);
  const id = winner === 0 ? "left" : "right";
  const receipt = await responses[winner].json();
  await error(responses[1 - winner], 409, "stale_generation");
  expect(await (await post(id)).json()).toEqual(receipt);
  await error(await call(path + "/turns", alice, prompt, { "Idempotency-Key": id }), 409, "idempotency_conflict");
  expect((await call(path + "/turns", alice, prompt, key)).status).toBe(201);
  await error(await post(key["Idempotency-Key"]), 409, "idempotency_conflict");
  expect(await (await post(id)).json()).toEqual(receipt);
  const history = await (await call(path + "/messages", alice)).json<{ messages: unknown[] }>();
  expect(history.messages).toHaveLength(2);
});

it("refuses first-turn-only requests after ordinary chat history retires", async () => {
  const path = await create();
  const { turnId } = await (await call(path + "/turns", alice, prompt, key)).json<{ turnId: string }>();
  expect((await call("/api/turns/" + turnId + "/cancel", alice, { generation: 1 })).status).toBe(200);
  const send = (owner: string, firstTurnOnly: unknown) =>
    call(path + "/turns", owner, { ...prompt, firstTurnOnly }, { "Idempotency-Key": "next" });
  await error(await send(bob, true), 404, "not_found");
  await error(await send(alice, "true"), 400, "invalid_request");
  await error(await send(alice, true), 409, "stale_generation");
  expect((await send(alice, undefined)).status).toBe(201);
});

it("replays the same closed gateway cause on websocket, reload, messages and execution after eviction", async () => {
  const path = await create();
  const events = path + "/events";
  const socket = (await call(events, alice, undefined, { upgrade: "websocket" })).webSocket!;
  socket.accept();
  const live = new Promise(resolve => socket.addEventListener("message", m => resolve(JSON.parse(String(m.data)))));
  const { turnId } = await (await call(path + "/turns", alice, prompt, key)).json<{ turnId: string }>();
  const threadId = path.split("/").at(-1)!;
  const ref = { ownerId: aliceId, threadId, turnId, generation: 1, executionId: "turn-" + turnId + "-g1",
    sandboxGeneration: 1, bootId: "boot" };
  const stub = env.THREAD.getByName(threadId);
  await stub.beginWorkflow({ ...ref, instanceId: ref.executionId });
  await stub.bindExecution(ref);
  const ticket = await stub.modelTicket(ref);
  await stub.recordModelError(ref, ticket, "plan_invalid_tools");
  const event = { type: "execution_terminal", status: "failed",
    error: { code: "internal_error", message: "Internal error" } } as const;
  await stub.appendRuntimeEvents({ ...ref, events: [{ sourceSequence: 1, event }] });
  const frame = await live;
  socket.close();
  await stub.commitTurnTerminal(ref);
  await evictDurableObject(stub, { webSockets: "close" });
  const failure = { code: "plan_invalid_tools", phase: "authorization", reference: "event.1" };
  expect(frame).toMatchObject({ event, cursor: 1, failure });
  const results = [
    [path, { status: "failed", failure }],
    [events, { events: [frame] }],
    [path + "/messages", { messages: [{ status: "failed", failure }] }],
    [path + "/turns/" + turnId + "/execution", { nodes: [{ error: "plan_invalid_tools", failure }] }],
  ] as const;
  for (const [route, expected] of results) {
    await error(await call(route, bob), 404, "not_found");
    const body = await (await call(route, alice)).json();
    expect(body).toMatchObject(expected);
    expect(JSON.stringify(body)).not.toMatch(/model_marker|model_sequence|ticket/);
  }
});
