import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { fixture } from "./fixture";

it("retries a transient 503 without restarting", async () => {
  const f = await fixture();
  f.statuses.push(503,200);
  expect(await f.ready()).toMatchObject({bootId:"boot"});
  expect(f.calls.slice(-2)).toEqual(["health","health"]);
  expect(f.starts).toHaveLength(1);
});

it.each([{sandboxName:"other"}, {sandboxGeneration:2}, {harness:"other"}, {runtimeVersion:"other"}])(
  "rejects wrong identity %j", async patch => {
    const f = await fixture();
    Object.assign(f.health,patch);
    await expect(f.ready()).rejects.toThrow("identity mismatch");
  });

it("bounds health retries", async () => {
  const f = await fixture();
  f.statuses.push(503,503);
  await expect(Promise.resolve(f.stub.waitUntilReady({...await f.start(),timeoutMs:10}))).rejects.toThrow("timed out");
});

it("refuses polling a stopped or cancelled allocation", async () => {
  const f = await fixture();
  const started = await f.start();
  await f.thread.cancelTurn(f.input);
  await expect(Promise.resolve(f.stub.waitUntilReady(started))).rejects.toThrow("stale_generation");
  await f.stub.stop(started);
  await expect(Promise.resolve(f.stub.waitUntilReady(started))).rejects.toThrow("stale_generation");
  expect(f.calls).not.toContain("health");
});

it("rejects a successful health response after a concurrent reset warning", async () => {
  const f = await fixture();
  const started = await f.start();
  await runInDurableObject(f.stub, instance => {
    f.container.getTcpPort = () => ({ fetch: async () => {
      f.container.images.codex = "changed";
      await expect(instance.ensureRunning(f.input)).rejects.toThrow("workspace_reset_required");
      return Response.json(f.health);
    }});
  });
  await expect(Promise.resolve(f.stub.waitUntilReady(started))).rejects.toThrow("workspace_reset_required");
});
