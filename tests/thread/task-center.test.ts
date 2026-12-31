/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, type D1Migration, runDurableObjectAlarm, runInDurableObject, evictDurableObject } from "cloudflare:test";
import { env as bindings } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import worker, { type ThreadDO, type CapacityDO, type DagDO } from "../../src/index";
import { createSession, type Env } from "../../src/auth/session";
import { ProjectionRepository } from "../../src/storage/projection-repository";

const env = bindings as Env & {
  TEST_MIGRATIONS: D1Migration[];
  FILES: R2Bucket;
  THREAD: DurableObjectNamespace<ThreadDO>;
  DAG: DurableObjectNamespace<DagDO>;
  CAPACITY: DurableObjectNamespace<CapacityDO>;
};
const origin = "https://vela.test";
let ownerId: string;
let owner: string;
let other: string;
async function login(id: string) {
  await env.DB.prepare("INSERT INTO users VALUES (?, ?, ?, 'v1', 1, '', '')").bind(id, id, id).run();
  return (await createSession(id, env)).split(";")[0];
}
beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.exec("DELETE FROM users");
  ownerId = crypto.randomUUID();
  owner = await login(ownerId);
  other = await login(crypto.randomUUID());
});
function request(path: string, body?: unknown, key = "key", cookie = owner, settings = {}, from = origin) {
  return worker.fetch(new Request(origin + "/api/" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { cookie, origin: from, "content-type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify(body),
  }), { ...env, ...settings }, { exports: { ThreadDO: env.THREAD, CapacityDO: env.CAPACITY, DagDO: env.DAG } });
}
async function ok(path: string, body?: unknown, key?: string) {
  const response = await request(path, body, key);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.ok, path + " returned " + response.status).toBe(true);
  return response.json<any>();
}
async function denied(response: Promise<Response>, status: number) {
  const result = await response;
  expect(result.status).toBe(status);
  expect(result.headers.get("cache-control")).toBe("no-store");
}
const draft = async (title?: string, key = "draft") => (await ok("tasks", { title }, key)).threadId as string;
const chat = async () => "threads/" + (await ok("threads", {})).threadId;
const cancel = (turnId: string) => ok("turns/" + turnId + "/cancel", { generation: 1 });
async function upload(path: string) {
  const { id } = await ok(path + "/files", { name: "draft.txt", size: 0 });
  await ok(path + "/files/" + id + "/complete", {});
  return id as string;
}

it("creates a private, idempotent task workspace, then submits the draft exactly once", async () => {
  await denied(request("tasks", {}, "key", ""), 401);
  await denied(request("tasks", {}, "key", owner, {}, "https://wrong.test"), 403);
  for (const data of [{ title: "字".repeat(81) }, { ownerId }, { priority: 2 }])
    await denied(request("tasks", data), 400);
  const [id, again] = await Promise.all([draft("  文档  "), draft("文档")]);
  expect(again).toBe(id);
  await denied(request("tasks", { title: "different" }, "draft"), 409);
  const path = "threads/" + id, task = "tasks/" + id;
  expect(await ok(task)).toMatchObject({ threadId: id, kind: "task", title: "文档", status: "draft" });
  expect((await ok("tasks")).tasks).toEqual([]);
  await denied(request(path + "/turns", { text: "bypass" }), 409);
  await denied(request(path + "/control", { action: "queue", text: "bypass" }), 409);
  await denied(request("tasks/" + (await chat()).split("/")[1]), 404);
  const file = await upload(path);
  const data = { text: "private", priority: 3, attachmentIds: [file] };
  for (const body of [{...data, priority: 4}, {...data, harness: "other"}])
    await denied(request(task + "/submit", body), 400);
  await denied(request(task + "/submit", data, "key", other), 404);
  await denied(request(task + "/submit", { ...data, attachmentIds: [await upload(await chat())] }), 404);
  const submit = () => ok(task + "/submit", data);
  const [receipt, duplicate] = await Promise.all([submit(), submit()]);
  expect(duplicate).toEqual(receipt);
  expect(receipt.attachments[0].id).toBe(file);
  await denied(request(task + "/submit", { ...data, priority: 1 }), 409);
  await denied(request(task + "/submit", data, "new"), 409);
  expect((await request(task + "/submit", data, "key", owner, { GLOBAL_STOP: "true" })).status).toBe(201);
  expect(await ok(task)).toMatchObject({
    status: "queued", turnId: receipt.turnId, priority: 3, unread: false, idle: false, title: "文档",
    usage: { requests: 0 }, subtasks: { total: 0 }, decisions: 0, deliverables: 0,
  });
  expect((await ok("threads")).threads.map((r: any) => r.threadId)).not.toContain(id);
  expect((await ok("tasks?q=文")).tasks).toHaveLength(1);
  expect((await ok("tasks?q=no")).tasks).toHaveLength(0);
  expect(JSON.stringify(await env.DB.prepare("SELECT * FROM thread_projection").all())).not.toMatch(/文档|private/);
  for (const url of [task, path + "/dags", path + "/turns/" + receipt.turnId + "/execution", path + "/files"]) {
    await denied(request(url, undefined, "k", other), 404);
    await ok(url);
  }
  const capacity = env.CAPACITY.getByName("global");
  const ref = { ownerId, threadId: id, turnId: receipt.turnId, generation: 1 };
  const reservation = await capacity.reserveContainer(ref);
  const requestId = crypto.randomUUID();
  await capacity.claimUsage({ ...ref, requestId, estimatedInput: 10, model: "gpt-oss-20b",
    scope: { rootThreadId: id, rootTurnId: receipt.turnId } });
  await capacity.recordUsage({ ...ref, requestId, usage: { input: 10, cached: 0, cacheWrite: 0, output: 5 } });
  await capacity.releaseContainer(reservation);
  expect((await ok(task)).usage).toMatchObject({ requests: 1, consumed: 15 });
});

