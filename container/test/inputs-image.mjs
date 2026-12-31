import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Workbench, workspaceRoot } from "/opt/vela/src/workbench.ts";
import { materializeInputs } from "/opt/vela/src/inputs.ts";
const bytes = Buffer.alloc(8388611, 255);
const paths = ["inbox/current/01/中文.bin", "project/src/data", "upstream/a/file"];
const send = async (_, init) => {
  const { index, part } = JSON.parse(init.body);
  if (index === undefined)
    return Response.json(
      paths.map((path) => ({
        path,
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      })),
    );
  return new Response(bytes.subarray(part * 8388608, (part + 1) * 8388608));
};
const signal = AbortSignal.timeout(15000);
await materializeInputs(workspaceRoot, "current", "fixture", signal, send);
const result = await new Workbench(workspaceRoot, signal, { approve: async () => true }).call("run_shell", {
  command:
    "set -e; test $(id -u) = 1001; test $(id -g) = 1000; test $(stat -c %a project/src/data) = 660; test $(stat -c %a project/src) = 770; diff inbox/current/01/中文.bin upstream/a/file; diff upstream/a/file project/src/data; printf changed > project/src/data; echo ok",
});
assert.equal(result.success, true, JSON.stringify(result));
assert.equal(readFileSync(workspaceRoot + "/project/src/data", "utf8"), "changed");
console.log("verified Linux jailed file access");

// A shell-owned tree must be writable by the supervisor before snapshot
// promotion. Exercise a failed turn and two successive publishable turns.
import { Executions } from "/opt/vela/src/executions.ts";
import { setTimeout as delay } from "node:timers/promises";
let restored = false;
const data = Buffer.from("version-one");
const runtime = new Executions(
  "/tmp/two-turn-files",
  workspaceRoot,
  {
    async *start({ text, signal }) {
      const tool = new Workbench(workspaceRoot, signal, { approve: async () => true });
      const command =
        text === "unsafe"
          ? "set -e; mkdir project/shell; printf old > project/shell/file; chmod 755 project/shell"
          : text === "publish"
            ? "set -e; chmod 770 project/shell; printf version-one > project/shell/file"
            : "set -e; test $(cat project/shell/file) = version-one; printf version-two > project/shell/file";
      const result = await tool.call("run_shell", { command });
      assert.equal(result.success, true);
      yield { method: "turn/completed", params: { turn: { status: "completed" } } };
    },
  },
  async (url, init) => {
    const req = JSON.parse(init.body);
    if (url.endsWith("/events"))
      return Response.json({ acknowledgedThrough: req.events.at(-1).sourceSequence });
    if (req.index === undefined)
      return Response.json(
        restored
          ? [
              {
                path: "project/shell/file",
                size: data.length,
                sha256: createHash("sha256").update(data).digest("hex"),
              },
            ]
          : [],
      );
    return new Response(data);
  },
);
async function run(turnId) {
  const executionId = "turn-" + turnId + "-g1";
  runtime.submit({
    turnId,
    executionId,
    generation: 1,
    threadId: "t",
    bootId: "boot",
    sandboxGeneration: 1,
    model: "gpt-oss-20b",
    text: turnId,
    eventToken: crypto.randomUUID(),
    modelToken: crypto.randomUUID(),
    inputToken: crypto.randomUUID(),
  });
  for (let i = 0; i < 500 && !runtime.get(executionId)?.delivered; i++) await delay(10);
  return runtime.get(executionId);
}
try {
  const unsafe = await run("unsafe");
  assert.equal(unsafe.status, "failed");
  assert.deepEqual(unsafe.project.files, []);
  const first = await run("publish");
  assert.equal(first.status, "succeeded");
  assert.equal(readFileSync(runtime.output(first.executionId, 0, true).path, "utf8"), "version-one");
  restored = true;
  const next = await run("next");
  assert.equal(next.status, "succeeded");
  assert.equal(readFileSync(runtime.output(next.executionId, 0, true).path, "utf8"), "version-two");
  console.log("verified project permissions and cross-turn rematerialization");
} finally {
  runtime.close();
}
