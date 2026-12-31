import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { execFileSync } from "node:child_process";
import { Workbench } from "/opt/vela/src/workbench.ts";
import { discoverOutputs } from "/opt/vela/src/outputs.ts";
import { createServer } from "node:http";
import { once } from "node:events";
import { CodexBridge } from "/opt/vela/src/codex.ts";

const workspace = "/opt/workbench/workspace";
const run = (command, signal = AbortSignal.timeout(25000)) =>
  new Workbench(workspace, signal, { approve: async () => true }).call("run_shell", { command });
const text = (result) => result.contentItems[0].text;

test("non-root supervisor runs Python, Node, npm build/test and produces a usable archive", async () => {
  assert.equal(process.getuid(), 1000);
  const result = await run(`set -e
mkdir -p outputs
python3 -c 'print(6*7)' > answer
echo '{"scripts":{"build":"cp answer built","test":"node --test test.js"}}' > package.json
echo "console.log(require('node:fs').readFileSync('built','utf8'))" >test.js
npm run build && npm test
zip -q outputs/project.zip built`);
  assert.equal(result.success, true, text(result));
  assert.match(text(result), /42/);
  assert.equal(discoverOutputs(workspace + "/outputs")[0].name, "project.zip");
  assert.ok(readFileSync(workspace + "/outputs/project.zip").length > 20);
});
test("kernel blocks process escalation, filesystem escape, inherited secrets and local sockets", async () => {
  mkdirSync("/home/node/.vela/home", { recursive: true });
  writeFileSync("/home/node/.vela/home/auth.json", "private");
  process.env.TEST_SECRET = "private";
  const result = await run(`python3 - <<'PY'
import os, socket
assert os.getuid() == os.geteuid() == 1001
assert 'TEST_SECRET' not in os.environ
for path in ['/home/node/.vela/home/auth.json', '/proc/1/environ', '/proc/self/fd/3', '/opt/vela/src/server.ts', '../../etc/passwd']:
  assert not os.path.exists(path), path
for operation in [lambda: os.kill(1,0), lambda: os.setuid(0), lambda: os.setpgid(0,0), os.setsid, lambda: socket.socket(socket.AF_UNIX), lambda: socket.socket(socket.AF_INET), lambda: socket.socket(socket.AF_INET6)]:
  try: operation()
  except PermissionError: continue
  raise AssertionError()
print("isolated")
PY`);
  assert.equal(result.success, true, text(result));
  assert.match(text(result), /isolated/);
});
test("runner bounds output, rejects failure and reaps descendants even after cancel", async () => {
  const failure = await run("echo actual; exit 7");
  assert.equal(failure.success, false);
  assert.match(text(failure), /7.*actual/s);
  const flood = await run("yes | head -c 90000");
  assert.ok(text(flood).length < 1600);
  assert.match(text(flood), /truncat/);
  assert.equal((await run("(sleep 1; touch leaked) >/dev/null 2>&1 &")).success, true);
  const controller = new AbortController();
  const pending = run("touch ready; sleep 1; touch late", controller.signal);
  for (let i = 0; i < 50 && !existsSync(workspace + "/ready"); i++) await delay(20);
  assert.equal(existsSync(workspace + "/ready"), true);
  controller.abort();
  await assert.rejects(pending);
  await delay(1200);
  for (const file of ["late", "leaked"]) assert.equal(existsSync(workspace + "/" + file), false);
});
test("offline installation uses approved tarball, skips install scripts and loads the dependency", async () => {
  mkdirSync("/tmp/package");
  writeFileSync(
    "/tmp/package/package.json",
    JSON.stringify({
      name: "proof",
      version: "1.0.0",
      main: "index.js",
      scripts: { install: "touch /workspace/ran-script" },
    }),
  );
  writeFileSync("/tmp/package/index.js", "module.exports=37");
  const tgz = execFileSync("tar", ["czf", "-", "-C", "/tmp", "package"]);
  const tools = new Workbench(workspace, AbortSignal.timeout(20000), {
    approve: async () => true,
    download: async () => tgz,
  });
  const mismatch = await tools.call("npm_install", { package: "other@1.0.0" });
  assert.equal(mismatch.success, false);
  assert.equal(existsSync(workspace + "/node_modules/proof"), false);
  const receipt = await tools.call("npm_install", { package: "proof@1.0.0" });
  assert.equal(receipt.success, true, text(receipt));
  assert.equal(existsSync(workspace + "/ran-script"), false);
  const result = await run(`node -p 'require("proof")'`);
  assert.equal(result.success, true, text(result));
  assert.match(text(result), /37/);
});
test("regular output tool and shell share project files", async () => {
  const tools = new Workbench(workspace, AbortSignal.timeout(5000));
  assert.ok((await tools.call("write_output", { filename: "two.txt", text: "from output tool" })).success);
  const result = await run("cat outputs/two.txt");
  assert.equal(result.success, true, text(result));
  assert.match(text(result), /from output tool/);
});
test("resource ceilings and inaccessible supervisor directories survive subprocesses", async () => {
  const result = await run(`python3 - <<'PY'
import resource,os
for code,limit in [(resource.RLIMIT_CPU,12),(resource.RLIMIT_FSIZE,67108864),(resource.RLIMIT_NPROC,40),(resource.RLIMIT_NOFILE,256)]:
  assert resource.getrlimit(code)[1] == limit
os.symlink('/home/node/.vela/home/auth.json','unsafe')
assert not os.path.exists("unsafe")
print("bounded")
PY`);
  assert.equal(result.success, true, text(result));
  assert.match(text(result), /bounded/);
  const tools = new Workbench(workspace, AbortSignal.timeout(5000));
  assert.equal((await tools.call("read_file", { path: "unsafe" })).success, false);
});

