import { env } from "cloudflare:workers";
import { introspectWorkflowInstance, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { fixture } from "./fixture";

it("shares starts, reattaches monitoring and reuses a live Thread sandbox", async () => {
  const f = await fixture();
  const [a,b] = await Promise.all([f.start(), f.start()]);
  expect(a).toEqual(b);
  expect(a.allocationKey).toBe(f.input.turnId + ":g1");
  expect(f.calls).toEqual(["http","https","http","https","start","monitor"]);
  expect(f.starts[0]).toMatchObject({ image: "image@sha256:abc", enableInternet: false });
  expect(Object.keys(f.starts[0].labels!).every(key => key.length <= 16)).toBe(true);
  await f.stub.waitUntilReady(a);
  await evictDurableObject(f.stub);
  await f.attach();
  const plan = await f.stub.ensureRunning(await f.next());
  expect(plan.sandboxGeneration).toBe(1);
  await f.stub.waitUntilReady(await f.stub.startRequested(plan));
  expect(f.calls.filter(c => c === "monitor")).toHaveLength(2);
  expect(f.starts).toHaveLength(1);
  await expect(Promise.resolve(f.stub.stop(a))).rejects.toThrow("stale_generation");
  await expect(Promise.resolve(f.stub.ensureRunning(f.input))).rejects.toThrow();
});

it("rejects mismatched claims, stale plans and cancelled Turns", async () => {
  const f = await fixture();
  for (const patch of [{ownerId:"bob"}, {harness:"other"}, {generation:2}, {reservationId:"wrong"}]) {
    await expect(Promise.resolve(f.stub.ensureRunning({...f.input,...patch}))).rejects.toThrow();
  }
  const plan = await f.stub.ensureRunning(f.input);
  await expect(Promise.resolve(f.stub.startRequested({...plan,sandboxGeneration:2}))).rejects.toThrow();
  await f.thread.cancelTurn(f.input);
  await expect(Promise.resolve(f.stub.startRequested(plan))).rejects.toThrow();
  expect(f.starts).toHaveLength(0);
});

it("runs resolve, start and readiness with serializable Workflow receipts", async () => {
  const f = await fixture();
  const { TURN_WORKFLOW } = env as { TURN_WORKFLOW: Workflow };
  const id = f.input.instanceId;
  await using instance = await introspectWorkflowInstance(TURN_WORKFLOW, id);
  await instance.modify(async m=>{m.mockStepResult({name:"read-terminal-0"},{done:true});});
  await TURN_WORKFLOW.create({id, params: f.input});
  await instance.waitForStatus("complete");
  expect(f.starts).toHaveLength(1);
  expect(await instance.waitForStepResult({name:"submit-execution"})).toEqual({executionId:id});
  const ready = await instance.waitForStepResult({name:"wait-sandbox-ready"});
  expect(ready).toEqual({...f.input, allocationKey: f.input.turnId + ":g1", sandboxName:f.health.sandboxName, sandboxGeneration:1,
    image:"image@sha256:abc", snapshotId:null, bootId:"boot"});
});

it("recovers a started Container if start acknowledgement was lost", async () => {
  const f = await fixture();
  const start = f.container.start.bind(f.container);
  f.container.start = options => {
    start(options);
    throw new Error("lost acknowledgement");
  };
  await expect(f.start()).rejects.toThrow("lost acknowledgement");
  expect(await f.ready()).toMatchObject({bootId: "boot"});
  expect(f.starts).toHaveLength(1);
});

it("refuses a released reservation before start", async () => {
  const f = await fixture();
  const plan = await f.stub.ensureRunning(f.input);
  await f.capacity.releaseContainer(f.input);
  await expect(Promise.resolve(f.stub.startRequested(plan))).rejects.toThrow("stale_generation");
  expect(f.starts).toHaveLength(0);
});

it("ignores a late monitor callback after ownership transfers within a generation", async () => {
  const f = await fixture();
  const end: Array<() => void> = [];
  f.container.monitor = () => new Promise<void>(resolve => end.push(resolve));
  await f.ready();
  const next = await f.stub.ensureRunning(await f.next());
  await f.stub.startRequested(next);
  const phaseAfter = (index: number) => runInDurableObject(f.stub, async (_, ctx) => {
    f.container.running = false;
    end[index]();
    await Promise.resolve();
    return ctx.storage.sql.exec("SELECT phase FROM sandbox_state").one().phase;
  });
  expect(await phaseAfter(0)).toBe("ready");
  expect(await phaseAfter(1)).toBe("stopped");
});

it("refuses recovery with matching labels but a different inspected image", async () => {
  const f = await fixture();
  const start = f.container.start.bind(f.container);
  f.container.start = options => {
    start(options);
    throw new Error("lost acknowledgement");
  };
  await expect(f.start()).rejects.toThrow("lost acknowledgement");
  f.container.inspect = async () => ({ image: "image@sha256:def", labels: f.starts[0].labels });
  await expect(f.ready()).rejects.toThrow("workspace_reset_required");
  expect(f.calls).not.toContain("health");
});
