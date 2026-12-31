/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { trialBalance } from "../capacity/trial-fixture";
import { mockSandbox } from "../workflows/mock-sandbox";
import { abortAllDurableObjects, evictDurableObject, introspectWorkflowInstance, reset, runInDurableObject } from "cloudflare:test";
import { env as bindings } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import type { Env } from "../../src/auth/session";
import { PublicErrorSchema } from "../../src/contracts/errors";
import worker, { type CapacityDO, type ThreadDO } from "../../src/index";

const env = bindings as Env & {
  CAPACITY: DurableObjectNamespace<CapacityDO>;
  THREAD: DurableObjectNamespace<ThreadDO>;
  TURN_WORKFLOW: Workflow;
};
const capacity = () => env.CAPACITY.getByName("global");
const turn = (ownerId = "alice") => ({
  ownerId, threadId: crypto.randomUUID(), turnId: crypto.randomUUID(), generation: 1,
});
const request = (input: ReturnType<typeof turn>, reservedMicroUsd = 5_000_000) =>
  ({ ...input, requestId: crypto.randomUUID(), reservedMicroUsd });

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await reset();
});

it("only accepts the global name and enforces one slot per primary thread across concurrent retries", async () => {
  const input = turn();
  await expect(Promise.resolve(env.CAPACITY.getByName("other").reserveContainer(input)))
    .rejects.toThrow("invalid_request");
  const [receipt, retry] = await Promise.all([
    capacity().reserveContainer(input), capacity().reserveContainer(input),
  ]);
  expect(receipt).toEqual({ ...input, reservationId: `turn-${input.turnId}-g1` });
  expect(retry).toEqual(receipt);
  await evictDurableObject(capacity());
  await expect(Promise.resolve(capacity().reserveContainer({ ...turn(), threadId: input.threadId })))
    .rejects.toThrow("capacity_exhausted");
  const [second] = await Promise.all(Array.from({ length: 19 }, () => capacity().reserveContainer(turn())));
  await capacity().assertReserved(receipt);
  await capacity().assertReserved(second);
  await expect(Promise.resolve(capacity().reserveContainer(turn()))).rejects.toThrow("capacity_exhausted");
  await expect(Promise.resolve(capacity().reserveContainer({ ...input, generation: 2 })))
    .rejects.toThrow("stale_generation");
  await expect(Promise.resolve(capacity().reserveContainer({ ...input, ownerId: "bob" })))
    .rejects.toThrow("stale_generation");
});

it("admits only 50 of 51 racing staging owners, then reuses exactly one released slot", async () => {
  const results = await Promise.allSettled(Array.from({ length: 51 }, (_, i) =>
    capacity().reserveContainer(turn("owner-" + i))));
  const accepted = results.filter(r => r.status === "fulfilled");
  expect(accepted).toHaveLength(50);
  expect(results.find(r => r.status === "rejected")?.reason.message).toContain("capacity_exhausted");
  await abortAllDurableObjects();
  expect(await capacity().releaseContainer(accepted[0].value)).toEqual({ activeContainers: 49 });
  await capacity().reserveContainer(turn("extra"));
  await expect(Promise.resolve(capacity().reserveContainer(turn("more")))).rejects.toThrow("capacity_exhausted");
});

it("fences releases, remembers retries and never reopens an obsolete generation", async () => {
  const input = turn();
  const first = await capacity().reserveContainer(input);
  for (const patch of [{ generation: 2 }, { reservationId: "other" }, { ownerId: "bob" }, { threadId: "other" }]) {
    await expect(Promise.resolve(capacity().releaseContainer({ ...first, ...patch })))
      .rejects.toThrow("stale_generation");
  }
  expect(await capacity().releaseContainer(first)).toEqual({ activeContainers: 0 });
  await abortAllDurableObjects();
  const next = await capacity().reserveContainer({ ...input, generation: 3 });
  expect(await capacity().releaseContainer(first)).toEqual({ activeContainers: 1 });
  await capacity().releaseContainer(next);
  for (const generation of [1, 2]) {
    await expect(Promise.resolve(capacity().reserveContainer({ ...input, generation })))
      .rejects.toThrow("stale_generation");
  }
});