test("real app-server stages approved binary copy and returns its receipt to loopback Responses", async (t) => {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push(JSON.parse(body));
    res.writeHead(200, { "content-type": "text/event-stream" }).end(fixture.replies[calls.length - 1]);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await server[Symbol.asyncDispose]();
  });
  const bridge = new CodexBridge(
    workspace,
    "/home/node/.vela/home",
    "http://127.0.0.1:" + server.address().port + "/v1",
  );
  const { Executions } = await import("/opt/vela/src/executions.ts");
  const { createHash, randomBytes } = await import("node:crypto");
  const data = randomBytes(64);
  const sha256 = createHash("sha256").update(data).digest("hex");
  const path = "inbox/current/01/sample.bin";
  const approvals = [];
  const runtime = new Executions("/tmp/app-server-files", workspace, bridge, async (url, init) => {
    const command = JSON.parse(init.body);
    if (url.endsWith("/events"))
      return Response.json({ acknowledgedThrough: command.events.at(-1).sourceSequence });
    if (url.endsWith("/inputs")) {
      assert.equal(command.batch, "current");
      if (command.index === undefined) return Response.json([{ path, size: data.length, sha256 }]);
      assert.equal(command.index, 0);
      assert.equal(command.part, 0);
      return new Response(data);
    }
    assert.ok(url.endsWith("/control"));
    if (command.op !== "interact") return Response.json({ state: "running" });
    assert.deepEqual(command.request, { name: "run_shell", arguments: { command: fixture.command } });
    approvals.push(command.id);
    return Response.json({ state: approvals.length === 1 ? "approved" : "denied" });
  });
  t.after(() => runtime.close());
  const turnId = crypto.randomUUID();
  const executionId = "turn-" + turnId + "-g1";
  const submission = {
    executionId,
    turnId,
    threadId: crypto.randomUUID(),
    generation: 1,
    sandboxGeneration: 1,
    bootId: crypto.randomUUID(),
    model: fixture.model,
    text: "copy attachment and calculate",
    modelToken: crypto.randomUUID(),
    controlToken: crypto.randomUUID(),
    inputToken: crypto.randomUUID(),
    eventToken: crypto.randomUUID(),
  };
  runtime.submit(submission);
  for (let i = 0; i < 1000 && !runtime.get(executionId).delivered; i++) await delay(20);
  const result = runtime.get(executionId);
  assert.ok(result.delivered);
  assert.equal(result.status, "succeeded");
  assert.equal(result.outputs.length, 1);
  assert.equal(result.outputs[0].name, "receipt.bin");
  assert.equal(result.outputs[0].sha256, sha256);
  assert.deepEqual(readFileSync(runtime.output(executionId, 0).path), data);
  assert.equal(existsSync(workspace + "/" + path), false);
  assert.deepEqual(runtime.submit(submission), result);
  assert.equal(approvals.length, 1);
  assert.equal(calls.length, 2);
  const receipt = calls[1].input.at(-1);
  assert.equal(receipt.call_id, "image_test");
  assert.match(JSON.stringify(receipt.output), /221/);
});

