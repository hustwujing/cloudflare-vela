import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { fixture } from "./fixture";

it("persists the handle before returning and restores only that snapshot after stop", async () => {
  const f = await fixture();
  const ready = await f.ready();
  const receipt = await f.stub.createSnapshot(ready);
  expect(receipt.snapshot).toEqual({id:"snap",size:42});
  await evictDurableObject(f.stub);
  await f.attach();
  expect(await f.stub.createSnapshot(ready)).toEqual(receipt);
  expect(f.calls.filter(c=>c==="snapshot")).toHaveLength(1);
  await f.stub.finishAllocation(ready,receipt.snapshot.id);
  const plan = await f.stub.ensureRunning(await f.next());
  expect(plan.sandboxGeneration).toBe(2);
  await f.stub.startRequested(plan);
  expect(f.starts[1].containerSnapshot).toEqual({id:"snap"});
  expect(f.starts[1].image).toBeUndefined();
});

it("records reset warning and refuses a changed image without discarding the workspace", async () => {
  const f = await fixture();
  const ready = await f.ready();
  await f.stub.createSnapshot(ready);
  await f.stub.stop(ready);
  f.container.images.codex = "new";
  await expect(Promise.resolve(f.stub.ensureRunning(await f.next()))).rejects.toThrow("workspace_reset_required");
  expect(await runInDurableObject(f.stub, (_,ctx) =>
    ctx.storage.sql.exec("SELECT warning FROM sandbox_state").one().warning)).toBe("workspace_reset_required");
  expect(f.starts).toHaveLength(1);
});

it("blocks snapshot creation after a reset warning", async () => {
  const f = await fixture();
  const ready = await f.ready();
  f.container.images.codex = "changed";
  await expect(f.start()).rejects.toThrow("workspace_reset_required");
  await expect(Promise.resolve(f.stub.createSnapshot(ready))).rejects.toThrow("workspace_reset_required");
  expect(f.calls).not.toContain("snapshot");
});

it("does not commit a snapshot if a reset warning arrives during capture", async () => {
  const f = await fixture();
  const ready = await f.ready();
  await runInDurableObject(f.stub, (_, ctx) => {
    f.container.snapshotContainer = async () => {
      ctx.storage.sql.exec("UPDATE sandbox_state SET warning='workspace_reset_required'");
      return { id: "snap", size: 42 };
    };
  });
  await expect(Promise.resolve(f.stub.createSnapshot(ready))).rejects.toThrow("workspace_reset_required");
  expect(await runInDurableObject(f.stub, (_, ctx) =>
    ctx.storage.sql.exec("SELECT * FROM snapshot_history").toArray())).toEqual([]);
});

it("recovers a lost snapshot acknowledgement after the container and boot state are gone", async () => {
  const f = await fixture();
  const ready = await f.ready();
  await f.stub.createSnapshot(ready);
  await f.stub.stop(ready);
  await evictDurableObject(f.stub);
  await f.attach();
  await expect(Promise.resolve(f.stub.createSnapshot({ ...ready, bootId: "other" }))).rejects.toThrow(
    "stale_generation",
  );
  expect((await f.stub.createSnapshot(ready)).snapshot.id).toBe("snap");
  expect(f.calls.filter((c) => c === "snapshot")).toHaveLength(1);
});
