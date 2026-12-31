import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";
import type { Server } from "node:http";
import { test, type TestContext } from "node:test";
import { createRuntimeServer } from "../src/server.ts";
import { createFakeModelServer } from "../src/fake-model-server.ts";

async function listen(t: TestContext, server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server[Symbol.asyncDispose]());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

test("GET /health requires a complete runtime identity before reporting ready", async (t) => {
  const identity = {
    sandboxName: "primary:spike",
    sandboxGeneration: 1, harness: "codex",
    runtimeVersion: "0.1.0",
    bootId: "boot-a",
  };
  let state: Partial<typeof identity> = {};
  const base = await listen(t, createRuntimeServer(() => state));
  for (state of [{}, { ...identity, bootId: "" }, { ...identity, sandboxName: " " },
    { ...identity, sandboxGeneration: 0 }, { ...identity, sandboxGeneration: 1.2 },
    { ...identity, harness: "other" }, { ...identity, runtimeVersion: "" }]) {
    const response = await fetch(base + "/health");
    assert.equal(response.status, 503);
    assert.equal((await response.json()).ready, false);
  }
  state = identity;
  const ready = await fetch(base + "/health");
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { ready: true, ...identity });
  assert.equal((await fetch(base + "/health", { method: "POST" })).status, 404);
  assert.equal((await fetch(base + "/v1/responses")).status, 404);
});

test("fake Responses endpoint sends a fixed completed SSE message without echoing input", async (t) => {
  const base = await listen(t, createFakeModelServer());
  const response = await fetch(base + "/v1/responses", {
    method: "POST",
    body: JSON.stringify({ input: "private", stream: true }),
  });
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const body = await response.text();
  assert.doesNotMatch(body, /private/);
  const events = body.split("\n").filter(line => line.startsWith("data: "))
    .map(line => JSON.parse(line.slice(6)));
  assert.equal(events.find(event => event.type === "response.output_text.delta").delta, "VELA_OK");
  assert.equal(events.at(-1).type, "response.completed");
  assert.equal(events.at(-1).response.output[0].content[0].text, "VELA_OK");
  assert.equal((await fetch(base + "/other", { method: "POST" })).status, 404);
});

test("pinned Codex app-server completes one authenticated loopback Responses call", async (t) => {
  const server = createFakeModelServer();
  const base = await listen(t, server);
  const token = crypto.randomUUID();
  let calls = 0;
  let authorized = false;
  server.on("request", req => {
    calls++;
    authorized = req.headers.authorization === "Bearer " + token;
  });

  const state = resolve(import.meta.dirname, "../../.data/spike");
  mkdirSync(state, { recursive: true });
  const home = mkdtempSync(resolve(state, "home-"));
  t.after(() => rmSync(home, { recursive: true }));
  const cwd = resolve(home, "workspace");
  mkdirSync(cwd);
  writeFileSync(resolve(home, "config.toml"), `model = "gpt-6.2-sol"
model_provider = "vela"
check_for_update_on_startup = false
[analytics]
enabled = false
[model_providers.vela]
name = "Vela"
base_url = "${base}/v1"
wire_api = "responses"
env_key = "VELA_SPIKE_TOKEN"
request_max_retries = 0
stream_max_retries = 0
`);
  const cli = resolve(import.meta.dirname, "../node_modules/.bin/codex");
  const child = spawn(cli, ["app-server"], {
    cwd,
    timeout: 20_000,
    env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, TMPDIR: home, VELA_SPIKE_TOKEN: token },
  });
  child.stderr.resume();
  const closed = once(child, "close");
  const send = (method: string, params: object, id?: number) =>
    child.stdin.write(JSON.stringify({ method, params, id }) + "\n");
  try {
    send("initialize", { clientInfo: { name: "vela", version: "0.1.0" }, capabilities: null }, 1);
    let text = "";
    for await (const line of createInterface({ input: child.stdout })) {
      const { id, method, params, result, error } = JSON.parse(line);
      assert.ok(!error, "app-server RPC failed");
      if (id === 1) {
        send("initialized", {});
        send("thread/start", { cwd, ephemeral: true, approvalPolicy: "never", sandbox: "read-only" }, 2);
      }
      if (id === 2) {
        send("turn/start", {
          threadId: result.thread.id, input: [{ type: "text", text: "Reply briefly." }],
        }, 3);
      }
      if (method === "item/agentMessage/delta") text += params.delta;
      if (method === "turn/completed") {
        assert.equal(params.turn.status, "completed");
        assert.equal(calls, 1);
        assert.ok(authorized);
        assert.equal(text, "VELA_OK");
        return;
      }
    }
    assert.fail("app-server exited before completion");
  } finally {
    child.stdin.end();
    child.kill();
    await closed;
  }
});
