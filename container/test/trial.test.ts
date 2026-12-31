import { test } from "node:test";
import assert from "node:assert/strict";
import { symlinkSync, mkdtempSync, rmSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { discoverOutputs } from "../src/outputs.ts";
import { writeOutput } from "../src/trial-tool.ts";
import { CodexBridge } from "../src/codex.ts";
import { trialPayload } from "../../src/services/codex-request.ts";
import { trialResponse, trialRequest } from "../../src/services/trial-model.ts";

for (const csv of [false, true]) test(`Codex writes ${csv ? "CSV" : "text"} and sends its matching result`, async (t) => {
  mkdirSync("../.data", { recursive: true });
  const dir = resolve(mkdtempSync("../.data/oss-"));
  const workspace = dir + "/workspace";
  mkdirSync(workspace + "/outputs", { recursive: true });
  const args = csv
    ? { filename: "hello.csv", text: 'tag,值\n"A,1","x""y"\nB,15' }
    : { filename: "hello.txt", text: "' $(touch escape)\n\"" };
  const mode = csv ? {
    mode: "node" as const, dispatches: 0, tools: ["write_output" as const],
    outputs: [{ name: args.filename, type: "csv" as const, columns: ["tag", "值"], required: true }],
  } : undefined;
  const providerArgs = csv ? { filename: args.filename, rows: [["A,1", 'x"y'], ["B", "15"]] } : args;
  const calls: ReturnType<typeof trialRequest>[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    trialPayload.parse(payload);
    const query = trialRequest(payload, mode);
    calls.push(query);
    const output =
      calls.length === 1
        ? {
            type: "function_call",
            name: "write_output",
            call_id: "call_test",
            arguments: JSON.stringify(providerArgs),
          }
        : { type: "message", role: "assistant", content: [{ type: "output_text", text: "finished" }] };
    const response = trialResponse({ status: "completed", output: [output] }, payload, query, mode);
    res.writeHead(200, { "content-type": "text/event-stream" }).end(await response.text());
  }).listen(0, "127.0.0.1");
  t.after(async () => {
    await server[Symbol.asyncDispose]();
    rmSync(dir, { recursive: true });
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { port } = address;
  let thread: string | undefined;
  async function run(text: string) {
    const bridge = new CodexBridge(workspace, dir + "/home", "http://127.0.0.1:" + port + "/v1");
    const events = [];
    const rthread = thread;
    for await (const event of bridge.start({
      model: "gpt-oss-20b",
      text,
      thread,
      modelToken: "fake",
      signal: AbortSignal.timeout(20000),
      onSpawn() {},
      onThread(id) {
        if (thread) assert.equal(id, thread);
        thread = id;
      },
    }))
      events.push(event);
    assert.equal(
      events.some(
        (e) =>
          e.method === "item/started" &&
          e.params?.item?.type === "dynamicToolCall" &&
          e.params.item.tool === "write_output",
      ),
      !rthread,
    );
    assert.equal(events.at(-1)?.params?.turn?.status, "completed");
  }
  await run("write hello");
  assert.ok(thread);
  assert.equal(calls.length, 2);
  const [call, result] = calls[1].input.slice(-2);
  assert.ok("type" in call && call.type === "function_call");
  assert.ok("type" in result && result.type === "function_call_output");
  assert.equal(call.name, "write_output");
  assert.deepEqual(JSON.parse(call.arguments), args);
  assert.equal(result.call_id, "call_test");
  assert.equal(result.type, "function_call_output");
  assert.equal(readFileSync(workspace + "/outputs/" + args.filename, "utf8"), args.text);
  assert.equal(existsSync(workspace + "/escape"), false);
  assert.equal(result.output, "vela:write_verified");

  const first = discoverOutputs(workspace + "/outputs");
  await run("Reply OK without writing files");
  assert.equal(calls.length, 3);
  mkdirSync(dir + "/stage");
  assert.deepEqual(discoverOutputs(workspace + "/outputs", undefined, dir + "/stage"), first);
  assert.equal(readFileSync(dir + "/stage/0", "utf8"), args.text);
});

test("the supervisor only writes bounded files inside the output directory", () => {
  mkdirSync("../.data", { recursive: true });
  const dir = mkdtempSync("../.data/tool-");
  try {
    const workspace = resolve(dir, "workspace");
    mkdirSync(workspace);
    symlinkSync(resolve(dir), workspace + "/outputs");
    for (const filename of ["../escape", "evil.sh"]) {
      assert.throws(() => writeOutput(workspace, { filename, text: "hello" }));
    }
    rmSync(workspace + "/outputs");
    assert.throws(() => writeOutput(workspace, { filename: "../escape", text: "x" }));
    assert.throws(() => writeOutput(workspace, { filename: "x", text: "x".repeat(4097) }));
    assert.throws(() => writeOutput(workspace, { filename: "x", text: "x", cmd: "touch escape" }));
    assert.equal(existsSync(dir + "/evil.sh"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real OSS Codex receives a project read receipt and cannot run a shell without approval", async (t) => {
  const dir = resolve(mkdtempSync("../.data/project-"));
  const workspace = dir + "/workspace";
  mkdirSync(workspace);
  writeOutput(workspace, { filename: "proof.txt", text: "observed result" });
  const calls: ReturnType<typeof trialRequest>[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = trialPayload.parse(JSON.parse(body));
    const query = trialRequest(payload, { mode: "primary", dispatches: 0 });
    calls.push(query);
    const output =
      calls.length === 1
        ? {
            type: "function_call",
            name: "read_file",
            call_id: "r1",
            arguments: JSON.stringify({ path: "outputs/proof.txt" }),
          }
        : calls.length === 2
          ? {
              type: "function_call",
              name: "run_shell",
              call_id: "r2",
              arguments: JSON.stringify({ command: "echo denied" }),
            }
          : { type: "message", role: "assistant", content: [{ type: "output_text", text: "finished" }] };
    const response = trialResponse({ status: "completed", output: [output] }, payload);
    res.writeHead(200, { "content-type": "text/event-stream" }).end(await response.text());
  }).listen(0, "127.0.0.1");
  t.after(async () => {
    await server[Symbol.asyncDispose]();
    rmSync(dir, { recursive: true });
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const bridge = new CodexBridge(workspace, dir + "/home", "http://127.0.0.1:" + address.port + "/v1");
  const events = [];
  for await (const event of bridge.start({
    model: "gpt-oss-20b",
    text: "read file",
    modelToken: "fake",
    signal: AbortSignal.timeout(20000),
    onSpawn() {},
    onThread() {},
  }))
    events.push(event);
  assert.equal(events.at(-1)?.params?.turn?.status, "completed");
  assert.equal(calls.length, 3);
  assert.ok(calls[0].tools.some((tool) => tool.name === "read_file"));
  assert.deepEqual(calls[1].input.at(-1), {
    type: "function_call_output",
    call_id: "r1",
    output: "observed result",
  });
  assert.match(JSON.stringify(calls[2].input.at(-1)), /Approval denied/);
});

test("new reviewer sessions offer only read-only dynamic tools and preserve structured verdicts", async (t) => {
  const dir = resolve(mkdtempSync("../.data/review-"));
  const workspace = dir + "/workspace";
  mkdirSync(workspace);
  const verdict = JSON.stringify({ candidate: "f".repeat(64), verdict: "reject", feedback: "Missing tests" });
  const queries: ReturnType<typeof trialRequest>[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = trialPayload.parse(JSON.parse(body));
    assert.equal(
      payload.tools?.some((tool) => "name" in tool && tool.name === "write_output"),
      false,
    );
    queries.push(trialRequest(payload, { mode: "reviewer", dispatches: 0 }));
    const { codexEvents } = await import("../../src/services/staging-model.ts");
    const response = codexEvents("gpt-oss-20b", { text: verdict });
    res.writeHead(200, { "content-type": "text/event-stream" }).end(await response.text());
  }).listen(0, "127.0.0.1");
  t.after(async () => {
    await server[Symbol.asyncDispose]();
    rmSync(dir, { recursive: true });
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const bridge = new CodexBridge(workspace, dir + "/home", "http://127.0.0.1:" + address.port + "/v1");
  const events = [];
  for await (const event of bridge.start({
    model: "gpt-oss-20b",
    text: "review",
    tools: { readOnly: true },
    modelToken: "fake",
    signal: AbortSignal.timeout(20000),
    onSpawn() {},
    onThread() {},
  }))
    events.push(event);
  assert.equal(events.at(-1)?.params?.turn?.status, "completed");
  assert.equal(queries.length, 1);
  assert.deepEqual(queries[0].tools.map((t) => t.name).sort(), [
    "inspect_candidates",
    "list_files",
    "read_file",
    "submit_review",
  ]);
  assert.equal(
    events
      .filter((e) => e.method === "item/agentMessage/delta")
      .map((e) => e.params?.delta)
      .join(""),
    verdict,
  );
});

test("installed Codex executes only the handoff's granted read through the Worker adapter", async t => {
  const dir = resolve(mkdtempSync("../.data/grants-"));
  const workspace = dir + "/workspace";
  mkdirSync(workspace);
  writeOutput(workspace, { filename: "fixture.txt", text: "见证" });
  const inputId = crypto.randomUUID();
  const text = 'Complete only task.\n{"task":"读取文件","reference":"甲,3"}';
  const role = { mode: "node" as const, dispatches: 0, inputs:["lines:3-3"], tools:["read_file" as const],
    required:["[vela-input:" + inputId + "]\n" + text] };
  const calls: ReturnType<typeof trialRequest>[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = trialPayload.parse(JSON.parse(body));
    const query = trialRequest(payload, role);
    calls.push(query);
    const output = calls.length === 1
      ? { type:"function_call", name:"read_file", call_id:"r1", arguments:'{"path":"outputs/fixture.txt"}' }
      : { type:"message", role:"assistant", content:[{ type:"output_text", text:"done" }] };
    const response = trialResponse({status:"completed", output:[output]}, payload, query, role);
    res.writeHead(200, { "content-type":"text/event-stream" }).end(await response.text());
  }).listen(0, "127.0.0.1");
  t.after(async () => {
    await server[Symbol.asyncDispose]();
    rmSync(dir, { recursive: true });
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const bridge = new CodexBridge(workspace, dir + "/home", "http://127.0.0.1:" + address.port + "/v1");
  const events = [];
  for await (const event of bridge.start({
    model:"gpt-oss-20b", inputId, text, modelToken:"local", signal:AbortSignal.timeout(20000), onSpawn(){}, onThread(){},
  })) events.push(event);
  assert.equal(events.at(-1)?.params?.turn?.status, "completed");
  assert.equal(calls.length, 2);
  for (const query of calls) assert.deepEqual(query.tools.map(t => t.name), ["read_file","read_source"]);
  assert.deepEqual(calls[0].input, [{role:"user",content:text}]);
  assert.deepEqual(calls[1].input.at(-1), {type:"function_call_output",call_id:"r1",output:"见证"});
});
