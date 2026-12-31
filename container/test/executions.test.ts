import { Steering } from "../src/steering.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync, lstatSync } from "node:fs";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createRuntimeServer } from "../src/server.ts";
import { writeOutput } from "../src/trial-tool.ts";
import { Executions } from "../src/executions.ts";
import type { CodexExecutionRequest } from "../src/codex.ts";

test("authenticated lifecycle, retries, conflict, cancellation, sender retry and immutable downloads", async (t) => {
  const dir = mkdtempSync("../.data/runtime-");
  const identity = {
    bootId: "boot",
    sandboxName: "primary:t",
    sandboxGeneration: 1,
    harness: "codex",
    runtimeVersion: "1",
  };
  const request = {
    executionId: "turn-x-g1",
    turnId: "x",
    generation: 1,
    threadId: "t",
    bootId: "boot",
    sandboxGeneration: 1,
    model: "gpt-6.2-sol",
    text: "go",
    modelToken: crypto.randomUUID(),
    eventToken: crypto.randomUUID(),
  };
  let starts = 0;
  let sends = 0;
  const executions = new Executions(
    dir + "/state",
    dir + "/workspace",
    {
      async *start(r: CodexExecutionRequest) {
        starts++;
        if (starts === 1) await once(r.signal, "abort");
        if (starts === 2) yield { method: "item/commandExecution/requestApproval", id: 9 };
        writeFileSync(dir + "/workspace/outputs/a", "file");
        yield { method: "turn/completed", params: { turn: { status: "completed" } } };
      },
    },
    async (url, init) => {
      assert.equal(url, "https://events.vela.internal/v1/events");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + request.eventToken);
      const batch = JSON.parse(String(init?.body));
      assert.equal(batch.events[0].sourceSequence, 1);
      if (++sends === 1) return new Response(null, { status: 503 });
      return Response.json({ acknowledgedThrough: batch.events.at(-1).sourceSequence });
    },
  );
  const control = crypto.randomUUID();
  const server = createRuntimeServer(
    () => identity,
    executions,
    createHash("sha256").update(control).digest("hex"),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await server[Symbol.asyncDispose]();
    executions.close();
    rmSync(dir, { recursive: true });
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = "http://127.0.0.1:" + address.port + "/executions";
  const headers = { authorization: "Bearer " + control };
  const submit = (fields = {}) =>
    fetch(base, { headers, method: "POST", body: JSON.stringify({ ...request, ...fields }) });
  assert.equal((await fetch(base, { method: "POST" })).status, 401);
  assert.equal((await submit({ bootId: "old" })).status, 409);
  assert.equal((await submit()).status, 202);
  assert.equal((await submit()).status, 202);
  assert.equal((await submit({ text: "changed" })).status, 409);
  assert.equal(starts, 1);
  assert.ok((await fetch(base + "/" + request.executionId + "/cancel", { method: "POST", headers })).ok);
  for (const [turnId, status] of [
    ["x", "cancelled"],
    ["y", "failed"],
    ["z", "succeeded"],
  ]) {
    const executionId = "turn-" + turnId + "-g1";
    if (turnId !== "x") assert.equal((await submit({ turnId, executionId })).status, 202);
    const url = base + "/" + executionId;
    for (let i = 0; i < 100; i++) {
      const state = await (await fetch(url, { headers })).json();
      if (state.status === status && state.delivered) break;
      await delay(20);
    }
    const state = await (await fetch(url, { headers })).json();
    assert.equal(state.status, status);
    assert.equal(state.delivered, true);
    assert.equal(state.digest.length, 64);
    if (status === "succeeded") {
      writeFileSync(dir + "/workspace/outputs/a", "changed");
      assert.equal(await (await fetch(url + "/outputs/0", { headers })).text(), "file");
    }
  }
  assert.ok(sends >= 4);
  assert.equal((await submit({ turnId: "next", executionId: "turn-next-g1" })).status, 202);
  assert.equal((await fetch(base + "/turn-z-g1/outputs/0", { headers })).status, 404);
});

