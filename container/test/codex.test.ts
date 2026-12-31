import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, readFileSync, statSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { once } from "node:events";
import { CodexBridge, processIdentity } from "../src/codex.ts";
import { createFakeModelServer } from "../src/fake-model-server.ts";

test("real app-server reopens persistent thread and uses isolated bearer for both models", async (t) => {
  const dir = resolve(mkdtempSync("../.data/runtime-"));
  const workspace = dir + "/workspace";
  mkdirSync(workspace);
  const server = createFakeModelServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await server[Symbol.asyncDispose]();
    rmSync(dir, { recursive: true });
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const calls: string[] = [];
  const keys: string[] = [];
  const ids = new Set<string | undefined>();
  server.on("request", (req) => {
    keys.push(req.headers.authorization ?? "");
    ids.add(req.headers["x-vela-request-id"]?.toString());
    assert.equal(req.headers["content-encoding"], undefined);
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => calls.push(body));
  });
  const modelToken = crypto.randomUUID();
  let thread: string | undefined;
  for (const model of ["gpt-6.2-sol", "gpt-6.3-astra"] as const) {
    const bridge: CodexBridge = new CodexBridge(
      workspace,
      dir + "/home",
      "http://127.0.0.1:" + address.port + "/v1",
    );
    let pid = 0;
    const events = [];
    for await (const event of bridge.start({
      model,
      modelToken,
      text: "hello " + model,
      thread,
      signal: AbortSignal.timeout(20000),
      onSpawn(p, start) {
        pid = p;
        assert.ok(start);
        assert.equal(processIdentity(p), start);
      },
      onThread(id) {
        if (thread) assert.equal(id, thread);
        thread = id;
      },
    }))
      events.push(event);
    assert.ok(thread);
    assert.ok(pid);
    assert.equal(processIdentity(pid), null);
    assert.equal(events.at(-1)?.params?.turn?.status, "completed");
    assert.equal(JSON.parse(calls.at(-1)!).model, model);
  }
  assert.deepEqual(keys, Array(2).fill("Bearer " + modelToken));
  assert.equal(ids.size, 2);
  assert.ok(!ids.has(undefined));
  assert.match(calls[1], /hello gpt-6.2-sol/);
  for (const path of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    const file = resolve(dir, path);
    if (statSync(file).isFile()) assert.ok(!readFileSync(file).includes(modelToken));
  }
});

test("aborting a live app-server tears down its supervised process group", async (t) => {
  const dir = resolve(mkdtempSync("../.data/runtime-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const signal = new AbortController();
  const bridge = new CodexBridge(dir, dir + "/home", "http://127.0.0.1:1/v1");
  let pid = 0;
  await assert.rejects(async () => {
    for await (const _ of bridge.start({
      model: "gpt-6.2-sol",
      modelToken: crypto.randomUUID(),
      text: "cancel",
      signal: signal.signal,
      onSpawn(p) {
        pid = p;
        signal.abort();
      },
      onThread() {
        assert.fail("unexpected thread");
      },
    }))
      assert.fail("cancelled");
  });
  assert.ok(pid);
  assert.equal(processIdentity(pid), null);
});
