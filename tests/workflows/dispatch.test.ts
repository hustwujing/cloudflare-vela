/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { mockSandbox } from "../workflows/mock-sandbox";
import { reset, evictDurableObject, introspectWorkflow, introspectWorkflowInstance, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it } from "vitest";
import type { ThreadDO } from "../../src/index";

const { THREAD, TURN_WORKFLOW } = env as {
  THREAD: DurableObjectNamespace<ThreadDO>; TURN_WORKFLOW: Workflow;
};

// A watchdog survives dispatch and can otherwise fire in a later test.
afterEach(async()=>{await reset();});

// The Vitest pool pins an older Miniflare without Workflow loopback exports.
// Install its real Workflow binding on the same export for the duration of this alarm.
async function runAlarm(stub: DurableObjectStub<ThreadDO>, workflow: Pick<Workflow, "create"> = TURN_WORKFLOW) {
  return runInDurableObject(stub, async (instance, { storage, exports }) => {
    if (await storage.getAlarm() === null) return false;
    await storage.deleteAlarm();
    const original = Object.getOwnPropertyDescriptor(exports, "TurnWorkflow");
    Object.defineProperty(exports, "TurnWorkflow", { value: workflow, configurable: true });
    try {
      await instance.alarm();
      return true;
    } finally {
      if (original) Object.defineProperty(exports, "TurnWorkflow", original);
      else Reflect.deleteProperty(exports, "TurnWorkflow");
    }
  });
}

async function fixture() {
  const ref = { ownerId: crypto.randomUUID(), threadId: crypto.randomUUID() };
  const stub = THREAD.getByName(ref.threadId);
  await stub.initialize({ ...ref, runtimeRelease: "0.2.1" });
  const submit = (idempotencyKey: string) => stub.createTurn({
    ...ref, text: "sensitive user prompt", harness: "codex", idempotencyKey,
  });
  const { turnId, generation } = await submit("first");
  const params = { ...ref, turnId, generation };
  const id = `turn-${turnId}-g1`;
  const inspect = () => runInDurableObject(stub, async (_, { storage }) => ({
    alarm: await storage.getAlarm(),
    ...storage.sql.exec("SELECT * FROM workflow_dispatches WHERE turn_id = ?", turnId).one(),
  }));
  const due = () => runInDurableObject(stub, (_, { storage }) => {
    storage.sql.exec("UPDATE workflow_dispatches SET next_attempt_at = 0 WHERE turn_id = ?", turnId);
  });
  return { stub, params, id, submit, inspect, due };
}

it("commits an alarm with the active Turn and re-arms it on FIFO promotion", async () => {
  const { stub, params, id, submit, inspect } = await fixture();
  await evictDurableObject(stub);
  expect(await inspect()).toMatchObject({ workflow_id: id, status: "pending", alarm: expect.any(Number) });
  const next = await submit("second");
  await runInDurableObject(stub, (_, ctx) => ctx.storage.deleteAlarm());
  await stub.cancelTurn(params);
  expect(await inspect()).toMatchObject({ status: "cancelled", alarm: expect.any(Number) });
  const ready = await runInDurableObject(stub, (_, ctx) =>
    ctx.storage.sql.exec("SELECT workflow_id FROM workflow_dispatches WHERE status = 'pending'").toArray());
  expect(ready).toEqual([{ workflow_id: `turn-${next.turnId}-g1` }]);
});

it.each(["running", "cancelling"])("reconciles a lost dispatch acknowledgement while %s", async status => {
  const { stub, params, id, inspect, due } = await fixture();
  await using workflows = await introspectWorkflow(TURN_WORKFLOW);
  await using target = await introspectWorkflowInstance(TURN_WORKFLOW, id);
  await target.modify(mockSandbox);
  await runInDurableObject(stub, (_, { storage }) => {
    storage.sql.exec(`CREATE TRIGGER lose_ack BEFORE UPDATE OF status ON workflow_dispatches
      WHEN NEW.status = 'dispatched' BEGIN SELECT RAISE(ABORT, 'lost acknowledgement'); END`);
  });
  await expect(runAlarm(stub)).rejects.toThrow("lost acknowledgement");
  const instances = await workflows.get();
  expect(instances).toHaveLength(1);
  const [instance] = instances;
  await instance.waitForStatus("complete");
  const claim = { ...params, instanceId: id, runtimeRelease: "0.2.1" };
  expect(await instance.waitForStepResult({ name: "claim-turn" })).toEqual(claim);
  expect(await instance.getOutput()).toEqual(claim);
  expect(await inspect()).toMatchObject({ status: "pending", alarm: expect.any(Number) });
  await runInDurableObject(stub, (_, { storage }) => { storage.sql.exec("DROP TRIGGER lose_ack"); });
  if (status === "cancelling") {
    expect((await stub.cancelTurn(params)).status).toBe("cancelling");
    expect(await inspect()).toMatchObject({ workflow_id: id, status: "dispatched", next_attempt_at: 0 });
  }
  await evictDurableObject(stub);
  if (status === "running") await due();
  expect(await runAlarm(stub)).toBe(true);
  expect(await inspect()).toMatchObject({ workflow_id: id, status: status==="running"?"dispatched":"finished", alarm: expect.any(Number) });
  expect(await workflows.get()).toHaveLength(1);
  expect(await stub.getThread(params)).toMatchObject({
    activeTurnId: status==="running"?params.turnId:null, eventId: status === "running" ? 3 : 5,
  });
  if (status === "cancelling") {
    await expect(Promise.resolve(stub.beginWorkflow(claim))).rejects.toThrow("stale_generation");
  }
  expect((await stub.listMessages(params)).messages[0].status).toBe(status==="running"?"running":"cancelled");
});

