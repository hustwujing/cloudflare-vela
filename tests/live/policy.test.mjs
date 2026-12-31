import test from "node:test";
import { userArtifacts } from "./lifecycle.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { allow, origin } from "./parallel.mjs";
import { fileURLToPath } from "node:url";

test("the target is the hosted Vela staging entry and the suite refuses accidental launch", () => {
  assert.equal(origin, "https://vela-trial.example.invalid");
  for (const [suite, env] of [
    ["parallel", {}],
    ["lifecycle", { VELA_TARGET: "production", VELA_LIVE: "explicit" }],
    ["parallel", { VELA_TARGET: "staging" }],
    ["../foo", { VELA_TARGET: "staging", VELA_LIVE: "explicit" }],
  ]) {
    const r = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./run.mjs", import.meta.url)), suite, "guard-01"],
      {
        env: { ...env, VELA_GATE_FILE: "/nonexistent" },
        encoding: "utf8",
      },
    );
    assert.equal(r.status, 2);
  }
});
test("the only approvable shell request is an exact pending pwd at the primary", () => {
  const req = {
    id: randomUUID(),
    status: "pending",
    expiresAt: Date.now() + 10000,
    request: { name: "run_shell", arguments: { command: "pwd" } },
  };
  assert(allow(req, "B"));
  for (const patch of [
    { id: "not-a-card" },
    { node: { id: "a" } },
    { status: "expired" },
    { expiresAt: Date.now() },
    { request: { name: "run_shell", arguments: { command: "pwd\n" } } },
    { request: { name: "run_shell", arguments: { command: "pwd", extra: true } } },
    { request: { name: "npm_install", arguments: { package: "example" } } },
  ]) {
    assert.equal(allow({ ...req, ...patch }, "B"), false);
  }
  assert.equal(allow(req, "A", "question"), false);
});
test("reject unknown or substituted questions, unexpected choices and nonparked receipts", () => {
  const q = {
    id: randomUUID(),
    status: "pending",
    expiresAt: null,
    request: { name: "ask_user", arguments: { question: "A", choices: [] } },
  };
  assert(allow(q, "A", "A", true));
  assert(!allow(q, "A", "B", true));
  assert(!allow(q, "A", "A"));
  q.request.arguments.choices = ["none"];
  assert(!allow(q, "A", "A", true));
});
test("one output appears on both message rows, never count it twice or hide a genuine republication", () => {
  const file = { name: "out.txt", artifactId: "one" };
  const rows = [
    { role: "user", artifacts: [file] },
    { role: "assistant", artifacts: [file] },
  ];
  assert.deepEqual(userArtifacts(rows), [file]);
  assert.equal(
    userArtifacts([...rows, { role: "user", artifacts: [{ ...file, artifactId: "two" }] }]).length,
    2,
  );
});

test("a third primary actually starts before either independent decision is released", async () => {
  const { thirdAdmission } = await import("./parallel.mjs");
  const waiting = { decisions: 1, status: "waiting", idle: false, admission: { status: "running" } };
  const rows = [waiting, waiting, { admission: { status: "running", position: null, priority: 1 } }];
  const ticket = { status: "running", position: null, priority: 1 };
  const info = { nodes: [{ startedAt: 50 }] };
  assert(thirdAdmission(rows, ticket, info, 40));
  for (const bad of [
    (s) => (s.rows[0].decisions = 0),
    (s) => (s.rows[1].idle = true),
    (s) => (s.rows[2].admission.status = "queued"),
    (s) => (s.ticket.position = 1),
    (s) => (s.ticket.priority = 2),
    (s) => (s.info.nodes[0].startedAt = null),
    (s) => (s.info.nodes[0].startedAt = 31),
  ]) {
    const x = structuredClone({ rows, ticket, info });
    bad(x);
    assert(!thirdAdmission(x.rows, x.ticket, x.info, 40));
  }
});

test("three-way overlap ends at the earliest physical completion, including C", async () => {
  const { overlapMs } = await import("./parallel.mjs");
  const a = { startedAt: 5, endedAt: 50 };
  const b = { startedAt: 10, endedAt: 70 };
  const c = { startedAt: 30, endedAt: 37 };
  assert.equal(overlapMs([a, b, c]), 7);
  assert.equal(overlapMs([a, b, { ...c, endedAt: 55 }]), 20);
  assert.equal(overlapMs([a, { ...b, endedAt: 32 }, c]), 2);
  for (const invalid of [
    { startedAt: 50, endedAt: 60 },
    { startedAt: 51, endedAt: 60 },
    { startedAt: null, endedAt: 37 },
    { startedAt: 32, endedAt: null },
  ])
    assert.throws(() => overlapMs([a, b, invalid]), /interval overlap/);
});
