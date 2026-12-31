/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { mockSandbox } from "./mock-sandbox";
import { evictDurableObject, introspectWorkflowInstance, reset, runInDurableObject } from "cloudflare:test";
import { env, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { afterEach, expect, it } from "vitest";
import type { CapacityDO, ThreadDO } from "../../src/index";
import { TurnWorkflow } from "../../src/workflows/turn-workflow";

const { THREAD, CAPACITY } = env as {
  THREAD: DurableObjectNamespace<ThreadDO>;
  CAPACITY: DurableObjectNamespace<CapacityDO>;
};
const capacity = () => CAPACITY.getByName("global");
const ownerId = "alice";
const occupied = () => capacity().reserveContainer({
  ownerId, threadId: crypto.randomUUID(), turnId: crypto.randomUUID(), generation: 1,
});
const occupyPrimaries = (count: number) => Promise.all(Array.from({ length: count }, occupied));
async function setup(priority?: number) {
  const ref = { ownerId, threadId: crypto.randomUUID() };
  const stub = THREAD.getByName(ref.threadId);
  await stub.initialize({ ...ref, runtimeRelease: "0.1.0" });
  const input = { ...ref, text: "private", idempotencyKey: "first", harness: "codex" };
  const { turnId, generation } = priority === undefined ? await stub.createTurn(input)
    : await stub.createStandaloneTurn({ ...input, priority });
  const claim = { ...ref, turnId, generation, instanceId: "turn-" + turnId + "-g1" };
  return { stub, input, claim };
}
afterEach(reset);

it("runs independent chat and standalone claims concurrently, waits beyond retry exhaustion before the 21st starts", async () => {
  await occupyPrimaries(18);
  const [a, b, c] = await Promise.all([setup(), setup(3), setup()]);
  const [left, right] = await Promise.all([a.stub.admitWorkflow(a.claim), b.stub.admitWorkflow(b.claim)]);
  expect(left).toMatchObject(a.claim);
  expect(right).toMatchObject(b.claim);
  expect(await b.stub.admission(b.claim)).toEqual({ priority: 3, status: "running", position: null });
  await expect(Promise.resolve(b.stub.createStandaloneTurn({ ...b.input, priority: 2 }))).rejects
    .toThrow("idempotency_conflict");
  expect(await b.stub.admitWorkflow(b.claim)).toEqual(right);
  const second = await b.stub.createTurn({ ...b.input, idempotencyKey: "next" });
  expect(second.status).toBe("queued");
  let sleeps = 0;
  const step = {
    async do(name: string, fn: () => Promise<unknown>) {
      if (name === "read-terminal-0") return { done: true };
      if (["resolve-sandbox", "start-sandbox", "wait-sandbox-ready", "submit-execution"].includes(name)) return {};
      return fn();
    },
    async sleep() {
      expect(await c.stub.admission(c.claim)).toEqual({ status: "queued", priority: 1, position: 1 });
      if (++sleeps === 8) {
        await a.stub.commitTurnTerminal(a.claim);
        await a.stub.cleanupTurn(a.claim);
      }
      if (sleeps > 8) throw Error("did not resume");
    },
  } as unknown as WorkflowStep;
  const workflow = { ctx: { exports: { ThreadDO: THREAD, CapacityDO: CAPACITY } } } as unknown as TurnWorkflow;
  const result = await TurnWorkflow.prototype.run.call(workflow,
    { payload: c.claim, instanceId: c.claim.instanceId } as WorkflowEvent<typeof c.claim>, step);
  expect(result).toEqual({ ...c.claim, runtimeRelease: "0.1.0" });
  expect(sleeps).toBe(8);
  expect(await c.stub.admission(c.claim)).toMatchObject({ status: "running" });
  expect(await b.stub.admission(b.claim)).toMatchObject({ status: "running" });
});

it.each(["pause", "stop", "cancel"] as const)("fences a lost capacity ACK on %s and evicts the abandoned generation", async action => {
  const [a] = await occupyPrimaries(20);
  const { stub, claim } = await setup();
  expect(await stub.admitWorkflow(claim)).toBeNull();
  const deadline = await runInDurableObject(stub, (_, { storage }) =>
    Number(storage.sql.exec("SELECT deadline FROM turns").one().deadline));
  const ticket = { ...claim, priority: 1, deadline };
  await capacity().releaseContainer(a);
  // Grant raced the control operation. The Workflow has no local ACK.
  const receipt = await capacity().waitForContainer(ticket);
  expect(receipt).toBeTruthy();
  if (action === "cancel") await stub.cancelTurn(claim);
  else await stub.control(claim, { action }, action);
  await evictDurableObject(capacity());
  await expect(Promise.resolve(capacity().waitForContainer(ticket))).rejects.toThrow("stale_generation");
  await expect(Promise.resolve(stub.admitWorkflow(claim))).rejects.toThrow("stale_generation");
  if (action === "pause") {
    await stub.control(claim, { action: "resume" }, "resume");
    expect(await stub.admitWorkflow({ ...claim, generation: 2, instanceId: "turn-" + claim.turnId + "-g2" }))
      .toMatchObject({ generation: 2 });
  } else expect(await stub.admission(claim)).toMatchObject({ status: "idle" });
});

it("drops expired contention without dispatch, and rechecks trial cost before granting a waiting claim", async () => {
  const [a] = await occupyPrimaries(20);
  const { stub, claim } = await setup();
  expect(await stub.admitWorkflow(claim)).toBeNull();
  await runInDurableObject(stub, (_, { storage }) => { storage.sql.exec("UPDATE turns SET deadline=1"); });
  await stub.recoverTurn();
  await stub.cleanupTurn(claim);
  expect(await capacity().queuePosition(claim)).toBeNull();
  expect((await stub.listMessages(claim)).messages[0].status).toBe("failed");
  const b = await setup();
  await runInDurableObject(b.stub, instance => {
    const runtime = instance as unknown as {env: {VELA_MODEL_MODE: string}};
    runtime.env = { ...runtime.env, VELA_MODEL_MODE: "workers-ai" };
  });
  expect(await b.stub.admitWorkflow(b.claim)).toBeNull();
  await capacity().claimModel({ ...a, requestId: "pending", reservedMicroUsd: 219_000_000 }, true);
  await capacity().releaseContainer(a);
  await expect(Promise.resolve(b.stub.admitWorkflow(b.claim))).rejects.toThrow("trial_budget_exhausted");
  expect(await b.stub.admission(b.claim)).toMatchObject({ status: "idle", error: "trial_budget_exhausted" });
  expect(await capacity().queuePosition(b.claim)).toBeNull();
  expect((await b.stub.execution(b.claim)).nodes[0]).toMatchObject({
    state: "failed", error: "trial_budget_exhausted", activities: [],
  });
});

it("replays durable contention in a real local Workflow without starting the sandbox while queued", async () => {
  const { TURN_WORKFLOW } = env as { TURN_WORKFLOW: Workflow };
  const [a] = await occupyPrimaries(20);
  const { stub, claim } = await setup();
  const { instanceId: id, ...params } = claim;
  await using instance = await introspectWorkflowInstance(TURN_WORKFLOW, id);
  await instance.modify(mockSandbox);
  await TURN_WORKFLOW.create({ id, params });
  expect(await instance.waitForStepResult({ name: "claim-turn" })).toBeNull();
  expect(await stub.admission(params)).toEqual({ status: "queued", priority: 1, position: 1 });
  await capacity().releaseContainer(a);
  await instance.waitForStatus("complete");
  expect(await instance.getOutput()).toEqual({ ...claim, runtimeRelease: "0.1.0" });
  expect(await stub.admission(params)).toMatchObject({ status: "running" });
}, 20_000);

it("waits for an upgraded Workflow whose pre-migration claim was saved before the capacity step", async () => {
  const [a] = await occupyPrimaries(20);
  const { stub, claim } = await setup();
  const saved = await stub.beginWorkflow(claim);
  let submitted = false;
  const step = {
    async do(name: string, fn: () => Promise<unknown>) {
      if (name === "claim-turn") return saved;
      if (name === "read-terminal-0") return { done: true };
      if (name === "submit-execution") submitted = true;
      if (["resolve-sandbox", "start-sandbox", "wait-sandbox-ready", "submit-execution"].includes(name)) return {};
      return fn();
    },
    async sleep() {
      expect(await stub.admission(claim)).toMatchObject({ status: "queued", position: 1 });
      await capacity().releaseContainer(a);
    },
  } as unknown as WorkflowStep;
  const workflow = { ctx: { exports: { ThreadDO: THREAD, CapacityDO: CAPACITY } } } as unknown as TurnWorkflow;
  await TurnWorkflow.prototype.run.call(workflow,
    { payload: claim, instanceId: claim.instanceId } as WorkflowEvent<typeof claim>, step);
  expect(submitted).toBe(true);
  expect(await stub.admission(claim)).toMatchObject({ status: "running" });
});

it.each(["queued", "unacknowledged grant"])("abandons primary capacity (%s) before a pending DAG stop barrier", async state => {
  const slots = await Promise.all(Array.from({ length: 50 }, (_, i) => capacity().reserveContainer({
    ownerId: "other-" + i, threadId: crypto.randomUUID(), turnId: crypto.randomUUID(), generation: 1,
  })));
  const { stub, claim } = await setup(3);
  expect(await stub.admitWorkflow(claim)).toBeNull();
  await capacity().releaseContainer(slots[0]);
  const deadline = await runInDurableObject(stub, (_, { storage }) =>
    Number(storage.sql.exec("SELECT deadline FROM turns").one().deadline));
  if (state === "unacknowledged grant")
    expect(await capacity().waitForContainer({ ...claim, deadline, priority: 3 })).toBeTruthy();
  const bob = { ownerId: "bob", threadId: crypto.randomUUID(), turnId: crypto.randomUUID(),
    generation: 1, deadline, priority: 1 };
  expect(await capacity().waitForContainer(bob)).toBeNull();
  const result = await runInDurableObject(stub, async (thread, { exports }) => {
    const original = Object.getOwnPropertyDescriptor(exports, "DagDO");
    let admitted = false;
    Object.defineProperty(exports, "DagDO", { configurable: true, value: { getByName: () => ({
      participants: async () => [],
      barrier: async () => {
        admitted = !!(await capacity().waitForContainer(bob));
        return false;
      },
    }) } });
    try {
      const view = await thread.control(claim, { action: "stop" }, "stop");
      return { phase: view.phase, admitted };
    } finally {
      if (original) Object.defineProperty(exports, "DagDO", original);
      else Reflect.deleteProperty(exports, "DagDO");
    }
  });
  expect(result).toEqual({ phase: "stopping", admitted: true });
  expect(await capacity().queuePosition(claim)).toBeNull();
  await expect(Promise.resolve(stub.admitWorkflow(claim))).rejects.toThrow("stale_generation");
});

it("rotates a pre-upgrade waiting claim on pause and admits only the resumed generation after release", async () => {
  const [a] = await occupyPrimaries(20);
  const { stub, claim } = await setup();
  const saved = await stub.beginWorkflow(claim);
  expect(await stub.reserveWorkflow(saved)).toBeNull();
  expect((await stub.control(claim, { action: "pause" }, "pause")).phase).toBe("paused");
  await capacity().releaseContainer(a);
  expect(await capacity().queuePosition(claim)).toBeNull();
  await expect(Promise.resolve(stub.reserveWorkflow(saved))).rejects.toThrow("stale_generation");
  await stub.control(claim, { action: "resume" }, "resume");
  await expect(Promise.resolve(stub.reserveWorkflow(saved))).rejects.toThrow("stale_generation");
  const next = { ...claim, generation: 2, instanceId: "turn-" + claim.turnId + "-g2" };
  expect(await stub.admitWorkflow(next)).toMatchObject(next);
  expect(await stub.reserveWorkflow(next)).toMatchObject({ reservationId: next.instanceId });
});

it("rechecks a pre-upgrade claim when pause commits during the capacity RPC", async () => {
  const { stub, claim } = await setup();
  const saved = await stub.beginWorkflow(claim);
  const attempt = runInDurableObject(stub, async (thread, { exports }) => {
    const original = Object.getOwnPropertyDescriptor(exports, "CapacityDO");
    Object.defineProperty(exports, "CapacityDO", { configurable: true, value: { getByName: () => ({
      waitForContainer: async (input: Parameters<CapacityDO["waitForContainer"]>[0]) => {
        const grant = await capacity().waitForContainer(input);
        await thread.control(claim, { action: "pause" }, "during");
        return grant;
      },
      closeReservation: (input: Parameters<CapacityDO["closeReservation"]>[0]) => capacity().closeReservation(input),
    }) } });
    try {
      return await thread.reserveWorkflow(saved);
    } finally {
      if (original) Object.defineProperty(exports, "CapacityDO", original);
      else Reflect.deleteProperty(exports, "CapacityDO");
    }
  });
  await expect(attempt).rejects.toThrow("stale_generation");
  expect((await stub.controlState(claim)).phase).toBe("paused");
  await expect(Promise.resolve(capacity().assertReserved({ ...claim, reservationId: claim.instanceId })))
    .rejects.toThrow("stale_generation");
});