test("restart fails an uncertain execution once and replays its journal without spawning", async (t) => {
  const dir = mkdtempSync("../.data/runtime-");
  t.after(() => rmSync(dir, { recursive: true }));
  let starts = 0;
  const bridge = {
    async *start(r: CodexExecutionRequest) {
      starts++;
      r.onSpawn(process.pid, "different-start");
      yield { method: "item/agentMessage/delta", params: { delta: "hello" } };
      await once(r.signal, "abort");
    },
  };
  const input = {
    executionId: "turn-x-g1",
    turnId: "x",
    generation: 1,
    threadId: "t",
    bootId: "boot",
    sandboxGeneration: 1,
    model: "gpt-6.2-sol",
    text: "go",
    modelToken: crypto.randomUUID(),
    eventToken: crypto.randomUUID(),
  } as const;
  const original = new Executions(dir + "/state", dir + "/workspace", bridge, async () =>
    Response.json({ acknowledgedThrough: 10 }),
  );
  original.submit(input);
  await delay(10);
  original.close();
  const events: unknown[] = [];
  const restored = new Executions(dir + "/state", dir + "/workspace", bridge, async (_url, init) => {
    events.push(...JSON.parse(String(init?.body)).events);
    return Response.json({ acknowledgedThrough: 2 });
  });
  t.after(() => restored.close());
  assert.equal(restored.submit({ ...input, eventToken: crypto.randomUUID() }).status, "failed");
  await delay(10);
  assert.equal(starts, 1);
  assert.equal(restored.get(input.executionId)?.delivered, true);
  assert.deepEqual(events, [
    { sourceSequence: 1, event: { type: "public_text_delta", delta: "hello" } },
    {
      sourceSequence: 2,
      event: {
        type: "execution_terminal",
        status: "failed",
        error: { code: "internal_error", message: "Internal error" },
      },
    },
  ]);
});

const job = {
  executionId: "turn-a-g1",
  turnId: "a",
  threadId: "t",
  generation: 1,
  bootId: "boot",
  sandboxGeneration: 1,
  model: "gpt-6.2-sol",
  text: "go",
  modelToken: crypto.randomUUID(),
  eventToken: crypto.randomUUID(),
} as const;

for (const mode of ["deadline", "cancel"]) {
  test("main loop handles " + mode + " while output work is pending", async (t) => {
    const dir = mkdtempSync("../.data/runtime-");
    const now = Date.now();
    t.mock.method(Date, "now", () => now);
    let during: string | undefined;
    const events: unknown[] = [];
    const runtime = new Executions(
      dir + "/state",
      dir + "/workspace",
      {
        async *start() {
          writeFileSync(dir + "/workspace/outputs/a", "valid");
          setImmediate(() => {
            during = runtime.get(job.executionId)?.status;
            if (mode === "deadline") t.mock.method(Date, "now", () => now + 30 * 60_000);
            else runtime.cancel(job.executionId);
          });
          yield { method: "turn/completed", params: { turn: { status: "completed" } } };
        },
      },
      async (_url, init) => {
        events.push(...JSON.parse(String(init?.body)).events);
        return Response.json({ acknowledgedThrough: events.length });
      },
    );
    t.after(() => {
      runtime.close();
      rmSync(dir, { recursive: true });
    });
    runtime.submit(job);
    await new Promise((resolve) => setImmediate(resolve));
    for (let i = 0; i < 200 && !runtime.get(job.executionId)?.delivered; i++) await delay(10);
    const state = runtime.get(job.executionId)!;
    assert.equal(during, "running");
    assert.equal(state.status, mode === "deadline" ? "failed" : "cancelled");
    assert.deepEqual(state.outputs, []);
    assert.equal(events.length, 1);
  });
}