it("pages tied keys, bounds polling, verifies ownership, and applies the account default at submit", async () => {
  await ok("account/priority", { defaultPriority: 2 });
  const ids: string[] = [];
  for (const title of ["Alpha", "ALPHA", "Beta"]) {
    const id = await draft(undefined, title);
    ids.push(id);
    await ok("tasks/" + id + "/submit", { text: title });
    await env.THREAD.getByName(id).projectOutbox();
  }
  await env.DB.exec("UPDATE thread_projection SET updated_at=42");
  const page = await ok("tasks?limit=1");
  const rest = await ok("tasks?cursor=" + encodeURIComponent(page.nextCursor));
  expect([...page.tasks, ...rest.tasks].map(t => t.threadId)).toEqual([...ids].sort());
  expect(rest.nextCursor).toBeNull();
  expect((await ok("tasks?q=alpha")).tasks).toHaveLength(2);
  for (const query of ["cursor=bad", "limit=0", "limit=51"]) await denied(request("tasks?" + query), 400);
  const status = "threads/status";
  await denied(request(status, { threadIds: Array(21).fill(ids[0]) }), 400);
  await denied(request(status, { threadIds: ids }, "k", other), 404);
  expect((await ok(status, { threadIds: ids })).threads).toHaveLength(3);
  expect((await ok("tasks/" + ids[0])).priority).toBe(2);
  const bob = await env.DB.prepare("SELECT user_id FROM users WHERE user_id!=?").bind(ownerId).first("user_id");
  await env.DB.prepare("UPDATE thread_projection SET owner_id=?").bind(bob).run();
  await denied(request("tasks/" + ids[0], undefined, "k", other), 404);
  await denied(request(status, { threadIds: ids }, "k", other), 404);
  expect((await (await request("tasks", undefined, "k", other)).json<any>()).tasks).toEqual([]);
});

