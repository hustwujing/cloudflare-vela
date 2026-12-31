/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { evictDurableObject, reset, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { CapacityDO } from "../../src/index";

const capacity = () => (env as { CAPACITY: DurableObjectNamespace<CapacityDO> }).CAPACITY.getByName("global");
const ticket = (ownerId = "alice", priority = 1, threadId: string = crypto.randomUUID()) => ({
  ownerId, priority, threadId, turnId: crypto.randomUUID(), generation: 1, deadline: Date.now() + 1_800_000,
});
type Ticket = ReturnType<typeof ticket>;
const wait = (t: Ticket) => capacity().waitForContainer(t);
const close = (t: Ticket) => capacity().closeReservation({ ...t, reservationId: "turn-" + t.turnId + "-g1" });

afterEach(async () => {
  vi.useRealTimers();
  await reset();
});

const fillPrimaries = (count: number, owner = "alice") =>
  Promise.all(Array.from({ length: count }, () => capacity().reserveContainer(ticket(owner))));

it.each([undefined, "production", "staging-old"])("keeps 2 primary, 3 child and 5 shared slots for VELA_ENV=%s", async value => {
  await runInDurableObject(capacity(), (_, ctx) => {
    const local = new CapacityDO(ctx, { VELA_ENV: value });
    const child = () => ticket("alice", 1, "node-" + crypto.randomUUID());
    const first = local.reserveContainer(ticket());
    expect(local.waitForContainer(ticket())).toBeTruthy();
    expect(() => local.reserveContainer(ticket())).toThrow("capacity_exhausted");
    local.releaseContainer(first);
    for (let i = 0; i < 3; i++) expect(local.waitForContainer(child())).toBeTruthy();
    expect(local.waitForContainer(child())).toBeNull();
    expect(local.waitForContainer(ticket("bob"))).toBeTruthy();
    expect(local.waitForContainer(ticket("bob"))).toBeNull();
  });
});

it("grants 20 staging primaries and 30 children together while sharing the daily budget", async () => {
  const contenders = Array.from({ length: 21 }, () => ticket());
  const results = await Promise.all(contenders.map(wait));
  const winners = results.filter(r => r !== null);
  expect(winners).toHaveLength(20);
  await evictDurableObject(capacity());
  const [a, b] = winners;
  for (const winner of winners) await capacity().assertReserved(winner);
  expect(await wait(contenders[results.indexOf(a)])).toEqual(a);
  const child = () => wait(ticket("alice", 1, "node-" + crypto.randomUUID()));
  expect((await Promise.all(Array.from({ length: 31 }, child))).filter(Boolean)).toHaveLength(30);
  expect(await wait(ticket("bob"))).toBeNull();
  await capacity().reserveModel({ ...a, requestId: "a", reservedMicroUsd: 5_000_000 });
  await expect(Promise.resolve(capacity().reserveModel({ ...b, requestId: "b", reservedMicroUsd: 1 })))
    .rejects.toThrow("budget_exhausted");
});

it("skips blocked threads and saturated owners, fences closed tickets and does not leak another owner's rank", async () => {
  const a = ticket(), same = ticket("alice", 3, a.threadId), b = ticket(), c = ticket("alice", 2);
  expect(await wait(a)).toBeTruthy();
  expect(await wait(same)).toBeNull();
  expect(await wait(b)).toBeTruthy();
  await fillPrimaries(18);
  expect(await wait(c)).toBeNull();
  const bob = ticket("bob");
  expect(await wait(bob)).toBeTruthy();
  await fillPrimaries(19, "bob");
  const d = ticket("bob", 3);
  expect(await wait(d)).toBeNull();
  expect(await capacity().queuePosition(d)).toBe(1);
  expect(await capacity().queuePosition({ ...d, ownerId: "alice" })).toBeNull();
  expect(await capacity().queuePosition(c)).toBe(2);
  await close(same);
  expect(await capacity().queuePosition(c)).toBe(1);
  await expect(Promise.resolve(wait(same))).rejects.toThrow("stale_generation");
  await close(a);
  expect(await wait(c)).toBeTruthy();
  await capacity().setExecutionEnabled(false);
  await close(bob);
  await expect(Promise.resolve(wait(d))).rejects.toThrow("execution_disabled");
});

it("retains priorities and FIFO ties across eviction, ages low priority at 120 s and ignores expired tickets", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const start = Date.now();
  const a = ticket();
  await wait(a);
  await fillPrimaries(19);
  const low = ticket(), high = ticket("alice", 3), tie = ticket("alice", 3);
  const expired = { ...ticket("alice", 3), deadline: start + 10 };
  for (const t of [expired, low, high, tie]) expect(await wait(t)).toBeNull();
  await evictDurableObject(capacity());
  vi.setSystemTime(start + 119999);
  await close(a);
  expect(await wait(tie)).toBeNull();
  expect(await wait(low)).toBeNull();
  expect(await wait(high)).toBeTruthy();
  await close(high);
  vi.setSystemTime(start + 120000);
  expect(await wait(tie)).toBeNull();
  expect(await wait(low)).toBeTruthy();
  await expect(Promise.resolve(wait(expired))).rejects.toThrow("stale_generation");
});

it("migrates a populated v4 store without losing active receipts or held money", async () => {
  const a = ticket();
  const receipt = await capacity().reserveContainer(a);
  await capacity().reserveModel({ ...receipt, requestId: "pending", reservedMicroUsd: 5_000_000 });
  await runInDurableObject(capacity(), (_, { storage: { sql } }) => {
    sql.exec(`DROP INDEX IF EXISTS active_primary_thread;
      DROP TABLE IF EXISTS capacity_queue;
      DROP TABLE IF EXISTS account_priority;
      DELETE FROM _schema_migrations WHERE version>4;
      CREATE UNIQUE INDEX IF NOT EXISTS active_primary ON container_reservations(owner_id)
      WHERE released=0 AND thread_id NOT GLOB 'node-*'`);
  });
  await evictDurableObject(capacity());
  await capacity().assertReserved(receipt);
  const [b] = await fillPrimaries(19);
  expect(await wait(ticket())).toBeNull();
  await expect(Promise.resolve(capacity().reserveModel({ ...b, requestId: "more", reservedMicroUsd: 1 })))
    .rejects.toThrow("budget_exhausted");
});

it("does not let a forged closure poison another owner's pending ticket", async () => {
  const a = ticket(), pending = ticket();
  await wait(a);
  await fillPrimaries(19);
  expect(await wait(pending)).toBeNull();
  await expect(Promise.resolve(close({ ...pending, ownerId: "bob" }))).rejects.toThrow("stale_generation");
  await close(a);
  expect(await wait(pending)).toMatchObject({ ownerId: "alice" });
});

it("survives eviction with account defaults distinct from explicit priorities and other owners", async () => {
  await capacity().setAccountPriority("alice", 2);
  await evictDurableObject(capacity());
  expect(await capacity().accountPriority("alice")).toEqual({ defaultPriority: 2 });
  expect(await capacity().accountPriority("bob")).toEqual({ defaultPriority: 1 });
});
