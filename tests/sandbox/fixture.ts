/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { sha256 } from "../../src/services/capability";
import { afterEach } from "vitest";
import { reset, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { CapacityDO, SandboxDO, ThreadDO } from "../../src/index";

afterEach(async () => { await reset(); });

const bindings = env as {
  THREAD: DurableObjectNamespace<ThreadDO>;
  CAPACITY: DurableObjectNamespace<CapacityDO>;
  SANDBOX: DurableObjectNamespace<SandboxDO>;
};

export async function fixture(text="private") {
  const ref = { threadId: crypto.randomUUID(), ownerId: "alice" };
  const thread = bindings.THREAD.getByName(ref.threadId);
  const capacity = bindings.CAPACITY.getByName("global");
  await thread.initialize({ ...ref, runtimeRelease: "0.1.0" });
  async function allocate() {
    const {turnId, generation} = await thread.createTurn({
      ...ref, text, harness: "codex", idempotencyKey: crypto.randomUUID(),
    });
    const claim = await thread.beginWorkflow({ ...ref, turnId, generation, instanceId: "turn-"+turnId+"-g1" });
    return { ...claim, ...await capacity.reserveContainer(claim), harness: "codex" };
  }
  const input = await allocate();
  async function next() {
    await runInDurableObject(thread, (_, {storage}) => {
      storage.sql.exec("UPDATE turns SET status='succeeded'");
      storage.sql.exec("UPDATE thread_state SET active_turn_id=NULL");
    });
    await capacity.releaseContainer(input);
    return allocate();
  }
  const sandboxName = "primary:" + ref.threadId;
  const stub = bindings.SANDBOX.getByName(sandboxName);
  const health = { sandboxName, ready: true, sandboxGeneration: 1, harness: "codex",
    runtimeVersion: "0.1.0", bootId: "boot" };
  const calls: string[] = [];
  const starts: ContainerStartupOptions[] = [];
  const submissions: RequestInit[] = [];
  const container = {
    images: { codex: "image@sha256:abc" }, running: false,
    async interceptOutboundHttp() { calls.push("http"); },
    async interceptOutboundHttps() { calls.push("https"); },
    start(options: ContainerStartupOptions) { starts.push(options); this.running = true; calls.push("start"); },
    async inspect() { return { image: this.images.codex, labels: starts[0]?.labels }; },
    monitor() { calls.push("monitor"); return new Promise<void>(() => {}); },
    async destroy() { this.running = false; },
    async snapshotContainer() { calls.push("snapshot"); return { id: "snap", size: 42 }; },
    getTcpPort() { return {fetch: async (url?:string,init?:RequestInit) => {
      if(url==="http://runtime/executions" && init) {
        submissions.push(init);
        const {executionId,threadId,turnId,generation,sandboxGeneration,bootId,model,text}=JSON.parse(String(init.body));
        const digest=await sha256(JSON.stringify([executionId,threadId,turnId,generation,sandboxGeneration,bootId,model,text]));
        return Response.json({executionId,digest},{status:202});
      }
      calls.push("health");
      return Response.json(health, { status: statuses.shift() ?? 200 });
    }}; },
  };
  const statuses: number[] = [];
  async function attach() {
    await runInDurableObject(stub, (_, ctx) => {
      Object.defineProperty(ctx, "container", { configurable: true, value: container });
    });
  }
  await attach();
  async function start() { return stub.startRequested(await stub.ensureRunning(input)); }
  async function ready() { return stub.waitUntilReady(await start()); }
  return { stub, submissions, input, next, health, calls, starts, container, statuses, attach, start, ready, thread, capacity };
}