it("fences unread acknowledgements, archive, restores and deletion against concurrent changes", async () => {
  const path = await chat(), url = path + "/lifecycle";
  const { turnId } = await ok(path + "/turns", { text: "first" });
  const start = await ok(path);
  for (const action of ["archive", "delete"])
    await denied(request(url, { action, version: start.version, ...(action === "delete" ? { confirm: true } : {}) }), 409);
  await cancel(turnId);
  const end = await ok(path);
  expect(end).toMatchObject({ idle: true, unread: true, status: "stopped", archived: false });
  await denied(request(url, { action: "read", version: start.version }), 409);
  await denied(request(url, { action: "read", version: end.version }, "key", other), 404);
  expect((await ok(path)).unread).toBe(true);
  const read = await ok(url, { action: "read", version: end.version });
  expect(read.unread).toBe(false);
  const archived = await ok(url, { action: "archive", version: read.version });
  expect(archived.archived).toBe(true);
  expect((await ok("threads")).threads).toHaveLength(0);
  expect((await ok("threads?archived=1")).threads).toHaveLength(1);
  expect((await ok(path + "/messages")).messages).toHaveLength(1);
  for (const [suffix, body] of [
    ["/turns", { text: "new" }], ["/control", { action: "pause" }],
    ["/files", { name: "file", size: 0 }], ["/project", { op: "delete", base: 0, version: 1 }],
  ] as const) await denied(request(path + suffix, body, "new"), 409);
  await denied(request(url, { action: "restore", version: read.version }), 409);
  const restored = await ok(url, { action: "restore", version: archived.version });
  expect(restored.archived).toBe(false);
  const first = await ok(path + "/turns", { text: "again" }, "next");
  await cancel(first.turnId);
  await denied(request(url, { action: "read", version: restored.version }), 409);
  expect((await ok(path)).unread).toBe(true);
});

it("blocks active tasks and waiting decisions, and exposes only checked public activity", async () => {
  const threadId = await draft(), task = "tasks/" + threadId, path = "threads/" + threadId;
  const { turnId } = await ok(task + "/submit", { text: "task" });
  const ref = { ownerId, threadId, turnId, generation: 1, executionId: "turn-" + turnId + "-g1", sandboxGeneration: 1, bootId: "boot" };
  const stub = env.THREAD.getByName(threadId);
  await stub.beginWorkflow({ ...ref, instanceId: ref.executionId });
  await stub.bindExecution(ref);
  await stub.appendRuntimeEvents({ ...ref, events: [{ sourceSequence: 1, event: {
    type: "activity_started", activityId: "private-id", label: "Reading file",
  } }] });
  expect(await ok(task)).toMatchObject({ status: "running", activity: "Reading file" });
  await stub.runtimeControl(ref, { op: "interact", id: crypto.randomUUID(),
    request: { name: "run_shell", arguments: { command: "echo private-string" } } });
  const waiting = await ok(task);
  expect(waiting).toMatchObject({ status: "waiting", decisions: 1, idle: false });
  expect(JSON.stringify(waiting)).not.toMatch(/private-string|private-id|boot|executionId/);
  await denied(request(path + "/lifecycle", { action: "delete", confirm: true, version: waiting.version }), 409);
  await cancel(turnId);
  expect((await ok(task)).status).toBe("cancelling");
});

it("tombstones completed tasks, even across stale projection replay, then erases only owned bytes", async () => {
  const threadId = await draft(), task = "tasks/" + threadId, path = "threads/" + threadId;
  const stub = env.THREAD.getByName(threadId);
  const file = await upload(path), retained = await upload(await chat());
  const { turnId } = await ok(task + "/submit", { text: "erase", attachmentIds: [file] });
  await cancel(turnId);
  const { version } = await ok(task);
  const deletion = { action: "delete", confirm: true, version };
  const url = path + "/lifecycle";
  await denied(request(url, { action: "delete", version }), 400);
  await denied(request(url, deletion, "key", other), 404);
  await denied(request(url, { action: "archive", version }), 409);
  await upload(path);
  await denied(request(url, deletion), 409);
  const old = await stub.getThread({ ownerId, threadId });
  const current = { ...deletion, version: (await ok(task)).version };
  expect(await ok(url, current)).toEqual({ deleted: true });
  await denied(request(task), 404);
  await denied(request(path + "/files/" + file + "/content"), 404);

  const again = env.THREAD.getByName(threadId);
  await runDurableObjectAlarm(again);
  const repo = new ProjectionRepository(env.DB);
  await repo.project(ownerId, old, turnId);
  expect(await repo.resolveThread(ownerId, threadId)).toBeNull();
  expect(await repo.resolveTurn(ownerId, turnId)).toBeNull();
  await denied(request("tasks", {}, "draft"), 404);
  expect(await env.FILES.head("uploads/" + file)).toBeNull();
  expect(await env.FILES.head("uploads/" + retained)).toBeTruthy();
  expect(await runInDurableObject(again, (_, ctx) => ctx.storage.sql.exec("SELECT count(*) n FROM messages").one().n)).toBe(0);
});