test("npm ci installs a verified transitive scoped dependency inside a project without scripts or config", async () => {
  const { createHash } = await import("node:crypto");
  const packageFiles = new Map();
  function dependency(name, code, dependencies = {}) {
    const dir = "/tmp/" + name.split("/").pop();
    mkdirSync(dir + "/package", { recursive: true });
    const version = "1.0.0";
    const manifest = {
      name,
      version,
      dependencies,
      scripts: { install: "touch /workspace/ci-script" },
      main: "index.js",
    };
    writeFileSync(dir + "/package/package.json", JSON.stringify(manifest));
    writeFileSync(dir + "/package/index.js", code);
    const tgz = execFileSync("tar", ["czf", "-", "-C", dir, "package"]);
    const path = "/" + name + "/-/" + name.split("/").pop() + "-" + version + ".tgz";
    packageFiles.set(path, tgz);
    return {
      version,
      resolved: "https://registry.npmjs.org" + path,
      dependencies,
      integrity: "sha512-" + createHash("sha512").update(tgz).digest("base64"),
    };
  }
  const project = { name: "fixture", version: "1.0.0", dependencies: { app: "^1.0.0" } };
  const lock = {
    lockfileVersion: 3,
    packages: {
      "": project,
      "node_modules/app": dependency("app", 'module.exports=require("@fixture/base")+1', {
        "@fixture/base": "1.0.0",
      }),
      "node_modules/@fixture/base": dependency("@fixture/base", "module.exports=40"),
    },
  };
  const dir = workspace + "/demo";
  mkdirSync(dir);
  chmodSync(dir, 0o770);
  const path = "demo/package-lock.json";
  writeFileSync(
    dir + "/package.json",
    JSON.stringify({ ...project, scripts: { install: "touch /workspace/ci-script" } }),
  );
  writeFileSync(dir + "/.npmrc", "registry=http://127.0.0.1/\ndry-run=true\n");
  writeFileSync(workspace + "/" + path, JSON.stringify(lock));
  let tamper = true;
  const tools = new Workbench(workspace, AbortSignal.timeout(25000), {
    approve: async (request) => request.name === "npm_ci" && request.arguments.packageCount === "2",
    download: async (url) => {
      const value = packageFiles.get(new URL(url).pathname);
      if (!value) throw Error();
      return tamper ? Buffer.concat([value, Buffer.from("modified")]) : value;
    },
  });
  assert.equal((await tools.call("npm_ci", { path })).success, false);
  assert.equal(existsSync(dir + "/node_modules"), false);
  tamper = false;
  const receipt = await tools.call("npm_ci", { path });
  assert.equal(receipt.success, true, text(receipt));
  assert.equal(existsSync(workspace + "/ci-script"), false);
  assert.equal(readFileSync(workspace + "/" + path, "utf8"), JSON.stringify(lock));
  const output = await run(`cd demo && node -p 'require("app")'`);
  assert.equal(output.success, true, text(output));
  assert.match(text(output), /41/);
});
