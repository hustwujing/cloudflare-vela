/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import type { ThreadDO } from "../../src/index";

const threads = (env as { THREAD: DurableObjectNamespace<ThreadDO> }).THREAD;

// Assimilate the Workers RPC thenable once so Vitest can observe its rejection.
function rpc(call: PromiseLike<unknown>) {
  return expect(Promise.resolve(call));
}

async function fixture() {
  const ref = { threadId: crypto.randomUUID(), ownerId: crypto.randomUUID() };
  const stub = threads.getByName(ref.threadId);
  await stub.initialize({ ...ref, runtimeRelease: "0.1.0" });
  const input = { ...ref, idempotencyKey: "one", harness: "codex", text: "first private prompt" };
  const send = (key: string) => stub.createTurn({ ...input, idempotencyKey: key, text: key });
  return { stub, ref, input, send };
}

it("refuses identity changes and checks the owner of every read and mutation", async () => {
  const { stub, ref, input } = await fixture();
  const turn = await stub.createTurn(input);
  const other = { ...ref, ownerId: crypto.randomUUID() };
  const target = { ...other, turnId: turn.turnId, generation: 1 };
  await rpc(stub.initialize({ ...other, runtimeRelease: "2" })).rejects.toThrow("not_found");
  await rpc(stub.getThread(other)).rejects.toThrow("not_found");
  await rpc(stub.createTurn({ ...input, ...other })).rejects.toThrow("not_found");
  await rpc(stub.listMessages(other)).rejects.toThrow("not_found");
  await rpc(stub.cancelTurn(target)).rejects.toThrow("not_found");
  await rpc(stub.readExecutionEnvelope({ ...target, executionId: `turn-${turn.turnId}-g1` }))
    .rejects.toThrow("not_found");
  await rpc(stub.getThread({ ...ref, threadId: crypto.randomUUID() })).rejects.toThrow("not_found");
  expect(await stub.getThread(ref)).toMatchObject({ activeTurnId: turn.turnId, runtimeRelease: "0.1.0" });
});

it("deduplicates concurrent submits and rejects changed input under an existing key", async () => {
  const { stub, ref, input } = await fixture();
  const [a, b] = await Promise.all([stub.createTurn(input), stub.createTurn(input)]);
  expect(a).toEqual(b);
  expect(a).toMatchObject({ status: "active", generation: 1 });
  expect(JSON.stringify(a)).not.toContain(input.text);
  await rpc(stub.createTurn({ ...input, text: input.text + " " })).rejects.toThrow("idempotency_conflict");
  expect((await stub.listMessages(ref)).messages).toEqual([
    expect.objectContaining({ role: "user", turnId: a.turnId, text: input.text }),
  ]);
  const dispatches = await runInDurableObject(stub, (_, ctx) =>
    ctx.storage.sql.exec("SELECT * FROM workflow_dispatches").toArray());
  expect(dispatches).toEqual([expect.objectContaining({
    turn_id: a.turnId, workflow_id: `turn-${a.turnId}-g1`, generation: 1, status: "pending",
  })]);
  expect(JSON.stringify(dispatches)).not.toContain(input.text);
});

it("rolls back messages, the active pointer and idempotency on a failed dispatch write", async () => {
  const { stub, ref, input } = await fixture();
  await runInDurableObject(stub, (_, ctx) => {
    ctx.storage.sql.exec(`CREATE TRIGGER reject_dispatch BEFORE INSERT ON workflow_dispatches
      BEGIN SELECT RAISE(ABORT, 'dispatch failure'); END`);
  });
  await rpc(stub.createTurn(input)).rejects.toThrow();
  expect((await stub.listMessages(ref)).messages).toEqual([]);
  expect((await stub.getThread(ref)).activeTurnId).toBeNull();
  await runInDurableObject(stub, (_, ctx) => { ctx.storage.sql.exec("DROP TRIGGER reject_dispatch"); });
  expect((await stub.createTurn(input)).status).toBe("active");
});

it("skips cancelled entries, promotes FIFO and never redispatches on repeated cancellation", async () => {
  const { stub, ref, send } = await fixture();
  const a = await send("one");
  const b = await send("two");
  const c = await send("three");
  const d = await send("four");
  expect([a.status, b.status, c.status, d.status]).toEqual(["active", "queued", "queued", "queued"]);
  const cancel = (turnId: string) => stub.cancelTurn({ ...ref, turnId, generation: 1 });
  expect((await cancel(b.turnId)).status).toBe("cancelled");
  expect((await stub.getThread(ref)).activeTurnId).toBe(a.turnId);
  expect((await cancel(a.turnId)).status).toBe("cancelled");
  expect(await send("one")).toEqual(a);
  expect((await cancel(a.turnId)).status).toBe("cancelled");
  expect((await stub.getThread(ref)).activeTurnId).toBe(c.turnId);
  const ready = await runInDurableObject(stub, (_, ctx) => ctx.storage.sql.exec(
    "SELECT turn_id FROM workflow_dispatches WHERE status='pending'").toArray());
  expect(ready).toEqual([{ turn_id: c.turnId }]);
  await cancel(c.turnId);
  expect((await stub.getThread(ref)).activeTurnId).toBe(d.turnId);
  await cancel(d.turnId);
  expect((await stub.getThread(ref)).activeTurnId).toBeNull();
});