it("pins references through rename, turn and append materialization without exposing object keys", async () => {
  const path = await chat(), threadId = path.split("/")[1], project = path + "/project";
  const fileId = await upload(path);
  const { revision } = await ok(project, { op: "put", path: "notes/base.txt", fileId, base: 0 });
  const input = { path: "notes/base.txt", version: revision };
  const url = project + "/reference";
  await denied(request(url, input, "ref", other), 404);
  await denied(request((await chat()) + "/project/reference", input), 404);
  await denied(request(url, { ...input, path: "wrong" }), 409);
  const ref = await ok(url, input, "ref");
  expect(ref.name).toBe("base.txt");
  expect(JSON.stringify(ref)).not.toMatch(/uploads|etag|objectVersion/);
  await ok(project, { op: "rename", version: revision, path: "moved", base: revision }, "rename");
  expect((await ok(url, input, "ref")).id).toBe(ref.id);
  await denied(request(url, { ...input, version: 2, path: "moved" }, "ref"), 409);
  const stub = env.THREAD.getByName(threadId);
  // This fixture drives a synthetic turn without a Sandbox. Recovery would
  // terminate it before the stale object identity check on a loaded host.
  await runInDurableObject(stub, instance => { instance.alarm = async () => {}; });
  const { turnId } = await ok(path + "/turns", { text: "use pinned", attachmentIds: [ref.id] });
  const id = { ownerId, threadId, turnId, generation: 1, executionId: "turn-" + turnId + "-g1", sandboxGeneration: 1, bootId: "boot" };
  await stub.beginWorkflow({ ...id, instanceId: id.executionId });
  await stub.bindExecution(id);
  await stub.freezeInputs(id);
  expect((await stub.inputManifest(id, "current")).map(f => f.path)).toEqual(["inbox/current/01/base.txt", "project/moved"]);
  const appended = await ok(url, { path: "moved", version: 2 }, "append");
  await ok(path + "/control", { action: "steer", text: "more", targetTurnId: turnId, attachmentIds: [appended.id] }, "steer");
  const batch = crypto.randomUUID();
  expect(await stub.freezeAppend(id, batch, [appended.id])).toEqual(["inbox/" + batch + "/01/moved"]);
  await env.FILES.put("uploads/" + fileId, new Uint8Array());
  await denied(request(path + "/files/" + ref.id + "/content"), 404);
  await expect(Promise.resolve(stub.inputManifest(id, batch))).rejects.toThrow("not_found");
});

it.each(["/tasks", "/tasks/item-1"])("round-trips gated deep link %s and bypasses caching", async path => {
  const code = "a".repeat(48);
  const settings = { ...env, VELA_ACCESS_CODE: code, ASSETS: { fetch: async () => new Response("application") } as unknown as Fetcher };
  const challenge = await worker.fetch(new Request(origin + path), settings);
  const target = (await challenge.text()).match(/action="([^"]+)"/)?.[1];
  expect(target).toBeTruthy();
  const unlock = await worker.fetch(new Request(origin + target, { method: "POST", body: "code=" + code, headers: { origin } }), settings);
  expect(unlock.headers.get("location")).toBe(path);
  const cookie = unlock.headers.get("set-cookie")!.split(";")[0];
  const shell = await worker.fetch(new Request(origin + path, { headers: { cookie } }), settings);
  expect(shell.headers.get("cache-control")).toBe("no-store");
  expect(await shell.text()).toBe("application");
});