test("401 and 403 suspend journal retries, fresh token resumes, 503 backs off", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = mkdtempSync("../.data/runtime-");
  const attempts: string[] = [];
  const statuses = [401, 403, 503, 503, 200];
  const runtime = new Executions(
    dir + "/state",
    dir + "/workspace",
    {
      async *start() {
        yield { method: "item/fileChange/requestApproval", id: 1 };
      },
    },
    async (_url, init) => {
      attempts.push(new Headers(init?.headers).get("authorization")!);
      const status = statuses.shift();
      return status === 200 ? Response.json({ acknowledgedThrough: 1 }) : new Response(null, { status });
    },
  );
  t.after(() => {
    runtime.close();
    rmSync(dir, { recursive: true });
  });
  async function tick(ms: number) {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  }
  for (const count of [1, 2]) {
    runtime.submit({ ...job, eventToken: crypto.randomUUID() });
    await tick(0);
    await tick(60000);
    assert.equal(attempts.length, count);
    assert.equal(runtime.get(job.executionId)?.delivered, false);
  }
  runtime.submit(job);
  await tick(0);
  await tick(500);
  assert.equal(attempts.length, 4);
  await tick(999);
  assert.equal(attempts.length, 4);
  await tick(1);
  assert.equal(attempts.length, 5);
  assert.equal(attempts.at(-1), "Bearer " + job.eventToken);
  assert.equal(runtime.get(job.executionId)?.delivered, true);
});

test("persistent transient failures stop retaining a sender after its turn budget", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const dir = mkdtempSync("../.data/runtime-");
  let calls = 0;
  const runtime = new Executions(
    dir + "/state",
    dir + "/workspace",
    {
      async *start() {
        yield { method: "item/fileChange/requestApproval", id: 1 };
      },
    },
    async () => {
      calls++;
      return new Response(null, { status: 503 });
    },
  );
  t.after(() => {
    runtime.close();
    rmSync(dir, { recursive: true });
  });
  runtime.submit(job);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(30 * 60_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal(runtime.get(job.executionId)?.delivered, false);
  runtime.submit({ ...job, eventToken: crypto.randomUUID() });
  assert.equal(calls, 2);
});

test("restored continuations publish only new and rewritten outputs, with a fresh count limit", async (t) => {
  const dir = mkdtempSync("../.data/runtime-");
  const workspace = dir + "/workspace";
  const output = workspace + "/outputs/";
  t.after(() => rmSync(dir, { recursive: true }));
  async function run(turnId: string, write = () => {}) {
    const runtime = new Executions(dir + "/state", workspace, {
      async *start() {
        write();
        yield { method: "turn/completed", params: { turn: { status: "completed" } } };
      },
    }, async (_, init) => Response.json({
      acknowledgedThrough: JSON.parse(String(init?.body)).events.at(-1).sourceSequence,
    }));
    try {
      const executionId = "turn-" + turnId + "-g1";
      runtime.submit({ ...job, executionId, turnId });
      for (let i = 0; i < 200 && !runtime.get(executionId)?.delivered; i++) await delay(10);
      const state = runtime.get(executionId)!;
      assert.equal(state.status, "succeeded");
      return state.outputs.map(f => f.name);
    } finally {
      runtime.close();
    }
  }
  assert.equal((await run("original", () => {
    for (let i = 0; i < 20; i++) writeFileSync(output + i, "first");
  })).length, 20);
  assert.deepEqual(await run("proposal"), []);
  assert.deepEqual(await run("revision", () => writeFileSync(output + "new", "draft")), ["new"]);
  assert.deepEqual(await run("rewrite", () => writeFileSync(output + "new", "final")), ["new"]);
  assert.deepEqual(await run("replace", () => {
    writeOutput(workspace, { filename: "new", text: "final" });
  }), ["new"]);
  assert.deepEqual(await run("summary"), []);
  assert.equal(readFileSync(output + "0", "utf8"), "first");
  assert.equal(readFileSync(output + "new", "utf8"), "final");
});