it("charges a pending request once, refunds the difference once and enforces USD 5 to the micro-dollar", async () => {
  const input = turn();
  await capacity().reserveContainer(input);
  const model = request(input);
  const [reservation, retry] = await Promise.all([capacity().reserveModel(model), capacity().reserveModel(model)]);
  expect(reservation).toMatchObject(model);
  expect(retry).toEqual(reservation);
  await evictDurableObject(capacity());
  await expect(Promise.resolve(capacity().reserveModel(request(input, 1)))).rejects.toThrow("budget_exhausted");
  await expect(Promise.resolve(capacity().reserveModel({ ...model, reservedMicroUsd: 1 })))
    .rejects.toThrow("idempotency_conflict");
  const settlement = { ...model, actualMicroUsd: 3_000_001 };
  const state = await capacity().settleModel(settlement);
  expect(state).toMatchObject({ userMicroUsd: 3_000_001, globalMicroUsd: 3_000_001 });
  await abortAllDurableObjects();
  expect(await capacity().settleModel(settlement)).toEqual(state);
  await expect(Promise.resolve(capacity().settleModel({ ...settlement, actualMicroUsd: 1 })))
    .rejects.toThrow("idempotency_conflict");
  await capacity().reserveModel(request(input, 1_999_999));
  await expect(Promise.resolve(capacity().reserveModel(request(input, 1)))).rejects.toThrow("budget_exhausted");
});

it("binds model reservations and settlements to the owner and exact generation, even across release", async () => {
  const input = turn();
  const model = request(input);
  await expect(Promise.resolve(capacity().reserveModel(model))).rejects.toThrow("stale_generation");
  const receipt = await capacity().reserveContainer(input);
  await capacity().reserveModel(model);
  const settlement = { ...model, actualMicroUsd: 0 };
  const other = turn("bob");
  await capacity().reserveContainer(other);
  await expect(Promise.resolve(capacity().reserveModel({ ...model, ...other }))).rejects.toThrow("stale_generation");
  await expect(Promise.resolve(capacity().settleModel({ ...settlement, ...other }))).rejects.toThrow("stale_generation");
  await expect(Promise.resolve(capacity().settleModel({ ...settlement, requestId: "absent" })))
    .rejects.toThrow("not_found");
  for (const patch of [{ generation: 2 }, { ownerId: "bob" }, { turnId: "other" }, { threadId: "other" }]) {
    await expect(Promise.resolve(capacity().reserveModel({ ...model, ...patch }))).rejects.toThrow("stale_generation");
    await expect(Promise.resolve(capacity().settleModel({ ...settlement, ...patch }))).rejects.toThrow("stale_generation");
  }
  await capacity().releaseContainer(receipt);
  await expect(Promise.resolve(capacity().reserveModel(request(input)))).rejects.toThrow("stale_generation");
  expect(await capacity().settleModel(settlement)).toMatchObject({ userMicroUsd: 0, globalMicroUsd: 0 });
});

it("rejects invalid amounts before they can change counters", async () => {
  const input = turn();
  await capacity().reserveContainer(input);
  for (const amount of [0, -1, 1.01, Number.MAX_SAFE_INTEGER + 1, NaN]) {
    await expect(Promise.resolve(capacity().reserveModel(request(input, amount)))).rejects.toThrow("invalid_request");
  }
  const model = request(input);
  await capacity().reserveModel(model);
  for (const actualMicroUsd of [-1, 1.01, Number.MAX_SAFE_INTEGER + 1, NaN, 5_000_001]) {
    await expect(Promise.resolve(capacity().settleModel({ ...model, actualMicroUsd }))).rejects.toThrow("invalid_request");
  }
  await expect(Promise.resolve(capacity().reserveModel(request(input, 1)))).rejects.toThrow("budget_exhausted");
});