it("retries cleanup after failed D1 tombstone writes and eviction", async () => {
  const path = await chat(), threadId = path.split("/")[1];
  const { turnId } = await ok(path + "/turns", { text: "private" });
  await cancel(turnId);
  const { version } = await ok(path);
  const stub = env.THREAD.getByName(threadId);
  const stale = await stub.getThread({ ownerId, threadId });
  await env.DB.prepare(`CREATE TRIGGER offline BEFORE UPDATE ON thread_projection
    BEGIN SELECT RAISE(ABORT, 'offline'); END`).run();
  try {
    expect(await ok(path + "/lifecycle", { action: "delete", version, confirm: true })).toEqual({ deleted: true });
    await runDurableObjectAlarm(stub);
    expect(await new ProjectionRepository(env.DB).resolveThread(ownerId, threadId)).toBe(threadId);
  } finally {
    await env.DB.exec("DROP TRIGGER offline");
  }
  await evictDurableObject(stub);
  const again = env.THREAD.getByName(threadId);
  await denied(request(path + "/messages"), 404);
  // Simulate rebuilding a missing projection while an old projector is in flight.
  await env.DB.prepare("DELETE FROM thread_projection WHERE thread_id=?").bind(threadId).run();
  expect(await runDurableObjectAlarm(again)).toBe(true);
  const repo = new ProjectionRepository(env.DB);
  await repo.project(ownerId, stale, turnId);
  expect(await repo.resolveThread(ownerId, threadId)).toBeNull();
  expect(await repo.resolveTurn(ownerId, turnId)).toBeNull();
});

it("rejects premature deletion of drafts, overlapping work, pending approval groups, and paused tasks", async () => {
  const threadId = await draft(), path = "threads/" + threadId, task = "tasks/" + threadId;
  const erase = async () => denied(request(path + "/lifecycle", {
    action: "delete", confirm: true, version: (await ok(task)).version,
  }), 409);
  await erase();
  const { turnId } = await ok(task + "/submit", { text: "first" });
  await ok(path + "/control", { action: "pause" }, "pause");
  expect((await ok(task)).status).toBe("paused");
  await erase();
  await ok(path + "/control", { action: "resume" }, "resume");
  const next = await ok(path + "/turns", { text: "another" }, "second");
  await cancel(turnId);
  expect((await ok(task)).idle).toBe(false);
  await erase();
  await cancel(next.turnId);
  const dag = env.DAG.getByName(threadId);
  await dag.publish({
    threadId, ownerId, sourceId: turnId, turnId, expiresAt: Date.now()+60000, stop: false,
    plan: { title: "review", nodes: ["a","b"].map(id => ({ id, title: id, task: "private", dependsOn: [] })) },
  });
  expect(await ok(task)).toMatchObject({ idle: false, status: "waiting", decisions: 1,
    subtasks: { total: 2, finished: 0 } });
  await erase();
});

it("prevents competing archive and submit from both committing", async () => {
  const path = await chat();
  const { version } = await ok(path);
  const replies = await Promise.all([
    request(path + "/lifecycle", { action: "archive", version }),
    request(path + "/turns", { text: "racing" }),
  ]);
  expect(replies.filter(r => r.ok)).toHaveLength(1);
  expect(replies.filter(r => r.status === 409)).toHaveLength(1);
});

it("does not leak hidden IDs through a pagination boundary or let drafts crowd out submitted tasks", async () => {
  const id = await draft(undefined, "submitted");
  await ok("tasks/" + id + "/submit", { text: "visible" });
  await draft("draft", "unsubmitted");
  const hidden = "node-" + crypto.randomUUID();
  await env.DB.prepare("INSERT INTO thread_projection VALUES(?,?,?,?,NULL,1)")
    .bind(hidden, ownerId, 1, Date.now() + 500).run();
  await chat();
  expect(JSON.stringify(await ok("threads?limit=1"))).not.toContain(hidden);
  expect((await ok("tasks?limit=1")).tasks).toMatchObject([{ threadId: id }]);
});

it("honors the explicit trial gate, default priority and capped fallback title", async () => {
  const id = await draft(), path = "tasks/" + id + "/submit";
  await denied(request(path, { text: "test" }, "key", owner, { GLOBAL_STOP: "true" }), 403);
  const code = "a".repeat(48);
  const mode = { VELA_MODEL_MODE: "workers-ai", VELA_ACCESS_CODE: code };
  const challenge = await worker.fetch(new Request(origin + "/internal/unlock", {
    method: "POST", body: "code=" + code, headers: { origin },
  }), { ...env, ...mode });
  const cookie = owner + "; " + challenge.headers.get("set-cookie")!.split(";")[0];
  await denied(request(path, { text: "字".repeat(2049) }, "key", cookie, mode), 400);
  await ok(path, { text: "字".repeat(90) });
  expect([...(await ok("tasks/" + id)).title]).toHaveLength(80);
});

