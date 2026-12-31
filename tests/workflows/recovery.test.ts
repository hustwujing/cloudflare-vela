import { introspectWorkflowInstance, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { fixture } from "../sandbox/fixture";
import { TurnWorkflow } from "../../src/workflows/turn-workflow";
import { env, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";

it.each(["timeout", "loss", "cancel"])("recovers %s and retries cleanup only after stop", async (reason) => {
  const f = await fixture();
  const ready = await f.ready();
  await f.stub.submitExecution(ready);
  if (reason === "timeout")
    await runInDurableObject(f.thread, (_, ctx) => {
      ctx.storage.sql.exec("UPDATE turns SET deadline=1");
    });
  if (reason === "loss") f.container.running = false;
  if (reason === "cancel") await f.thread.cancelTurn(ready);
  f.container.destroy = async () => {
    throw Error("busy");
  };
  await f.thread.recoverTurn();
  expect((await f.thread.listMessages(ready)).messages[0].status).toBe(
    reason === "cancel" ? "cancelled" : "failed",
  );
  if (reason !== "loss") {
    await expect(Promise.resolve(f.thread.cleanupTurn(ready))).rejects.toThrow();
    await f.capacity.assertReserved(ready);
  }
  f.container.destroy = async () => {
    f.container.running = false;
  };
  await f.thread.cleanupTurn(ready);
  await expect(Promise.resolve(f.capacity.assertReserved(ready))).rejects.toThrow();
});
it("never replays uncertain acceptance", async () => {
  const f = await fixture();
  const ready = await f.ready();
  let posts = 0;
  f.container.getTcpPort = () => ({
    fetch: async () => {
      posts++;
      throw Error("lost");
    },
  });
  for (let i = 0; i < 2; i++) await expect(Promise.resolve(f.stub.submitExecution(ready))).rejects.toThrow();
  expect(posts).toBe(1);
});

it.each(["timeout", "disabled"])(
  "clears the active pointer after %s even without another workflow notification",
  async (reason) => {
    const f = await fixture();
    const claim = f.input;
    const next = await f.thread.createTurn({ ...claim, text: "next", idempotencyKey: "next" });
    if (reason === "disabled") {
      await runInDurableObject(f.capacity, (_, ctx) => {
        ctx.storage.sql.exec("DELETE FROM container_reservations");
      });
      await f.capacity.setExecutionEnabled(false);
    }
    let waits = 0;
    const step = {
      async do(_name: string, fn: () => Promise<unknown>) {
        return fn();
      },
      async waitForEvent() {
        waits++;
        await f.thread.appendRuntimeEvents({
          ...claim,
          executionId: claim.instanceId,
          sandboxGeneration: 1,
          bootId: "boot",
          events: [{ sourceSequence: 1, event: { type: "execution_terminal", status: "cancelled" } }],
        });
        throw Error("timeout");
      },
    } as unknown as WorkflowStep;
    const workflow = {
      ctx: {
        exports: {
          ThreadDO: { getByName: () => f.thread },
          SandboxDO: { getByName: () => f.stub },
          CapacityDO: { getByName: () => f.capacity },
        },
      },
    } as unknown as TurnWorkflow;
    await TurnWorkflow.prototype.run.call(
      workflow,
      { payload: claim, instanceId: claim.instanceId } as WorkflowEvent<typeof claim>,
      step,
    );
    expect(waits).toBe(reason === "timeout" ? 1 : 0);
    expect((await f.thread.listMessages(claim)).messages[0].status).toBe(
      reason === "timeout" ? "cancelled" : "failed",
    );
    expect((await f.thread.getThread(claim)).activeTurnId).toBe(next.turnId);
  },
);

it("survives snapshot creation before SQLite receipt and retries one durable result", async () => {
  const f = await fixture();
  const ready = await f.ready();
  await runInDurableObject(f.stub, (_, ctx) => {
    ctx.storage.sql.exec(
      "CREATE TRIGGER lose_receipt BEFORE INSERT ON pending_snapshots BEGIN SELECT RAISE(ABORT,'lost receipt'); END",
    );
  });
  await expect(Promise.resolve(f.stub.createSnapshot(ready))).rejects.toThrow("lost receipt");
  await runInDurableObject(f.stub, (_, ctx) => {
    ctx.storage.sql.exec("DROP TRIGGER lose_receipt");
  });
  expect(await f.stub.createSnapshot(ready)).toEqual(await f.stub.createSnapshot(ready));
  expect(f.calls.filter((c) => c === "snapshot")).toHaveLength(2);
  expect(
    await runInDurableObject(f.stub, (_, ctx) =>
      ctx.storage.sql.exec("SELECT * FROM snapshot_history").toArray(),
    ),
  ).toHaveLength(0);
});

async function activated() {
  const f = await fixture();
  const { threadId, ownerId } = f.input;
  const { turnId, generation } = await f.thread.createTurn({
    threadId,
    ownerId,
    harness: "codex",
    idempotencyKey: "next",
    text: "next",
  });
  await f.thread.commitTurnTerminal(f.input);
  await f.thread.cleanupTurn(f.input);
  return {
    thread: f.thread,
    claim: { threadId, ownerId, turnId, generation, instanceId: "turn-" + turnId + "-g1" },
  };
}

it("uses a single activation deadline even if claim takes 29 minutes", async () => {
  const { thread, claim } = await activated();
  const deadline = await runInDurableObject(thread, (_, ctx) => {
    const sql = ctx.storage.sql;
    const { duration } = sql
      .exec("SELECT deadline-activated_at AS duration FROM turns WHERE status='active'")
      .one();
    expect(duration).toBe(1800000);
    sql.exec(
      "UPDATE turns SET activated_at=activated_at-1740000,deadline=deadline-1740000 WHERE status='active'",
    );
    return sql.exec("SELECT deadline FROM turns WHERE status='active'").one().deadline;
  });
  await thread.beginWorkflow(claim);
  expect((await thread.readTerminal(claim)).deadline).toBe(deadline);
});

it("rejects an expired claim before the alarm runs", async () => {
  const { thread, claim } = await activated();
  await runInDurableObject(thread, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE turns SET deadline=1 WHERE status='active'");
  });
  await expect(Promise.resolve(thread.beginWorkflow(claim))).rejects.toThrow("stale_generation");
  expect((await thread.listMessages(claim)).messages.at(-1)?.status).toBe("active");
  await thread.recoverTurn();
  expect((await thread.readTerminal(claim)).status).toBe("failed");
});

it.each(["running", "terminated"])(
  "preserves a concurrent claim during a stale %s Workflow status read",
  async (status) => {
    const { thread, claim } = await activated();
    await runInDurableObject(thread, async (instance, ctx) => {
      ctx.storage.sql.exec(
        "UPDATE workflow_dispatches SET status='dispatched' WHERE turn_id=?",
        claim.turnId,
      );
      Object.defineProperty(ctx.exports, "TurnWorkflow", {
        configurable: true,
        value: {
          get: async () => ({
            status: async () => {
              instance.beginWorkflow(claim);
              return { status };
            },
          }),
        },
      });
      try {
        await instance.recoverTurn();
      } finally {
        Reflect.deleteProperty(ctx.exports, "TurnWorkflow");
      }
    });
    expect((await thread.listMessages(claim)).messages.at(-1)?.status).toBe("running");
  },
);

it("bounds dispatch backoff and its alarm by the activation deadline", async () => {
  const { thread } = await activated();
  await runInDurableObject(thread, async (instance, ctx) => {
    const deadline = Date.now() + 15000;
    ctx.storage.sql.exec("UPDATE turns SET deadline=? WHERE status='active'", deadline);
    ctx.storage.sql.exec("UPDATE workflow_dispatches SET attempts=8 WHERE status='pending'");
    Object.defineProperty(ctx.exports, "TurnWorkflow", {
      configurable: true,
      value: {
        create: async () => {
          throw Error("lost");
        },
      },
    });
    try {
      await instance.alarm();
    } finally {
      Reflect.deleteProperty(ctx.exports, "TurnWorkflow");
    }
    expect(
      ctx.storage.sql.exec("SELECT next_attempt_at FROM workflow_dispatches WHERE status='pending'").one()
        .next_attempt_at,
    ).toBe(deadline);
    expect(await ctx.storage.getAlarm()).toBe(deadline);
  });
});

it.each(["stale_generation", "transient", "execution_lost", "internal_error"])("preserves workflow cleanup and retries only transient collection errors (%s)", async code => {
  const target = code === "execution_lost" ? "collect-outputs" : "capture-workspace";
  const { NonRetryableError } = await import("cloudflare:workflows");
  const f = await fixture();
  const calls: string[] = [];
  const step = {
    async do(name: string, ...args: unknown[]) {
      calls.push(name);
      if (name === "collect-outputs" && target !== name) return [];
      const run = args.at(-1) as () => Promise<unknown>;
      try { return await run(); }
      catch (error) {
        if (name !== target || error instanceof NonRetryableError) throw error;
        calls.push("retry");
        return run();
      }
    },
    async waitForEvent() {
      await f.thread.appendRuntimeEvents({
        ...f.input, executionId: f.input.instanceId, sandboxGeneration: 1, bootId: "boot",
        events: [{ sourceSequence: 1, event: { type: "execution_terminal", status: "succeeded" } }],
      });
    },
  } as unknown as WorkflowStep;
  const sandbox = new Proxy(f.stub, { get(target, key) {
    const method = code === "execution_lost" ? "collectOutputs" : "createSnapshot";
    return key === method ? async () => { throw Error(code); } : Reflect.get(target, key);
  } });
  const workflow = { ctx: { exports: {
    ThreadDO: { getByName: () => f.thread }, SandboxDO: { getByName: () => sandbox },
  } } } as unknown as TurnWorkflow;
  await TurnWorkflow.prototype.run.call(workflow,
    { payload: f.input, instanceId: f.input.instanceId } as WorkflowEvent<typeof f.input>, step);
  expect(calls).toContain(target);
  const failure = (await f.thread.listMessages(f.input)).messages[0].failure;
  if (code === "execution_lost") {
    expect(failure).toMatchObject({ code, phase: "reconciliation", retryClass: "reconcile", retryable: false });
    expect(calls).not.toContain("capture-workspace");
    expect(f.submissions).toHaveLength(1);
  }
  if (code === "internal_error" || code === "transient") expect(failure?.code).toBe("collection_failed");
  expect(calls.includes("retry")).toBe(code === "transient");
  expect(calls.slice(-2)).toEqual(["commit-failure", "cleanup"]);
});

it.each(["reserve-capacity", "resolve-sandbox", "start-sandbox", "wait-sandbox-ready", "submit-execution"])(
  "stops once and releases the lease when cancelled at %s", async target => {
    const { NonRetryableError } = await import("cloudflare:workflows");
    const f = await fixture();
    const calls: string[] = [];
    const step = {
      async do(name: string, ...args: unknown[]) {
        const run = args.at(-1) as () => Promise<unknown>;
        calls.push(name);
        if (name === target) await f.thread.cancelTurn(f.input);
        try { return await run(); }
        catch (error) {
          if (error instanceof NonRetryableError) throw error;
          calls.push(name);
          return run();
        }
      },
    } as unknown as WorkflowStep;
    const workflow = { ctx: { exports: {
      ThreadDO: { getByName: () => f.thread }, SandboxDO: { getByName: () => f.stub },
    } } } as unknown as TurnWorkflow;
    await TurnWorkflow.prototype.run.call(workflow,
      { payload: f.input, instanceId: f.input.instanceId } as WorkflowEvent<typeof f.input>, step);
    expect(calls.slice(calls.indexOf(target))).toEqual([target, "commit-failure", "cleanup"]);
    expect(f.starts.length).toBe(["wait-sandbox-ready", "submit-execution"].includes(target) ? 1 : 0);
    expect(f.submissions).toHaveLength(0);
    expect(f.container.running).toBe(false);
    expect((await f.thread.readTerminal(f.input)).status).toBe("cancelled");
    await expect(Promise.resolve(f.capacity.assertReserved(f.input))).rejects.toThrow("stale_generation");
  },
);

it.each(["execution_disabled", "forbidden", "budget_exhausted", "execution_unconfirmed", "transient"])(
  "only retries transient submission errors (%s) and commits before cleanup", async code => {
    const { NonRetryableError } = await import("cloudflare:workflows");
    const f = await fixture();
    let attempts = 0;
    const sandbox = new Proxy(f.stub, { get(target, key) {
      return key === "submitExecution" ? async () => { attempts++; throw Error(code); } : Reflect.get(target, key);
    } });
    const step = {
      async do(_name: string, ...args: unknown[]) {
        const run = args.at(-1) as () => Promise<unknown>;
        try { return await run(); }
        catch (error) {
          if (error instanceof NonRetryableError) throw error;
          return run();
        }
      },
    } as unknown as WorkflowStep;
    const workflow = { ctx: { exports: {
      ThreadDO: { getByName: () => f.thread }, SandboxDO: { getByName: () => sandbox },
    } } } as unknown as TurnWorkflow;
    await TurnWorkflow.prototype.run.call(workflow,
      { payload: f.input, instanceId: f.input.instanceId } as WorkflowEvent<typeof f.input>, step);
    expect(attempts).toBe(code === "transient" ? 2 : 1);
    if (code === "execution_unconfirmed") {
      expect((await f.thread.listMessages(f.input)).messages[0].failure)
        .toMatchObject({ code, retryClass: "reconcile", sideEffectState: "unknown" });
    }
    expect((await f.thread.readTerminal(f.input)).status).toBe("failed");
    expect(f.container.running).toBe(false);
    await expect(Promise.resolve(f.capacity.assertReserved(f.input))).rejects.toThrow("stale_generation");
  },
);


// Replay cached successful receipts, then use the real Workflow engine,
// SandboxDO and cleanup path for the step that races cancellation.
it.each([false, true])("commits after a stale Workflow step (already started=%s)", async started => {
  const { TURN_WORKFLOW } = env as { TURN_WORKFLOW: Workflow };
  const f = await fixture();
  const { threadId, turnId, ownerId, generation, instanceId, runtimeRelease, reservationId } = f.input;
  const params = { threadId, turnId, ownerId, generation };
  const plan = await f.stub.ensureRunning(f.input);
  if (started) await f.stub.startRequested(plan);
  await f.thread.cancelTurn(params);
  await using instance = await introspectWorkflowInstance(TURN_WORKFLOW, instanceId);
  await instance.modify(async m => {
    await m.mockStepResult({ name: "claim-turn" }, { ...params, instanceId, runtimeRelease });
    await m.mockStepResult({ name: "reserve-capacity" }, { ...params, reservationId });
    await m.mockStepResult({ name: "resolve-sandbox" }, plan);
    if (started) await m.mockStepResult({ name: "start-sandbox" }, plan);
  });
  await TURN_WORKFLOW.create({ id: instanceId, params });
  await instance.waitForStatus("complete");
  expect(await instance.waitForStepResult({ name: "commit-failure" })).toMatchObject({ status: "cancelled" });
  expect(f.starts).toHaveLength(started ? 1 : 0);
  expect(f.container.running).toBe(false);
  expect(f.submissions).toHaveLength(0);
  await expect(Promise.resolve(f.capacity.assertReserved(f.input))).rejects.toThrow("stale_generation");
});