it("limits racing model calls globally at USD 50 and resets both limits at UTC midnight", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-31T23:59:59.999Z"));
  for (let i = 0; i < 9; i++) {
    const user = turn("owner-" + i);
    const receipt = await capacity().reserveContainer(user);
    await capacity().reserveModel(request(user));
    await capacity().releaseContainer(receipt);
  }
  const contenders = [turn("alice"), turn("bob")];
  await Promise.all(contenders.map(user => capacity().reserveContainer(user)));
  const candidates = contenders.map(user => request(user));
  const results = await Promise.allSettled(candidates.map(model => capacity().reserveModel(model)));
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(results.find(r => r.status === "rejected")?.reason.message).toContain("budget_exhausted");
  const first = candidates[results.findIndex(r => r.status === "fulfilled")];
  const retried = candidates[results.findIndex(r => r.status === "rejected")];
  // The losing request must not leave its owner's counter charged.
  await capacity().settleModel({ ...first, actualMicroUsd: 0 });
  await capacity().reserveModel(retried);
  vi.setSystemTime(new Date("2027-01-01T00:00:00.000Z"));
  const fresh = await capacity().reserveModel(request(retried));
  expect(fresh.day).toBe("2027-01-01");
  expect(await capacity().settleModel({ ...retried, actualMicroUsd: 0 })).toEqual({
    day: "2026-12-31", userMicroUsd: 0, globalMicroUsd: 45_000_000,
  });
  await expect(Promise.resolve(capacity().reserveModel(request(retried, 1)))).rejects.toThrow("budget_exhausted");
});

const secret = "private-test-secret";
function operator(token?: string, body: unknown = { enabled: false }, configured = secret, origin = "https://vela.test") {
  const headers = new Headers({ "content-type": "application/json" });
  if (token) headers.set("authorization", "Bearer " + token);
  return worker.fetch(new Request(origin + "/internal/operator/execution", {
    method: "POST", headers, body: JSON.stringify(body),
  }), { ...env, VELA_OPERATOR_TOKEN: configured }, { exports: { ThreadDO: env.THREAD, CapacityDO: env.CAPACITY } });
}

it("refuses non-loopback HTTP control without redirecting or changing execution state", async () => {
  for (const token of [secret, undefined]) {
    const response = await operator(token, { enabled: false }, secret, "http://vela.test");
    expect(response.status).toBe(403);
    expect(response.headers.get("location")).toBeNull();
    expect(PublicErrorSchema.parse(await response.json()).code).toBe("forbidden");
  }
  await capacity().reserveContainer(turn());
  for (const origin of ["https://vela.test", "http://localhost:8787", "http://127.0.0.1", "http://[::1]"]) {
    const response = await operator(secret, { enabled: false }, secret, origin);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enabled: false });
  }
  await expect(Promise.resolve(capacity().reserveContainer(turn("bob")))).rejects.toThrow("execution_disabled");
});

it("rejects missing, unset and wrong operator credentials, validates JSON and keeps tokens private", async () => {
  const spies = (["log", "info", "debug", "warn", "error"] as const).map(method => vi.spyOn(console, method));
  const wrong = "another-private-token";
  for (const response of [await operator(), await operator(secret, undefined, ""), await operator(wrong)]) {
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(PublicErrorSchema.parse(await response.json()).code).toBe("unauthorized");
  }
  for (const body of [{ enabled: "false" }, { enabled: false, token: secret }]) {
    const response = await operator(secret, body);
    expect(response.status).toBe(400);
    expect(PublicErrorSchema.parse(await response.json()).code).toBe("invalid_request");
  }
  await capacity().reserveContainer(turn());
  expect(await (await operator(secret)).json()).toEqual({ enabled: false });
  const logs = JSON.stringify(spies.map(spy => spy.mock.calls));
  expect(logs).not.toContain(secret);
  expect(logs).not.toContain(wrong);
});