it("requires the specific child binding when retiring a finished DAG with private files", async () => {
  const path = await chat(), threadId = path.split("/")[1];
  const { turnId } = await ok(path + "/turns", { text: "private" });
  await cancel(turnId);
  const dag = env.DAG.getByName(threadId);
  await dag.publish({ ownerId, threadId, turnId, sourceId: turnId, expiresAt: Date.now() + 60000, stop: false,
    plan: { title: "review", nodes: ["a","b"].map(id => ({ id, title: id, task: "private", dependsOn: [] })) } });
  const child = { threadId: "node-" + crypto.randomUUID(), ownerId };
  const participant = env.THREAD.getByName(child.threadId);
  await participant.initialize({ ...child, runtimeRelease: "0.1.0",
    account: { rootThreadId: threadId, rootTurnId: turnId, node: { nodeId: "a", version: 1 } } });
  await expect(Promise.resolve(participant.retireParticipant(child,
    { threadId, turnId, version: 1, nodeId: "b" }))).rejects.toThrow("not_found");
  await participant.getThread(child);
  await runInDurableObject(dag, (_, ctx) => {
    ctx.storage.sql.exec(`UPDATE plans SET data=json_set(data, '$.status','completed',
      '$.nodes[0].child',?, '$.nodes[0].status','succeeded', '$.nodes[1].status','succeeded')`, child.threadId);
  });
  const key = "files/" + child.threadId + "." + crypto.randomUUID() + ".0";
  await env.FILES.put(key, "private");
  await ok(path + "/lifecycle", { action: "delete", version: (await ok(path)).version, confirm: true });
  await runDurableObjectAlarm(env.THREAD.getByName(threadId));
  await expect(Promise.resolve(participant.getThread(child))).rejects.toThrow("not_found");
  await runDurableObjectAlarm(participant);
  expect(await env.FILES.head(key)).toBeNull();
  expect(await runInDurableObject(dag, (_,ctx) => ctx.storage.sql.exec("SELECT count(*) n FROM plans").one().n)).toBe(0);
});

it("tracks completion across stop of a queue with no active primary", async () => {
  const path = await chat();
  await ok(path + "/control", { action: "pause" }, "pause");
  await ok(path + "/control", { action: "queue", text: "later" }, "queue");
  await ok(path + "/control", { action: "stop" }, "stop");
  expect(await ok(path)).toMatchObject({ idle: true, unread: true, status: "stopped" });
});

it("keeps failed primary status and control gates consistent through cleanup", async () => {
  const threadId = await draft(), task = "tasks/" + threadId, path = "threads/" + threadId;
  const { turnId } = await ok(task + "/submit", { text: "result" });
  const ref = { ownerId, threadId, turnId, generation: 1, instanceId: "turn-" + turnId + "-g1" };
  const stub = env.THREAD.getByName(threadId);
  await stub.beginWorkflow(ref);
  await stub.commitTurnTerminal(ref);
  const before = await ok(task);
  expect(before).toMatchObject({ idle: false, unread: true, status: "failed" });
  await stub.cleanupTurn(ref);
  expect(await ok(task)).toMatchObject({ idle: true, status: "failed" });
  await denied(request(path + "/lifecycle", { action: "delete", version: before.version, confirm: true }), 409);
});

it("continues past 50 stale projections at a tied timestamp without returning their IDs", async () => {
  const path = await chat(), valid = path.split("/")[1];
  // Fix the ordering so the inaccessible candidates fill one entire scan.
  await env.THREAD.getByName(valid).projectOutbox();
  const stale = Array.from({ length: 50 }, (_, i) => "00000000-0000-4000-8000-" + String(i).padStart(12, "0"));
  await env.DB.batch([
    env.DB.prepare("UPDATE thread_projection SET updated_at=50 WHERE thread_id=?").bind(valid),
    ...stale.map(id => env.DB.prepare("INSERT INTO thread_projection VALUES(?,?,1,50,NULL,1)").bind(id, ownerId)),
  ]);
  const first = await ok("threads");
  expect(first.threads).toEqual([]);
  expect(first.nextCursor).toBeTruthy();
  for (const id of stale) expect(JSON.stringify(first)).not.toContain(id);
  // Retire the last scanned candidate itself between the two requests.
  await new ProjectionRepository(env.DB).retire(ownerId, stale[49]);
  const next = await ok("threads?cursor=" + encodeURIComponent(first.nextCursor));
  expect(next.threads).toMatchObject([{ threadId: valid }]);
  expect(next.nextCursor).toBeUndefined();
});

