import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { materializeInputs } from "../src/inputs.ts";

const sha = (v: Buffer) => createHash("sha256").update(v).digest("hex");
const original = Buffer.alloc(8388608, 255),
  tail = Buffer.from([0, 1]);
const data = Buffer.concat([original, tail]);
function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "inputs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = [
    { path: "inbox/current/01/a.bin", size: data.length, parts: [sha(original), sha(tail)] },
    { path: "inbox/current/02/a.bin", size: 0, parts: [] },
    { path: "upstream/a/result", size: data.length, sha256: sha(data) },
    { path: "project/test", size: data.length, sha256: sha(data) },
  ];
  let retry = true;
  const send: typeof fetch = async (_, init) => {
    const { index, part } = JSON.parse(String(init?.body));
    if (index === undefined) return Response.json(files);
    if (retry) {
      retry = false;
      return new Response(null, { status: 503 });
    }
    return new Response(part ? tail : original);
  };
  const progress: number[] = [];
  const run = () =>
    materializeInputs(root, "current", "token", new AbortController().signal, send, (n) => progress.push(n));
  return { root, files, run, progress };
}
test("materializes named binary parts atomically with retries and progress", async (t) => {
  const { root, run, progress, files } = fixture(t);
  await run();
  for (const f of files) {
    const path = join(root, f.path);
    assert.deepEqual(readFileSync(path), f.size ? data : Buffer.alloc(0));
    assert.equal(statSync(path).mode & 0o777, 0o660);
  }
  assert.equal(progress.at(-1), data.length * 3);
  assert.ok(progress.includes(original.length));
});
test("rejects path escapes, existing files, unsafe parents, corrupt parts and full digest mismatches", async (t) => {
  const { root, run, files } = fixture(t);
  const path = files[0].path;
  for (const bad of ["inbox/current/01/../x", "inbox/other/01/a", "/tmp/bad", "outputs/f"]) {
    files[0].path = bad;
    await assert.rejects(run);
  }
  files[0].path = path;
  symlinkSync(tmpdir(), join(root, "inbox"));
  await assert.rejects(run);
  rmSync(join(root, "inbox"));
  files[0].parts![1] = "0".repeat(64);
  await assert.rejects(run);
  assert.ok(!existsSync(join(root, path)));
  files.splice(0, 2);
  files[0].sha256 = "0".repeat(64);
  await assert.rejects(run);
  assert.ok(!existsSync(join(root, files[0].path)));
  files.splice(0, 1);
  mkdirSync(join(root, "project"), { recursive: true });
  writeFileSync(join(root, "project/test"), "untracked");
  await assert.rejects(run);
  assert.equal(readFileSync(join(root, "project/test"), "utf8"), "untracked");
});

test("runtime stages edits and deletions separately, restores authoritative revisions and preserves untracked files", async (t) => {
  const { Executions } = await import("../src/executions.ts");
  const { setTimeout: delay } = await import("node:timers/promises");
  const { root } = fixture(t);
  const ws = join(root, "workspace"),
    path = (p: string) => join(ws, p);
  const bytes = Buffer.from("input");
  const source = { size: bytes.length, sha256: sha(bytes) };
  let files = ["project/changed", "project/deleted", "project/kept", "inbox/current/01/raw"].map((path) => ({
    ...source,
    path,
  }));
  let round = 0;
  const runtime = new Executions(
    join(root, "state"),
    ws,
    {
      async *start() {
        round++;
        if (round === 1) {
          assert.equal(readFileSync(path("inbox/current/01/raw"), "utf8"), "input");
          writeFileSync(path("project/changed"), "updated");
          rmSync(path("project/deleted"));
          writeFileSync(path("outputs/answer"), "output");
          writeFileSync(path("loose"), "mine");
          mkdirSync(path("project/node_modules"));
          writeFileSync(path("project/node_modules/pkg"), "dep");
        } else {
          assert.ok(!existsSync(path("project/changed")));
          assert.equal(readFileSync(path("project/new"), "utf8"), "input");
          assert.equal(readFileSync(path("loose"), "utf8"), "mine");
          assert.equal(readFileSync(path("project/node_modules/pkg"), "utf8"), "dep");
        }
        yield { method: "turn/completed", params: { turn: { status: "completed" } } };
      },
    },
    async (url, init) => {
      const payload = JSON.parse(String(init?.body));
      if (String(url).endsWith("/events"))
        return Response.json({ acknowledgedThrough: payload.events.at(-1).sourceSequence });
      return payload.index === undefined ? Response.json(files) : new Response(bytes);
    },
  );
  t.after(() => runtime.close());
  const run = async (turnId: string) => {
    const executionId = "turn-" + turnId + "-g1";
    runtime.submit({
      turnId,
      executionId,
      generation: 1,
      threadId: "t",
      bootId: "boot",
      sandboxGeneration: 1,
      model: "gpt-oss-20b",
      text: "task",
      eventToken: crypto.randomUUID(),
      modelToken: crypto.randomUUID(),
      inputToken: crypto.randomUUID(),
    });
    for (let i = 0; i < 300 && !runtime.get(executionId)?.delivered; i++) await delay(10);
    return runtime.get(executionId)!;
  };
  const first = await run("one");
  assert.equal(first.status, "succeeded");
  assert.deepEqual(
    first.project.files.map((f) => f.name),
    ["changed"],
  );
  assert.deepEqual(first.project.deleted, ["deleted"]);
  assert.equal(first.outputs[0].name, "answer");
  assert.equal(readFileSync(runtime.output(first.executionId, 0, true)!.path, "utf8"), "updated");
  assert.ok(!existsSync(path("inbox/current")));
  files = [{ ...source, path: "project/new" }];
  const second = await run("two");
  assert.equal(second.status, "succeeded");
  assert.deepEqual(second.project, { files: [], deleted: [] });
});

test("does not claim an existing transfer directory or remove untracked files", async (t) => {
  const { root, run } = fixture(t);
  mkdirSync(join(root, "inbox/current"), { recursive: true });
  writeFileSync(join(root, "inbox/current/keep"), "mine");
  await assert.rejects(run);
  assert.equal(readFileSync(join(root, "inbox/current/keep"), "utf8"), "mine");
});
