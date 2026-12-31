import { nativeInput } from "../src/workbench-contract.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CodexBridge } from "../src/codex.ts";
import { trialResponse, trialRequest } from "../../src/services/trial-model.ts";
import { trialPayload } from "../../src/services/codex-request.ts";

for (const lostAck of [false, true])
  test("real app-server handles live steer and question with ACK write failure=" + lostAck, async (t) => {
    const dir = resolve(mkdtempSync("../.data/steer-"));
    mkdirSync(dir + "/work");
    const calls: ReturnType<typeof trialRequest>[] = [];
    const inputId = crypto.randomUUID(),
      steerId = crypto.randomUUID();
    let sent = false,
      applied = false;
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const payload = trialPayload.parse(JSON.parse(body));
      const query = trialRequest(payload, {
        mode: "primary",
        dispatches: 0,
        required: [nativeInput(inputId, "begin")],
      });
      calls.push(query);
      if (calls.length === 1) for (let i = 0; i < 40 && !applied; i++) await delay(50);
      const output =
        calls.length === 2 && query.tools.some((t) => t.name === "ask_user")
          ? {
              type: "function_call",
              name: "ask_user",
              call_id: "q1",
              arguments: JSON.stringify({ question: "which?", choices: ["a", "b"] }),
            }
          : { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] };
      const response = trialResponse({ status: "completed", output: [output] }, payload, query);
      res.writeHead(200, { "content-type": "text/event-stream" }).end(await response.text());
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
      await server[Symbol.asyncDispose]();
      rmSync(dir, { recursive: true, force: true });
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const bridge = new CodexBridge(dir + "/work", dir + "/home", "http://127.0.0.1:" + addr.port + "/v1");
    const events = [];
    for await (const event of bridge.start({
      model: "gpt-oss-20b",
      inputId,
      text: "begin",
      modelToken: "local",
      signal: AbortSignal.timeout(15000),
      onThread() {},
      onSpawn() {},
      control: async (command) => {
        if (command.op === "poll" && !sent && calls.length === 1) return { id: steerId, text: "adjust" };
        if (command.op === "send") {
          sent = true;
          return { ok: true };
        }
        if (command.op === "ack") {
          applied = command.result === "applied";
          if (lostAck) throw Error("ack_unavailable");
          return { ok: true };
        }
        if (lostAck && applied && command.op === "poll") assert.fail("reopened live writer");
        if (command.op === "interact") return { state: "answered", text: "choice c" };
        return {};
      },
    }))
      events.push(event);
    assert.equal(applied, true);
    assert.equal(events.at(-1)?.params?.turn?.status, "completed");
    assert.ok(JSON.stringify(calls.at(-1)?.input).includes("adjust"));
    assert.ok(!JSON.stringify(calls).includes("vela-input:"));
    assert.ok(JSON.stringify(calls.at(-1)?.input).includes("choice c"));
  });

for (const long of [false, true])
  test("checkpoint after a real tool result retains the complete native task, long=" + long, async (t) => {
    const dir = resolve(mkdtempSync("../.data/park-"));
    mkdirSync(dir + "/work/outputs", { recursive: true });
    const startId = crypto.randomUUID(),
      resumeId = crypto.randomUUID();
    const original = long ? "x".repeat(6110) + " keep the final constraint" : "write state";
    const resume = "Resume unfinished work. Keep previous instructions and do not repeat completed actions.";
    const calls: ReturnType<typeof trialRequest>[] = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const data = trialPayload.parse(JSON.parse(body));
      const query = trialRequest(data, {
        mode: "primary",
        dispatches: 0,
        required: calls.length ? [nativeInput(startId, original), nativeInput(resumeId, resume)] : undefined,
      });
      calls.push(query);
      const output =
        calls.length === 1
          ? {
              type: "function_call",
              name: long ? "write_output" : "write_file",
              call_id: "w1",
              arguments: JSON.stringify(
                long ? { filename: "state.txt", text: "once" } : { path: "state", text: "once" },
              ),
            }
          : { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] };
      const response = trialResponse({ status: "completed", output: [output] }, data, query);
      res.writeHead(200, { "content-type": "text/event-stream" }).end(await response.text());
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
      await server[Symbol.asyncDispose]();
      rmSync(dir, { recursive: true, force: true });
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const bridge = new CodexBridge(dir + "/work", dir + "/home", "http://127.0.0.1:" + addr.port + "/v1");
    let thread: string | undefined;
    for (const pause of [true, false]) {
      const events = [];
      for await (const event of bridge.start({
        model: "gpt-oss-20b",
        inputId: pause ? startId : resumeId,
        text: pause ? original : resume,
        thread,
        modelToken: "local",
        signal: AbortSignal.timeout(15000),
        onThread(id) {
          thread = id;
        },
        onSpawn() {},
        control: async (c) =>
          c.op === "boundary" && calls.length === 1 && pause ? { state: "checkpoint" } : { state: "running" },
      }))
        events.push(event);
      assert.equal(events.at(-1)?.method, pause ? "vela/checkpoint" : "turn/completed");
      assert.equal(calls.length, pause ? 1 : 2);
    }
    assert.ok(calls[1].input.some((i) => "content" in i && i.content === original));
    assert.ok(Buffer.byteLength(JSON.stringify(calls[1])) <= 8192);
    assert.equal(calls[1].input.filter((i) => "call_id" in i && i.call_id === "w1").length, 2);
  });

test("native sensitive call blocks until its exact action is approved by the supervisor control channel", async (t) => {
  const dir = resolve(mkdtempSync("../.data/card-"));
  mkdirSync(dir + "/work");
  const url = "https://nodejs.org/";
  let approved = false;
  const calls: ReturnType<typeof trialRequest>[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const data = trialPayload.parse(JSON.parse(body));
    const query = trialRequest(data, { mode: "primary", dispatches: 0 });
    calls.push(query);
    const output =
      calls.length === 1
        ? { type: "function_call", name: "https_get", call_id: "h1", arguments: JSON.stringify({ url }) }
        : { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] };
    const response = trialResponse({ status: "completed", output: [output] }, data, query);
    res.writeHead(200, { "content-type": "text/event-stream" }).end(await response.text());
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await server[Symbol.asyncDispose]();
    rmSync(dir, { recursive: true, force: true });
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const bridge = new CodexBridge(dir + "/work", dir + "/home", "http://127.0.0.1:" + addr.port + "/v1");
  for await (const _ of bridge.start({
    model: "gpt-oss-20b",
    text: "read",
    modelToken: "local",
    signal: AbortSignal.timeout(15000),
    onThread() {},
    onSpawn() {},
    control: async (c) => {
      if (c.op === "interact") {
        assert.deepEqual(c.request, { name: "https_get", arguments: { url } });
        approved = true;
        return { state: "approved" };
      }
      return { state: "running" };
    },
    tools: {
      download: async (target) => {
        assert.equal(target, url);
        assert.equal(approved, true);
        return Buffer.from("offline fixture");
      },
    },
  })) {
  }
  assert.equal(approved, true);
  assert.ok(JSON.stringify(calls.at(-1)?.input).includes("offline fixture"));
});