it("reserves the exact claimed Turn in the Workflow and stops new work while preserving reads and cleanup", async () => {
  const ref = { ownerId: "alice", threadId: crypto.randomUUID() };
  const thread = env.THREAD.getByName(ref.threadId);
  await thread.initialize({ ...ref, runtimeRelease: "0.2.1" });
  const { turnId, generation } = await thread.createTurn({ ...ref, harness: "codex", idempotencyKey: "k", text: "hi" });
  const params = { ...ref, turnId, generation };
  const id = `turn-${turnId}-g1`;
  await using instance = await introspectWorkflowInstance(env.TURN_WORKFLOW, id);
  await instance.modify(mockSandbox);
  await env.TURN_WORKFLOW.create({ id, params });
  await instance.waitForStatus("complete");
  const receipt = { ...params, reservationId: id };
  expect(await instance.waitForStepResult({ name: "reserve-capacity" })).toEqual(receipt);
  expect(await instance.getOutput()).toEqual({ ...params, instanceId: id, runtimeRelease: "0.2.1" });
  const model = request(params);
  const prior = await capacity().reserveModel(model);
  expect(await (await operator(secret)).json()).toEqual({ enabled: false });
  await evictDurableObject(capacity());
  expect(await capacity().reserveContainer(params)).toEqual(receipt);
  expect(await capacity().reserveModel(model)).toEqual(prior);
  await expect(Promise.resolve(capacity().reserveContainer(turn("bob")))).rejects.toThrow("execution_disabled");
  await expect(Promise.resolve(capacity().reserveModel(request(params, 1)))).rejects.toThrow("execution_disabled");
  expect((await thread.listMessages(params)).messages[0].status).toBe("running");
  expect((await thread.cancelTurn(params)).status).toBe("cancelling");
  expect(await capacity().settleModel({ ...model, actualMicroUsd: 1 })).toMatchObject({ userMicroUsd: 1 });
  expect(await capacity().releaseContainer(receipt)).toEqual({ activeContainers: 0 });
  expect(await (await operator(secret, { enabled: true })).json()).toEqual({ enabled: true });
  await capacity().reserveContainer(turn());
});

it("admits the exact trial cost boundary once across racing claims", async () => {
  const input = turn();
  await capacity().reserveContainer(input);
  const hold = request(input, 218_997_645);
  await capacity().claimModel(hold, true);
  await expect(Promise.resolve(capacity().claimModel(request(input,2356), true)))
    .rejects.toThrow("budget_exhausted");
  await capacity().settleModel({ ...hold, actualMicroUsd: 218_997_644 });
  await capacity().assertEnabled(true);
  const bob = turn("bob");
  await capacity().reserveContainer(bob);
  const results = await Promise.allSettled([input,bob].map(t => capacity().claimModel(request(t,2356),true)));
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  await expect(Promise.resolve(capacity().assertEnabled(true))).rejects.toThrow("budget_exhausted");
  await expect(Promise.resolve(capacity().reserveModel(request(input,1)))).rejects.toThrow("budget_exhausted");
});

it("admits trial claims past the old 32-call cap and stops at 320000 across evictions", async () => {
  const input = turn();
  await capacity().reserveContainer(input);
  await trialBalance(capacity(), input, 319998, 50_000_001);
  await evictDurableObject(capacity());
  for (const amount of [50_000_011, 50_000_021]) {
    const call = request(input,2356);
    await capacity().claimModel(call,true);
    expect(await capacity().settleModel({ ...call, actualMicroUsd: 10 })).toMatchObject({
      userMicroUsd: amount, globalMicroUsd: amount,
    });
  }
  await expect(Promise.resolve(capacity().claimModel(request(input,2356),true)))
    .rejects.toThrow("budget_exhausted");
});

it("keeps the eight-call fallback with a mismatched monetary ledger", async () => {
  const input = turn();
  await capacity().reserveContainer(input);
  await capacity().claimModel(request(input, 2356), true);
  await runInDurableObject(capacity(), (_, { storage: { sql } }) => {
    sql.exec("UPDATE budgets SET micro_usd=1 WHERE owner_id=''");
  });
  for (let i=0; i<7; i++) await capacity().claimModel(request(input,2356),true);
  await expect(Promise.resolve(capacity().assertEnabled(true))).rejects.toThrow("budget_exhausted");
});

const usage = { input: 20, cached: 9, cacheWrite: 3, output: 2 };
const modelCall = (ref: ReturnType<typeof turn>) => ({
  ...ref, requestId: crypto.randomUUID(), model: "gpt-6.2-sol" as const,
  estimatedInput: 500, scope: { rootThreadId: ref.threadId, rootTurnId: ref.turnId },
});

