/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { mockSandbox } from "../workflows/mock-sandbox";
import { evictDurableObject, introspectWorkflowInstance, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import type { ThreadDO } from "../../src/index";

const { THREAD, TURN_WORKFLOW } = env as {
  THREAD: DurableObjectNamespace<ThreadDO>; TURN_WORKFLOW: Workflow;
};

async function fixture() {
  const ref = { ownerId: crypto.randomUUID(), threadId: crypto.randomUUID() };
  const stub = THREAD.getByName(ref.threadId);
  await stub.initialize({ ...ref, runtimeRelease: "0.2.1" });
  const submit = (idempotencyKey: string) => stub.createTurn({
    ...ref, text: "sensitive user prompt", harness: "codex", idempotencyKey,
  });
  const { turnId, generation } = await submit("first");
  const params = { ...ref, turnId, generation };
  const input = { ...params, instanceId: `turn-${turnId}-g1` };
  return { stub, params, input, submit };
}

it("returns only the pinned release and identifiers and changes state once across claim retries", async () => {
  const { stub, input } = await fixture();
  const claim = { ...input, runtimeRelease: "0.2.1" };
  const extra = { ...input, text: "not a parameter" };
  expect(await stub.beginWorkflow(extra)).toEqual(claim);
  await evictDurableObject(stub);
  expect(await stub.beginWorkflow(input)).toEqual(claim);
  expect((await stub.listMessages(input)).messages[0].status).toBe("running");
  expect((await stub.getThread(input)).eventId).toBe(3);
  expect((await stub.cancelTurn(input)).status).toBe("cancelling");
  await expect(Promise.resolve(stub.beginWorkflow(input))).rejects.toThrow("stale_generation");
});

it("rejects a foreign owner, stale generation, wrong instance, queued Turn and mismatched dispatch", async () => {
  const { stub, input, submit } = await fixture();
  const next = await submit("next");
  const reject = (patch: Partial<typeof input>) =>
    expect(Promise.resolve(stub.beginWorkflow({ ...input, ...patch }))).rejects;
  await reject({ ownerId: crypto.randomUUID() }).toThrow("not_found");
  await reject({ generation: 2, instanceId: `turn-${input.turnId}-g2` }).toThrow("stale_generation");
  await reject({ instanceId: "wrong" }).toThrow("stale_generation");
  await reject({ turnId: next.turnId, instanceId: `turn-${next.turnId}-g1` }).toThrow("stale_generation");
  await runInDurableObject(stub, (_, { storage }) => {
    storage.sql.exec("UPDATE workflow_dispatches SET workflow_id = 'wrong'");
  });
  await reject({}).toThrow("stale_generation");
  await reject({ instanceId: "wrong" }).toThrow("stale_generation");
  expect((await stub.listMessages(input)).messages.map(m => m.status)).toEqual(["active", "queued"]);
});

it.each([
  "UPDATE thread_state SET active_turn_id = NULL",
  "UPDATE workflow_dispatches SET status = 'cancelled'",
])("rejects inconsistent state after %s", async statement => {
  const { stub, input } = await fixture();
  await runInDurableObject(stub, (_, { storage }) => { storage.sql.exec(statement); });
  await expect(Promise.resolve(stub.beginWorkflow(input))).rejects.toThrow("stale_generation");
  expect((await stub.listMessages(input)).messages[0].status).toBe("active");
});

it("uses the actual Workflow instance ID even if its payload claims a valid one", async () => {
  const { stub, input } = await fixture();
  const wrongId = crypto.randomUUID();
  await using instance = await introspectWorkflowInstance(TURN_WORKFLOW, wrongId);
  await TURN_WORKFLOW.create({ id: wrongId, params: input });
  await instance.waitForStatus("errored");
  expect((await instance.getError()).message).toContain("NonRetryableError");
  expect((await stub.listMessages(input)).messages[0].status).toBe("active");
});

it("fails without retry when cancelled before claim and preserves the promoted Turn", async () => {
  const { stub, params, input, submit } = await fixture();
  const next = await submit("next");
  await stub.cancelTurn(params);
  await using instance = await introspectWorkflowInstance(TURN_WORKFLOW, input.instanceId);
  await TURN_WORKFLOW.create({ id: input.instanceId, params });
  await instance.waitForStatus("errored");
  expect(await instance.getError()).toMatchObject({
    name: "WorkflowFatalError", message: expect.stringContaining("NonRetryableError"),
  });
  expect((await stub.getThread(input)).activeTurnId).toBe(next.turnId);
  expect((await stub.listMessages(input)).messages.map(m => m.status)).toEqual(["cancelled", "active"]);
});

it("replays a restarted Workflow without changing the Turn twice", async () => {
  const { stub, params, input } = await fixture();
  await using instance = await introspectWorkflowInstance(TURN_WORKFLOW, input.instanceId);
  await instance.modify(mockSandbox);
  const handle = await TURN_WORKFLOW.create({ id: input.instanceId, params });
  await instance.waitForStatus("complete");
  await handle.restart();
  await instance.waitForStatus("complete");
  expect(await instance.waitForStepResult({ name: "claim-turn" })).toEqual({ ...input, runtimeRelease: "0.2.1" });
  expect((await stub.getThread(input)).eventId).toBe(3);
});