it("retains the original ID and bounds exponential backoff after ambiguous create failures", async () => {
  const { stub, params, id, inspect, due } = await fixture();
  const requests: unknown[] = [];
  for (const delay of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
    await due();
    const before = Date.now();
    await runAlarm(stub, {
      async create(request) {
        requests.push(request);
        throw new Error("connection closed");
      },
    });
    const row = await inspect();
    expect(row).toMatchObject({ status: "pending", next_attempt_at: row.alarm });
    expect(row.alarm).toBeGreaterThanOrEqual(before + delay);
    expect(row.alarm).toBeLessThanOrEqual(Date.now() + delay);
    expect(requests).toEqual([{ id, params }]);
    requests.length = 0;
    // An early wakeup must keep the due time and avoid another create.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await inspect()).toEqual(row);
  }
});

it("acknowledges the hosted duplicate error and lets that instance claim", async () => {
  const { stub, id, params, inspect } = await fixture();
  await runAlarm(stub, {
    async create() { throw new Error("Workflow already exists (instance.already_exists)"); },
  });
  expect(await inspect()).toMatchObject({ workflow_id: id, status: "dispatched", alarm: expect.any(Number) });
  expect(await stub.beginWorkflow({ ...params, instanceId: id })).toEqual({
    ...params, instanceId: id, runtimeRelease: "0.2.1",
  });
});

it("does not erase the next alarm when cancellation wins during create", async () => {
  const { stub, params, submit, inspect } = await fixture();
  const next = await submit("second");
  await runAlarm(stub, {
    async create() {
      await THREAD.getByName(params.threadId).cancelTurn(params);
      throw new Error("(instance.already_exists)");
    },
  });
  expect(await inspect()).toMatchObject({ status: "cancelled", alarm: expect.any(Number) });
  expect((await stub.getThread(params)).activeTurnId).toBe(next.turnId);
});

it("never creates a replacement from a noncanonical dispatch ID", async () => {
  const { stub, inspect } = await fixture();
  await runInDurableObject(stub, (_, { storage }) => {
    storage.sql.exec("UPDATE workflow_dispatches SET workflow_id = 'wrong-id'");
  });
  await using workflows = await introspectWorkflow(TURN_WORKFLOW);
  await runAlarm(stub);
  expect(await workflows.get()).toHaveLength(0);
  expect(await inspect()).toMatchObject({ status: "pending", attempts: 0 });
});

it("rolls back both the activation and alarm when the projection event fails", async () => {
  const { stub, params, submit } = await fixture();
  await stub.cancelTurn(params);
  await runInDurableObject(stub, async (_, { storage }) => {
    await storage.deleteAlarm();
    storage.sql.exec(`CREATE TRIGGER reject_projection BEFORE INSERT ON projection_outbox
      BEGIN SELECT RAISE(ABORT, 'projection failure'); END`);
  });
  await expect(Promise.resolve(submit("second"))).rejects.toThrow("projection failure");
  expect((await stub.getThread(params)).activeTurnId).toBeNull();
  expect(await runDurableObjectAlarm(stub)).toBe(false);
});

it("expires a lost dispatch, fences a late claim and promotes the queue", async () => {
  const { stub, params, id, submit } = await fixture();
  const next = await submit("second");
  await runInDurableObject(stub, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE turns SET activated_at=1, deadline=1 WHERE status='active'");
  });
  await runAlarm(stub, {
    async create() {
      throw Error("unavailable");
    },
  });
  expect((await stub.listMessages(params)).messages.map((m) => m.status)).toEqual(["failed", "active"]);
  expect((await stub.getThread(params)).activeTurnId).toBe(next.turnId);
  await expect(Promise.resolve(stub.beginWorkflow({ ...params, instanceId: id }))).rejects.toThrow(
    "stale_generation",
  );
});

it("stops waiting when the acknowledged Workflow errored before claim", async () => {
  const { stub, params } = await fixture();
  await runAlarm(stub, {
    async create() {
      throw Error("(instance.already_exists)");
    },
  });
  await runInDurableObject(stub, async (instance, ctx) => {
    Object.defineProperty(ctx.exports, "TurnWorkflow", {
      configurable: true,
      value: { get: async () => ({ status: async () => ({ status: "errored" }) }) },
    });
    try {
      await instance.recoverTurn();
    } finally {
      Reflect.deleteProperty(ctx.exports, "TurnWorkflow");
    }
  });
  expect((await stub.listMessages(params)).messages[0].status).toBe("failed");
});