it("retains uncertain calls across stop, replay and UTC midnight, then reconciles both ledgers once", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-31T23:59:59Z"));
  const input = turn(), call = modelCall(input);
  const receipt = await capacity().reserveContainer(input);
  const permit = await capacity().claimUsage(call);
  expect(permit).toMatchObject({ output: 4096, reused: false });
  expect(await capacity().claimUsage(call)).toEqual({ ...permit, reused: true });
  await expect(Promise.resolve(capacity().claimUsage({ ...call, estimatedInput: 501 })))
    .rejects.toThrow("idempotency_conflict");
  const read = () => capacity().taskUsage(input);
  expect(await read()).toMatchObject({ pending: 4596, consumed: 0, estimated: 0, heldMicroUsd: 368640 });
  await capacity().closeReservation(receipt);
  await capacity().setExecutionEnabled(false);
  vi.setSystemTime(new Date("2027-01-01T00:00:01Z"));
  await capacity().recordUsage({ ...call, usage: null });
  expect(await read()).toMatchObject({
    pending: 0, estimated: 4596, consumed: 4596, remaining: 2_000_000 - 4596, heldMicroUsd: 368640,
  });
  await expect(Promise.resolve(capacity().recordUsage({ ...call, usage, ownerId: "bob" })))
    .rejects.toThrow("stale_generation");
  await expect(Promise.resolve(capacity().settleModel({ ...call, actualMicroUsd: 0 })))
    .rejects.toThrow("invalid_request");
  await Promise.all([1, 2].map(() => capacity().recordUsage({ ...call, usage })));
  await capacity().recordUsage({ ...call, usage: null });
  await expect(Promise.resolve(capacity().recordUsage({ ...call, usage: { ...usage, output: 3 } })))
    .rejects.toThrow("idempotency_conflict");
  expect(await read()).toMatchObject({
    requests: 1, ordinary: 8, cached: 9, cacheWrite: 3, output: 2, pending: 0, estimated: 0,
    consumed: 15, remaining: 1_999_985, microUsd: 45, heldMicroUsd: 0,
  });
  await runInDurableObject(capacity(), (_, ctx) => {
    const sql = ctx.storage.sql;
    expect(sql.exec("SELECT day,micro_usd FROM budgets WHERE owner_id='alice'").one())
      .toEqual({ day: "2026-12-31", micro_usd: 45 });
    for (const table of ["token_holds", "token_estimates", "token_receipts"])
      expect(sql.exec("SELECT count(*) AS n FROM " + table).one().n).toBe(1);
  });
  expect(await capacity().taskUsage({ ...input, ownerId: "bob" })).toMatchObject({ requests: 0 });
  expect(await capacity().taskUsage({ ...input, threadId: "else" })).toMatchObject({ requests: 0 });
  await capacity().setExecutionEnabled(true);
  const next = turn();
  await capacity().reserveContainer(next);
  expect(await capacity().reserveModel(request(next))).toMatchObject({ day: "2027-01-01" });
  await abortAllDurableObjects();
  expect(await read()).toMatchObject({ consumed: 15 });
});

it("shares one root between siblings, bounds implicit output, distinguishes busy from exhaustion", async () => {
  const root = turn();
  await capacity().reserveContainer(root);
  for (let i = 0; i < 14; i++) {
    const call = modelCall(root);
    await capacity().claimUsage(call);
    await capacity().recordUsage({ ...call, usage: { input: 131072, output: 4096, cached: 0, cacheWrite: 0 } });
  }
  const children = await Promise.all(["A", "B"].map(async nodeId => {
    const child = { ...turn(), threadId: "node-" + crypto.randomUUID() };
    await capacity().reserveContainer(child);
    return { ...modelCall(child), estimatedInput: 107500,
      scope: { ...modelCall(root).scope, node: { nodeId, version: 2 } } };
  }));
  const race = await Promise.allSettled(children.map(c => capacity().claimUsage(c)));
  const winner = race.findIndex(r => r.status === "fulfilled");
  expect(race[winner]).toMatchObject({ value: { output: 148 } });
  expect(race[1 - winner]).toMatchObject({ status: "rejected" });
  expect((race[1 - winner] as PromiseRejectedResult).reason.message).toContain("model_token_budget_busy");
  expect(await capacity().taskUsage(root)).toMatchObject({ remaining: 0, pending: 107648,
    nodes: [{ nodeId: children[winner].scope.node.nodeId, version: 2, pending: 107648 }] });
  await capacity().recordUsage({ ...children[winner], usage: null });
  await expect(Promise.resolve(capacity().claimUsage(children[1 - winner])))
    .rejects.toThrow("model_token_budget_exhausted");
  await capacity().recordUsage({ ...children[winner], usage });
  expect(await capacity().taskUsage(root)).toMatchObject({ remaining: 107633,
    nodes: [{ consumed: 15, pending: 0, requests: 1 }] });
  expect(await capacity().claimUsage(children[1 - winner])).toMatchObject({ output: 133 });
});