test("after a failed build the next turn can remove a bad link without republishing old files", async (t) => {
  const dir = mkdtempSync("../.data/recover-");
  const output = dir + "/workspace/outputs/";
  const target = dir + "/private";
  writeFileSync(target, "secret");
  const started: string[] = [];
  const runtime = new Executions(
    dir + "/state",
    dir + "/workspace",
    {
      async *start(r) {
        started.push(r.text);
        if (r.text === "build") {
          writeFileSync(output + "keep.txt", "user data");
          symlinkSync("../../private", output + "bad");
        } else if (r.text === "repair") {
          assert.ok(lstatSync(output + "bad").isSymbolicLink());
          rmSync(output + "bad");
          writeFileSync(output + "fixed.txt", "good");
        }
        yield { method: "turn/completed", params: { turn: { status: "completed" } } };
      },
    },
    async (_, init) =>
      Response.json({ acknowledgedThrough: JSON.parse(String(init?.body)).events.at(-1).sourceSequence }),
  );
  t.after(() => {
    runtime.close();
    rmSync(dir, { recursive: true });
  });
  async function run(turnId: string) {
    const executionId = "turn-" + turnId + "-g1";
    runtime.submit({ ...job, turnId, executionId, text: turnId });
    for (let i = 0; i < 200 && !runtime.get(executionId)?.delivered; i++) await delay(10);
    return runtime.get(executionId)!;
  }
  for (const turnId of ["build", "uncorrected"]) {
    const failed = await run(turnId);
    assert.equal(failed.status, "failed");
    assert.deepEqual(failed.outputs, []);
    assert.equal(runtime.output(failed.executionId, 0), undefined);
  }
  const repaired = await run("repair");
  assert.deepEqual(started, ["build", "uncorrected", "repair"]);
  assert.equal(repaired.status, "succeeded");
  assert.deepEqual(
    repaired.outputs.map((f) => f.name),
    ["fixed.txt"],
  );
  assert.equal(readFileSync(output + "keep.txt", "utf8"), "user data");
  assert.equal(readFileSync(target, "utf8"), "secret");
});

for (const outcome of ["denied", "lost permit", "rejected", "unknown", "applied"]) {
  test("append batch visibility before the next tool after " + outcome, async (t) => {
    const dir = mkdtempSync("../.data/append-");
    const workspace = dir + "/workspace";
    const id = crypto.randomUUID(), content = "attachment";
    const visible = (batch: string) =>
      !!lstatSync(workspace + "/inbox/" + batch + "/01/doc", { throwIfNoEntry: false });
    const observations: unknown[] = [];
    const runtime = new Executions(dir + "/state", workspace, {
      async *start(r) {
        const steering = new Steering(async (c) => {
          if (c.op === "poll") return { id, text: "read", batch: id };
          if (c.op === "send") {
            observations.push(visible(id));
            if (outcome === "lost permit") throw Error("unavailable");
            return { ok: outcome !== "denied" };
          }
          return { ok: true };
        }, r.materialize);
        let rpc: number | undefined;
        await steering.poll("thread", "native", (_, __, seq) => { rpc = seq; }).catch(() => {});
        if (rpc) await steering.accept(outcome === "rejected"
          ? { id: rpc, error: { code: -32600, message: "no active turn" } }
          : { id: rpc, result: { turnId: outcome === "unknown" ? "other" : "native" } });
        observations.push(!!rpc, visible(id), visible("current"));
        yield { method: "turn/completed", params: { turn: { status: "completed" } } };
      },
    }, async (url, init) => {
      const { batch, index, events } = JSON.parse(String(init?.body));
      if (events) return Response.json({ acknowledgedThrough: events.at(-1).sourceSequence });
      if (index !== undefined) return new Response(content);
      return Response.json([{
        path: "inbox/" + batch + "/01/doc", size: content.length,
        sha256: createHash("sha256").update(content).digest("hex"),
      }]);
    });
    t.after(() => {
      runtime.close();
      rmSync(dir, { recursive: true });
    });
    runtime.submit({ ...job, inputToken: crypto.randomUUID() });
    for (let i = 0; i < 200 && !runtime.get(job.executionId)?.delivered; i++) await delay(10);
    assert.equal(runtime.get(job.executionId)?.status, "succeeded");
    const sent = outcome !== "lost permit" && outcome !== "denied";
    assert.deepEqual(observations, [true, sent, sent && outcome !== "rejected", true]);
    assert.equal(visible(id), false);
  });
}