it("limits nonterminal Turns to 20 while permitting retries and replacement after cancel", async () => {
  const { stub, ref, send } = await fixture();
  const first = await send("one");
  const others = await Promise.all(Array.from({ length: 19 }, (_, i) => send(String(i))));
  expect(others.every(t => t.status === "queued")).toBe(true);
  await rpc(send("overflow")).rejects.toThrow("thread_full");
  expect(await send("one")).toEqual(first);
  await stub.cancelTurn({ ...ref, turnId: first.turnId, generation: 1 });
  expect((await send("overflow")).status).toBe("queued");
  expect((await stub.listMessages(ref)).messages).toHaveLength(21);
});

it("rejects unsupported Harness and empty input before creating a Turn", async () => {
  const { stub, ref, input } = await fixture();
  for (const patch of [{ harness: "shell" }, { text: " " }, { idempotencyKey: "" }]) {
    await rpc(stub.createTurn({ ...input, ...patch })).rejects.toThrow("invalid_request");
  }
  expect((await stub.listMessages(ref)).messages).toEqual([]);
});

it("fences cancellation and execution by generation, active pointer and execution ID", async () => {
  const { stub, ref, input, send } = await fixture();
  const a = await stub.createTurn(input);
  const b = await send("next");
  const request = { ...ref, generation: 1, turnId: a.turnId, executionId: `turn-${a.turnId}-g1` };
  await rpc(stub.cancelTurn({ ...ref, turnId: a.turnId, generation: 2 })).rejects.toThrow("stale_generation");
  await rpc(stub.readExecutionEnvelope({ ...request, generation: 2 })).rejects.toThrow("stale_generation");
  await rpc(stub.readExecutionEnvelope({ ...request, executionId: "wrong" })).rejects.toThrow();
  await rpc(stub.readExecutionEnvelope({ ...request, turnId: b.turnId, executionId: `turn-${b.turnId}-g1` }))
    .rejects.toThrow();
  expect(await stub.readExecutionEnvelope(request)).toMatchObject({
    ...request, text: input.text, harness: "codex", runtimeRelease: "0.1.0",
  });
  await stub.cancelTurn({ ...ref, turnId: a.turnId, generation: 1 });
  await rpc(stub.readExecutionEnvelope(request)).rejects.toThrow();
});

it("retains the pinned release, messages, idempotency and migration version across eviction", async () => {
  const { stub, ref, input } = await fixture();
  const turn = await stub.createTurn(input);
  await evictDurableObject(stub);
  const restored = threads.getByName(ref.threadId);
  expect(await restored.initialize({ ...ref, runtimeRelease: "2" })).toMatchObject({
    threadId: ref.threadId, runtimeRelease: "0.1.0", activeTurnId: turn.turnId,
  });
  expect(await restored.createTurn(input)).toEqual(turn);
  expect((await restored.listMessages(ref)).messages).toHaveLength(1);
  const migrations = await runInDurableObject(restored, (_, ctx) =>
    ctx.storage.sql.exec("SELECT version FROM _schema_migrations ORDER BY version").toArray());
  expect(migrations).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }, { version: 7 }, { version: 8 }, { version: 9 }, { version: 10 }, { version: 11 }, { version: 12 }, { version: 13 }, { version: 14 }, { version: 15 }, { version: 16 }, { version: 17 }, { version: 18 }, { version: 19 }, { version: 20 }, { version: 21 }]);
});

it("treats a missing owner as not found before handling any request payload", async () => {
  const { stub, ref, input } = await fixture();
  const ownerId = undefined as unknown as string;
  await rpc(stub.getThread({ ...ref, ownerId })).rejects.toThrow("not_found");
  await rpc(stub.createTurn({ ...input, ownerId, text: "" })).rejects.toThrow("not_found");
});

it("persists cancellation intent for a claimed Turn without promoting another", async () => {
  const { stub, ref, send } = await fixture();
  const turn = await send("first");
  await send("second");
  await runInDurableObject(stub, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE turns SET status = 'running' WHERE status = 'active'");
  });
  const input = { ...ref, turnId: turn.turnId, generation: turn.generation };
  expect((await stub.cancelTurn(input)).status).toBe("cancelling");
  await evictDurableObject(stub);
  const restored = threads.getByName(ref.threadId);
  expect((await restored.cancelTurn(input)).status).toBe("cancelling");
  expect((await restored.getThread(ref)).activeTurnId).toBe(turn.turnId);
  expect((await restored.listMessages(ref)).messages.map(m => m.status)).toEqual(["cancelling", "queued"]);
});

it("pages messages by committed sequence without losing or repeating the boundary", async () => {
  const { stub, ref, send } = await fixture();
  for (let n = 1; n <= 51; n++) {
    const { turnId, generation } = await send(String(n));
    await stub.cancelTurn({ ...ref, turnId, generation });
  }
  const first = await stub.listMessages(ref);
  expect(first.messages).toHaveLength(50);
  expect(first.messages.at(-1)?.text).toBe("50");
  const last = await stub.listMessages({ ...ref, cursor: first.nextCursor! });
  expect(last.messages.map(m => m.text)).toEqual(["51"]);
  expect(last.nextCursor).toBeNull();
});