it("refuses to commit deletion when a finished legacy child has no verifiable root binding", async () => {
  const path = await chat(), threadId = path.split("/")[1];
  const { turnId } = await ok(path + "/turns", { text: "prior" });
  await cancel(turnId);
  const dag = env.DAG.getByName(threadId);
  await dag.publish({ ownerId, threadId, turnId, sourceId: turnId, expiresAt: Date.now() + 60000, stop: false,
    plan: { title: "legacy", nodes: ["a", "b"].map(id => ({ id, title: id, task: "private", dependsOn: [] })) } });
  const child = { threadId: "node-" + crypto.randomUUID(), ownerId };
  const participant = env.THREAD.getByName(child.threadId);
  await participant.initialize({ ...child, runtimeRelease: "0.1.0" });
  const turn = await participant.createTurn({ ...child, text: "old", harness: "codex", idempotencyKey: "node" });
  await participant.cancelTurn({ ...child, ...turn });
  await runInDurableObject(dag, (_, ctx) => {
    ctx.storage.sql.exec(`UPDATE plans SET data=json_set(data,'$.status','cancelled',
      '$.nodes[0].child',?,'$.nodes[0].status','cancelled','$.nodes[1].status','cancelled')`, child.threadId);
  });
  await denied(request(path + "/lifecycle", {
    action: "delete", version: (await ok(path)).version, confirm: true,
  }), 409);
  expect((await ok(path + "/messages")).messages[0].text).toBe("prior");
  expect((await participant.listMessages(child)).messages[0].text).toBe("old");
});

it("accepts an opaque keyset cursor only for the same owner and list", async () => {
  const one = await chat();
  const two = await chat();
  const { nextCursor } = await ok("threads?limit=1");
  for (const path of [one, two]) expect(nextCursor).not.toContain(path.split("/")[1]);
  const query = "?cursor=" + encodeURIComponent(nextCursor);
  await denied(request("threads" + query, undefined, "unused", other), 400);
  await denied(request("tasks" + query), 400);
  await denied(request("threads" + query + "&archived=1"), 400);
  const tampered = (nextCursor[0] === "a" ? "b" : "a") + nextCursor.slice(1);
  await denied(request("threads?cursor=" + encodeURIComponent(tampered)), 400);
  expect((await ok("threads" + query)).threads).toHaveLength(1);
});

it("commits a final title with the first turn and preserves the original draft and submit receipts", async () => {
  const id = await draft("原题");
  const file = await upload("threads/" + id);
  const path = "tasks/" + id, submit = path + "/submit";
  const title = "🍊".repeat(80);
  const data = { text: "消息", title: "  " + title + " ", attachmentIds: [file] };
  const before = await ok(path);
  for (const bad of ["\uD800", "A\nB", title + "a", null, 1])
    await denied(request(submit, { ...data, title: bad }), 400);
  await denied(request(submit, data, "key", other), 404);
  await denied(request(submit, { ...data, attachmentIds: [crypto.randomUUID()] }), 404);
  expect(await ok(path)).toMatchObject({ version: before.version, title: "原题" });
  const receipt = await ok(submit, data);
  const after = await ok(path);
  expect(after.version).toBeGreaterThan(before.version);
  expect(after.title).toBe(title);
  expect(await draft("原题")).toBe(id);
  await denied(request("tasks", { title }, "draft"), 409);
  expect(await ok(submit, { ...data, title })).toEqual(receipt);
  for (const changed of ["原题", "", undefined]) await denied(request(submit, { ...data, title: changed }), 409);
  await denied(request(submit, { ...data, title: "不同" }, "fresh"), 409);
  expect((await ok(path)).title).toBe(title);
  const second = "tasks/" + await draft("删除标题", "second");
  await ok(second + "/submit", { text: "使用消息", title: "  " });
  expect((await ok(second)).title).toBe("使用消息");
});