it("reports remaining physical trial permits atomically across replay and eviction", async () => {
  const input = turn();
  await capacity().reserveContainer(input);
  const claim = () => ({ ...modelCall(input), model: "gpt-oss-20b" as const });
  await trialBalance(capacity(), input, 29997, 30_000, 29997);
  const first = claim();
  expect(await capacity().claimUsage(first)).toMatchObject({ reused: false, remainingTrialCalls: 2 });
  expect(await capacity().claimUsage(first)).toMatchObject({ reused: true });
  await evictDurableObject(capacity());
  const permits = await Promise.all([capacity().claimUsage(claim()), capacity().claimUsage(claim())]);
  expect(permits).toEqual(expect.arrayContaining([
    expect.objectContaining({ remainingTrialCalls: 1 }),
    expect.objectContaining({ remainingTrialCalls: 0 }),
  ]));
  await expect(Promise.resolve(capacity().claimUsage(claim()))).rejects.toThrow("trial_segment_exhausted");
});

it("honours node sublimits including the first permit, uncertain holds and sibling isolation", async () => {
  const root = turn();
  const child = { ...turn(), threadId: "node-" + crypto.randomUUID() };
  await capacity().reserveContainer(child);
  const call = (nodeId = "build") => ({
    ...modelCall(child), model: "gpt-oss-20b" as const,
    scope: { ...modelCall(root).scope, node: { nodeId, version: 1, tokenLimit: 620 } },
  });
  const first = call();
  expect(await capacity().claimUsage(first)).toMatchObject({ output: 120 });
  await expect(Promise.resolve(capacity().claimUsage(call()))).rejects.toThrow("model_token_budget_busy");
  await capacity().recordUsage({ ...first, usage: null });
  await expect(Promise.resolve(capacity().claimUsage(call()))).rejects.toThrow("model_token_budget_exhausted");
  expect(await capacity().claimUsage(call("other"))).toMatchObject({ output: 120 });
  expect(await capacity().taskUsage(root)).toMatchObject({ consumed: 620, pending: 620 });
});

it("backfills v5 trial charges and physical counters before admitting more than 32 calls", async () => {
  const input = turn();
  const { reservationId } = await capacity().reserveContainer(input);
  await runInDurableObject(capacity(), (_, { storage: { sql } }) => {
    sql.exec(`DROP TRIGGER IF EXISTS trial_add;
      DROP TRIGGER IF EXISTS trial_remove;
      DROP TRIGGER IF EXISTS trial_immutable;
      DROP TRIGGER IF EXISTS model_hold;
      DROP TRIGGER IF EXISTS model_remove;
      DROP TRIGGER IF EXISTS model_charge;
      DROP TABLE IF EXISTS trial_days;
      DROP TABLE IF EXISTS trial_segments;
      DELETE FROM _schema_migrations WHERE version>=6`);
    const day = new Date().toISOString().slice(0, 10);
    for (let i=0; i<32; i++) {
      sql.exec("INSERT INTO trial_calls VALUES(?,?)", day, input.turnId);
      sql.exec("INSERT INTO model_reservations VALUES(?,?,?,2356,?)",
        "old-" + i, reservationId, day, i === 0 ? null : 100);
    }
    for (const who of ["",input.ownerId]) sql.exec("INSERT INTO budgets VALUES(?,?,5456)", day, who);
  });
  await evictDurableObject(capacity());
  const call = await capacity().claimUsage({ ...modelCall(input), model: "gpt-oss-20b" });
  expect(call).toMatchObject({ remainingTrialCalls: 29967 });
  await runInDurableObject(capacity(), (_, { storage: { sql } }) => {
    expect(sql.exec("SELECT calls,total,requests FROM trial_days").one()).toEqual({
      calls: 33, total: 7812, requests: 33,
    });
  });
});
