import {
  checkDecision,
  restrictedFork,
  fileMatches,
  publicationGate,
  deliveryAttempts,
} from "./contracts.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  ORIGIN,
  approveQuestion,
  assignment,
  budget,
  command,
  gateHop,
  matchesPlan,
  oneShot,
  parkedChild,
  sameOrigin,
  validLookup,
  wrongSibling,
  openChild,
  scenarios,
  standard,
} from "./guards.mjs";

const turn = randomUUID();
function sample(name = "pause") {
  const job = assignment(name);
  const plan = {
    ...job.plan,
    turnId: turn,
    status: "awaiting_confirmation",
    version: 1,
    run: 1,
    digest: "a".repeat(64),
    expiresAt: Date.now() + 90000,
    nodes: job.plan.nodes.map((n) => ({ ...n, status: "pending", attempt: 1 })),
  };
  return { job, plan };
}

test("fixed HTTPS host and no alternate origin, userinfo, port or redirect", () => {
  assert(sameOrigin(ORIGIN + "/tasks"));
  for (const url of [
    "http://vela-trial.example.invalid/",
    ORIGIN + ".example.org/",
    ORIGIN + ":444/",
    "https://test@vela-trial.example.invalid/",
    "https://example.org/",
    "/api/threads",
  ])
    assert(!sameOrigin(url));
  assert(!sameOrigin(ORIGIN, true));
});

test("approval requires the entire current synthetic assignment", () => {
  const { plan, job } = sample();
  assert(matchesPlan(plan, job.plan, turn));
  for (const edit of [
    (p) => p.nodes.pop(),
    (p) => (p.nodes[0].id = "other"),
    (p) => (p.title += " changed"),
    (p) => p.nodes[2].dependsOn.pop(),
    (p) => (p.nodes[1].task += " run something"),
    (p) => (p.nodes[0].model = "other"),
    (p) => (p.nodes[1].role = "reviewer"),
    (p) => (p.nodes[1].source = "candidates"),
    (p) => p.nodes[1].tokenLimit++,
    (p) => p.nodes[0].attempt++,
    (p) => (p.nodes[0].history = [{}]),
    (p) => p.version++,
    (p) => p.run++,
    (p) => (p.nodes[0].status = "running"),
    (p) => (p.turnId = randomUUID()),
    (p) => (p.digest = "invalid"),
    (p) => (p.expiresAt = Date.now()),
    (p) => (p.nodes[0].cancelling = true),
  ]) {
    const changed = structuredClone(plan);
    edit(changed);
    assert(!matchesPlan(changed, job.plan, turn));
  }
  assert.deepEqual(command(plan), { turnId: turn, digest: plan.digest, version: 1 });
});

test("only answer the same previously observed pending child question after parking", () => {
  const { job } = sample();
  const card = {
    id: randomUUID(),
    status: "pending",
    node: { id: "alpha", version: 1, turnId: turn },
    expiresAt: null,
    request: { name: "ask_user", arguments: { question: job.question, choices: [] } },
  };
  const valid = (c) => approveQuestion(c, job, turn, card.id);
  assert(valid(card));
  for (const edit of [
    (c) => (c.node.turnId = randomUUID()),
    (c) => (c.node.id = "beta"),
    (c) => c.node.version++,
    (c) => (c.id = randomUUID()),
    (c) => c.request.arguments.choices.push("x"),
    (c) => (c.request.arguments.question += " extra"),
    (c) => (c.request.arguments.command = "pwd"),
    (c) => (c.request.name = "run_shell"),
    (c) => (c.status = "approved"),
    (c) => (c.expiresAt = Date.now() - 1),
    (c) => delete c.node,
  ]) {
    const changed = structuredClone(card);
    edit(changed);
    assert(!valid(changed));
  }
  assert(!approveQuestion(card, sample("node-cancel").job, turn, card.id));
  assert(!JSON.stringify(job.plan).includes(job.answer));
});

test("one exact browser mutation ticket, never resubmit after ambiguous delivery", () => {
  const body = { ...command(sample().plan), run: 1 };
  const path = "/api/threads/" + randomUUID() + "/dags/cancel";
  const ticket = oneShot(path, body);
  assert(!ticket.consume("/api/threads/other/dags/cancel", body, randomUUID()));
  assert(!ticket.consume(path, { ...body, run: 2 }, randomUUID()));
  assert(!ticket.consume(path, body, ""));
  assert(ticket.consume(path, body, randomUUID()));
  assert(!ticket.consume(path, body, randomUUID()));
});

test("case budgets fit and reserve room before more decisions", () => {
  assert(standard.filter((k) => k !== "role-isolation").reduce((a, k) => a + scenarios[k], 0) <= budget);
  assert.equal(budget, 50);
  assert.throws(() => assignment("unknown"));
  const { job } = sample("budget-failure");
  assert.equal(job.plan.nodes[0].tokenLimit, 1);
  assert(job.plan.nodes.slice(1).every((n) => n.tokenLimit === 50000));
});

test("only allow the native gate form return, tied to its immediate request", () => {
  const target = { url: ORIGIN + "/tasks", method: "GET" };
  assert(gateHop(target, "one", "one"));
  assert(!gateHop(target, undefined, undefined));
  assert(!gateHop(target, "one", "two"));
  assert(!gateHop({ ...target, method: "POST" }, "one", "one"));
  assert(!gateHop({ ...target, url: ORIGIN + "/tasks?x" }, "one", "one"));
  assert(!gateHop({ ...target, url: "https://example.org/tasks" }, "one", "one"));
});

test("parked child remains running in the scheduler while its physical successor queues", () => {
  const checkpoint = {
    id: "first",
    nodeId: "alpha",
    state: "checkpoint",
    waits: [{ action: "ask_user", status: "pending", parked: true, expiresAt: null }],
  };
  const next = {
    id: "next",
    nodeId: "alpha",
    state: "running",
    physicalState: "queued",
    startedAt: null,
    continuation: true,
  };
  const view = {
    phase: "paused",
    nodes: [checkpoint, next],
    edges: [{ kind: "checkpoint", from: "first", to: "next" }],
  };
  assert(parkedChild(view));
  for (const edit of [
    (s) => (s.nodes[1].physicalState = "running"),
    (s) => (s.nodes[1].startedAt = 10),
    (s) => (s.nodes[0].waits[0].parked = false),
    (s) => s.edges.pop(),
    (s) => (s.nodes[1].nodeId = "beta"),
    (s) => (s.phase = "pausing"),
    (s) => (s.nodes[1].continuation = false),
  ]) {
    const changed = structuredClone(view);
    edit(changed);
    assert(!parkedChild(changed));
  }
});

test("revision fits the API and retains the exact assignments", () => {
  const f = assignment("revise-reject");
  assert(f.revision.length <= 500 && Buffer.byteLength(JSON.stringify(f.revision)) - 2 <= 900);
  assert(f.revision.includes(f.revised.title));
  assert.notEqual(f.revised.title, f.plan.title);
  assert.deepEqual(f.revised.nodes, f.plan.nodes);
});

test("read-only result lookup is allowed only on this turn's real primary summary", () => {
  const v = {
    turnId: turn,
    versions: [{ version: 1, status: "resuming" }],
    nodes: [{ id: "primary.2", role: "primary", mode: "summary", version: 1 }],
  };
  const round = {
    action: "get_dag_results",
    segmentId: "primary.2",
    role: "primary",
    version: 1,
    nodeId: null,
  };
  assert(validLookup(round, v, turn));
  assert(!validLookup(round, v, randomUUID()));
  for (const action of ["run_shell", "write_output", "read_source", "https_get", "ask_user", "npm_install"])
    assert(!validLookup({ ...round, action }, v, turn));
  for (const field of [{ segmentId: "v1.alpha.1" }, { nodeId: "alpha" }, { role: "worker" }, { version: 2 }])
    assert(!validLookup({ ...round, ...field }, v, turn));
  for (const edit of [
    (x) => (x.nodes[0].mode = "primary"),
    (x) => (x.nodes[0].role = "worker"),
    (x) => (x.nodes[0].nodeId = "test"),
    (x) => (x.nodes[0].version = 2),
    (x) => (x.versions[0].status = "awaiting_confirmation"),
  ]) {
    const broken = structuredClone(v);
    edit(broken);
    assert(!validLookup(round, broken, turn));
  }
});

test("invalid invocation exits before any credential or network access", async () => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const run = fileURLToPath(new URL("./run.mjs", import.meta.url));
  for (const [target, live, args] of [
    ["other", "explicit", ["example"]],
    ["staging", "wrong", ["example"]],
    ["staging", "explicit", ["../unsafe"]],
    ["staging", "explicit", ["safe", "unknown"]],
    ["staging", "explicit", ["safe", "success", "success"]],
  ]) {
    const result = spawnSync(process.execPath, [run, ...args], {
      env: { VELA_GATE_FILE: "unused", VELA_LIVE: live, VELA_TARGET: target },
      encoding: "utf8",
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Opt in to staging only/);
  }
});

test("the sibling cannot ask or receive the first worker’s question", () => {
  const job = assignment("role-isolation");
  const card = {
    id: randomUUID(),
    node: { id: "beta", turnId: turn, version: 1 },
    status: "pending",
    expiresAt: Date.now() + 60000,
    request: { name: "ask_user", arguments: { question: job.question, choices: [] } },
  };
  assert(job.plan.nodes[0].task.includes(job.question));
  assert(!job.plan.nodes[1].task.includes(job.question));
  assert(wrongSibling(card, job, turn));
  assert(!wrongSibling({ ...card, node: { ...card.node, id: "alpha" } }, job, turn));
  assert(!wrongSibling(card, job, randomUUID()));
  assert(!approveQuestion({ ...card, expiresAt: null }, job, turn, card.id));
  for (const name of ["node-cancel", "group-cancel"]) {
    assert(!assignment(name).plan.nodes.some((n) => n.task.includes("ask_user")));
  }
});

test("active group cancellation requires an exact live card and matching child permit", () => {
  const job = assignment("active-group-cancel");
  assert(job.plan.nodes.slice(0, 2).every((n) => n.task.includes(job.question)));
  const card = {
    id: randomUUID(),
    node: { id: "beta", turnId: turn, version: 1 },
    status: "pending",
    expiresAt: Date.now() + 15000,
    request: { name: "ask_user", arguments: { question: job.question, choices: [] } },
  };
  const receipt = { action: "ask_user", nodeId: "beta", version: 1, adapter: "accepted" };
  assert(openChild(card, [receipt], job, turn));
  assert(!wrongSibling(card, job, turn));
  assert(!approveQuestion(card, job, turn, card.id));
  assert(!openChild(card, [], job, turn));
  assert(!openChild(card, [{ ...receipt, nodeId: "alpha" }], job, turn));
  assert(!openChild(card, [{ ...receipt, adapter: "rejected" }], job, turn));
  assert(!openChild(card, [receipt], job, randomUUID()));
  assert(!openChild({ ...card, status: "approved" }, [receipt], job, turn));
});

test("declared grants, selected inputs and summary restrictions are pinned before confirmation", () => {
  const { job, plan } = sample("pause");
  assert.deepEqual(
    job.plan.nodes.map((n) => n.tools),
    [["ask_user"], [], []],
  );
  assert.deepEqual(
    job.plan.nodes.map((n) => n.inputs),
    [[], [], ["upstream:alpha", "upstream:beta"]],
  );
  for (const edit of [
    (p) => p.nodes[1].tools.push("ask_user"),
    (p) => p.nodes[0].inputs.push("root_user"),
    (p) => p.nodes[0].tools.push("run_shell"),
    (p) => p.nodes[2].inputs.pop(),
    (p) => delete p.nodes[0].outputs,
    (p) => (p.summaryFile = "extra.txt"),
  ]) {
    const copy = structuredClone(plan);
    edit(copy);
    assert(!matchesPlan(copy, job.plan, turn));
  }
});
test("review and correction never authorize broader delivery or model tools", () => {
  for (const name of ["csv-review", "csv-missing", "csv-malformed"]) {
    const { job, plan } = sample(name);
    assert.deepEqual(job.plan.nodes[0].tools, ["write_output"]);
    assert(matchesPlan(plan, job.plan, turn));
    for (const edit of [
      (p) => (p.nodes[0].outputs[0].minRows = 1),
      (p) => (p.nodes[0].outputs[0].required = false),
      (p) => p.nodes[1].tools.push("write_output"),
    ]) {
      const copy = structuredClone(plan);
      edit(copy);
      assert(!matchesPlan(copy, job.plan, turn));
    }
  }
});

test("terminal reject consumes no continuation; rejects hidden model round", () => {
  const run = {
    plans: [{ run: 1, version: 1, status: "rejected", turnId: "test" }],
    view: {
      turnId: "test",
      nodes: [{ role: "decision", state: "rejected" }],
      rounds: [{ role: "primary", action: "prepare_dag", adapter: "accepted" }],
    },
  };
  assert.equal(checkDecision(run, "reject").calls, 1);
  run.view.rounds.push({ ...run.view.rounds[0], action: "message" });
  assert.throws(() => checkDecision(run, "reject"), /unauthorized-call/);
});
test("direct is only a message and replan requires an unexecuted second proposal", () => {
  const run = {
    plans: [{ run: 1, version: 1, status: "completed", turnId: "test" }],
    view: {
      turnId: "test",
      nodes: [
        { role: "decision", state: "direct", version: 1 },
        { id: "cont", mode: "direct" },
      ],
      rounds: [
        { role: "primary", action: "prepare_dag", adapter: "accepted" },
        { segmentId: "cont", role: "primary", action: "message", adapter: "accepted" },
      ],
    },
  };
  assert.equal(checkDecision(run, "direct").calls, 2);
  run.view.rounds[1].action = "prepare_dag";
  assert.throws(() => checkDecision(run, "direct"), /unauthorized-call/);
  run.plans[0].status = "revised";
  run.plans.push({ ...run.plans[0], version: 2, status: "rejected" });
  run.view.nodes[0].state = "replan";
  run.view.nodes[1].mode = "replan";
  run.view.nodes.push({ role: "decision", state: "rejected", version: 2 });
  assert.equal(checkDecision(run, "replan").plans, 2);
  run.view.nodes.push({ nodeId: "alpha", startedAt: 1 });
  assert.throws(() => checkDecision(run, "replan"), /unexpected-dispatch/);
});
test("wrong sibling, duplicate question, shell and replan cannot pass", () => {
  const rounds = [
    ["prepare_dag"],
    ["ask_user", "alpha"],
    ["message", "beta"],
    ["message", "alpha"],
    ["message", "join"],
    ["message"],
  ].map(([action, nodeId], i) => ({
    action,
    nodeId,
    segmentId: String(i),
    role: nodeId ? "worker" : "primary",
    adapter: "accepted",
  }));
  const view = {
    rounds,
    nodes: [
      { id: "5", mode: "summary" },
      { waits: [{ action: "ask_user", status: "answered", parked: true }] },
    ],
  };
  assert.equal(restrictedFork(view).answers, 1);
  for (const [i, action] of [
    [2, "ask_user"],
    [3, "ask_user"],
    [5, "run_shell"],
    [5, "prepare_dag"],
  ]) {
    const copy = structuredClone(view);
    copy.rounds[i].action = action;
    assert.throws(() => restrictedFork(copy));
  }
});
test("file must match shape, count and exact raw bytes", () => {
  const csv = "tag,value\nA,13\nB,27\n";
  assert.equal(fileMatches(Buffer.from(csv), csv).rows, 2);
  assert.throws(() => fileMatches(Buffer.from(csv + "C,21\n"), csv));
  assert.throws(() => fileMatches(Buffer.from(csv.replace("13", "31")), csv));
});
test("blocked review withholds candidate and all descendants", () => {
  const plan = {
    nodes: [
      { id: "alpha", publication: "blocked" },
      { id: "beta", role: "reviewer", dependsOn: ["alpha"], source: "candidates" },
      { id: "join", dependsOn: ["alpha"], status: "skipped" },
    ],
  };
  const item = { plan, view: { rounds: [] }, expected: "blocked", detail: { text: "", artifacts: [] } };
  assert.equal(publicationGate(item).released, false);
  item.detail.artifacts.push({});
  assert.throws(() => publicationGate(item), /gate-leak/);
  item.detail.artifacts = [];
  item.view.rounds.push({ nodeId: "join" });
  assert.throws(() => publicationGate(item), /gate-leak/);
});
test("released review needs inspect before verdict", () => {
  const plan = {
    nodes: [
      { id: "alpha", status: "succeeded", publication: "approved" },
      {
        id: "beta",
        role: "reviewer",
        status: "succeeded",
        review: { verdict: "approve", candidate: "a".repeat(64) },
        dependsOn: ["alpha"],
        source: "candidates",
      },
      { id: "join", dependsOn: ["alpha"], status: "succeeded" },
    ],
  };
  const review = (action) => ({
    nodeId: "beta",
    role: "reviewer",
    action,
    version: 1,
    adapter: "accepted",
    endedAt: 10,
  });
  const item = {
    plan,
    view: {
      nodes: [
        { nodeId: "beta", endedAt: 12 },
        { nodeId: "join", startedAt: 12 },
      ],
      rounds: [review("inspect_candidates"), review("submit_review"), { nodeId: "join", startedAt: 14 }],
    },
    expected: "approved",
    detail: { artifacts: [{}] },
  };
  assert.equal(publicationGate(item).released, true);
  // A delayed model call at t=14 cannot hide an early physical start at t=11.
  for (const edit of [
    (nodes) => (nodes[1].startedAt = 11),
    (nodes) => (nodes[1].startedAt = null),
    (nodes) => (nodes[0].endedAt = null),
    (nodes) => (nodes[0].endedAt = 0),
    (nodes) => (nodes[1].startedAt = Infinity),
    (nodes) => nodes.shift(),
  ]) {
    const copy = structuredClone(item);
    edit(copy.view.nodes);
    assert.throws(() => publicationGate(copy), /publication/);
  }
  item.view.rounds.shift();
  assert.throws(() => publicationGate(item), /inspection/);
});

test("one isolated repair has real history and matching physical attempt", () => {
  const first = { attempt: 1, error: "delivery_missing", validation: "failed" };
  const last = {
    id: "alpha",
    attempt: 2,
    repair: true,
    status: "succeeded",
    validation: "verified",
    history: [first],
  };
  const plan = { run: 1, nodes: [last] };
  const view = { nodes: [first, last].map((x) => ({ ...x, nodeId: "alpha" })) };
  assert.equal(deliveryAttempts(plan, view, "csv-missing").attempts, 2);
  for (const edit of [
    (x) => x.plan.run++,
    (x) => x.view.nodes.push(x.view.nodes[1]),
    (x) => x.plan.nodes[0].history.pop(),
    (x) => (x.view.nodes[1].repair = false),
    (x) => (x.plan.nodes[0].repair = false),
    (x) => (x.view.nodes[1].validation = "failed"),
  ]) {
    const v = structuredClone({ view, plan });
    edit(v);
    assert.throws(() => deliveryAttempts(v.plan, v.view, "csv-missing"));
  }
});

test("a lagging adapter observation can be reread, but conflicting receipts cannot", async () => {
  const { waitingForObservation } = await import("./ledger.mjs");
  const observed = { status: "completed", adapter: "accepted", action: "prepare_dag", endedAt: 211 };
  assert(waitingForObservation({ ...observed, adapter: null }, observed));
  assert(!waitingForObservation(observed, observed));
  assert(!waitingForObservation({ ...observed, adapter: "rejected" }, observed));
  assert(!waitingForObservation({ ...observed, adapter: null, action: "run_shell" }, observed));
  assert(!waitingForObservation({ ...observed, adapter: null }, { ...observed, adapter: null }));
});

test("one-click trial only permits the two exact paths and a read-only fork", async () => {
  const { channelPlan, channelAnswer, template, expectedDigest } = await import("./home.mjs");
  const spec = template("home-channel");
  const context = { spec, threadId: randomUUID(), turnId: turn, ids: [randomUUID(), randomUUID()] };
  const p = {
    ...structuredClone(spec.plan),
    exampleId: spec.exampleId,
    turnId: turn,
    digest: expectedDigest(context),
    expiresAt: Date.now() + 90000,
    version: 1,
    run: 1,
    status: "awaiting_confirmation",
  };
  for (const node of p.nodes) Object.assign(node, { status: "pending", attempt: 1 });
  assert(!channelPlan(p, { ...context, ids: context.ids.slice().reverse() }));
  assert(!channelPlan(p, { ...context, spec: template("home-capacity") }));
  assert(channelPlan(p, context));
  for (const mutation of [
    (q) => (q.exampleId = "capacity-v1"),
    (q) => (q.digest = "a".repeat(64)),
    (q) => (q.nodes[0].title = "changed"),
    (q) => (q.nodes[0].task = q.nodes[0].task.replace("search.csv", "search.csv.bak")),
    (q) => (q.nodes[1].task = q.nodes[1].task.replace("02/feed.csv", "01/feed.csv")),
    (q) => q.nodes[0].tools.push("run_shell"),
    (q) => (q.nodes[1].task = q.nodes[0].task),
    (q) => q.nodes[1].inputs.push("project"),
    (q) => q.nodes[2].tools.push("read_file"),
    (q) => q.nodes[2].dependsOn.pop(),
    (q) => (q.summaryFile = "report.txt"),
    (q) => (q.nodes[0].task += "; read inbox/current/02/feed.csv"),
    (q) => (q.nodes[0].tokenLimit = 2000000),
    (q) => q.version++,
    (q) => (q.turnId = randomUUID()),
  ]) {
    const q = structuredClone(p);
    mutation(q);
    assert(!channelPlan(q, context));
  }
  assert(channelAnswer("搜索 8%，推荐 5%，搜索更高，高出 3 个百分点"));
  assert(channelAnswer("• 搜索 8%\n• 推荐 5%\n- 搜索渠道的下单转化率比推荐渠道高出 3 个百分点。"));
  assert(!channelAnswer("搜索8%，推荐5%，- 推荐比搜索高3个百分点"));
  assert(!channelAnswer("搜索8%，推荐5%，推荐高出3个百分点"));
  assert(!channelAnswer("搜索 5%，推荐 8%，相差 3 个百分点"));
  assert(!channelAnswer("搜索 8%，推荐 5%，高出 13 个百分点"));
  assert(!channelAnswer("搜索 18%，推荐 5%，高出 3 个百分点"));
});

test("the trial cannot claim another chat or consume an acknowledged create twice", async () => {
  const { channelLaunch } = await import("./home.mjs");
  const threadId = randomUUID();
  const launch = channelLaunch({
    waitForResponse: async () => ({
      status: () => 201,
      json: async () => ({ threadId }),
    }),
  });
  const owned = new Set();
  const request = {
    method: "POST",
    headers: { "Idempotency-Key": randomUUID() },
    url: ORIGIN + "/api/threads",
    postData: "{}",
  };
  assert(await launch.consume(request, owned));
  assert(!(await launch.consume(request, owned)));
  assert(owned.has(threadId));
  assert(
    !(await launch.consume({ ...request, url: ORIGIN + "/api/tasks/" + randomUUID() + "/submit" }, owned)),
  );
  assert(!launch.submitting);
});

test("template confirmation requires exactly one unstarted decision and zero usage", async () => {
  const { readyToConfirm, branchMath } = await import("./home.mjs");
  const p = { digest: "abc", turnId: turn, version: 1, status: "awaiting_confirmation" };
  const data = {
    turnId: turn,
    versions: [{ version: 1, status: p.status }],
    nodes: ["decision", "worker", "worker", "worker"].map((role, i) => ({
      role,
      state: "pending",
      startedAt: i === 0 ? 1 : null,
    })),
    rounds: [],
    usage: { requests: 0, consumed: 0, microUsd: 0, pending: false, estimated: false },
  };
  assert(readyToConfirm([p], data, p));
  assert(!readyToConfirm([p, p], data, p));
  for (const edit of [
    (v) => v.rounds.push({ role: "primary", action: "prepare_dag", adapter: "accepted" }),
    (v) => v.nodes.unshift({ role: "primary" }),
    (v) => (v.nodes[1].startedAt = 3),
    (v) => v.versions.push(v.versions[0]),
    (v) => v.usage.requests++,
    (v) => v.usage.microUsd++,
    (v) => v.usage.consumed++,
  ]) {
    const q = structuredClone(data);
    edit(q);
    assert(!readyToConfirm([p], q, p));
  }
  assert(branchMath("搜索转化率：16除以200等于8%", 0));
  assert(branchMath("16/200 = 8%", 0));
  assert(branchMath("15 ÷ 300 = 5%", 1));
  assert(!branchMath("15 ÷ 300 = 5%", 0));
  assert(!branchMath("搜索 8%", 0));
});

test("steering cannot answer a different question or grant a command", async () => {
  const { steerQuestion } = await import("./workspace.mjs");
  const card = {
    id: randomUUID(),
    status: "pending",
    expiresAt: Date.now() + 20000,
    request: { name: "ask_user", arguments: { question: "Which?", choices: [] } },
  };
  assert(steerQuestion(card, card.id, "Which?"));
  for (const edit of [
    (c) => (c.request.name = "run_shell"),
    (c) => (c.id = randomUUID()),
    (c) => (c.node = { id: "alpha" }),
    (c) => (c.expiresAt = 0),
    (c) => c.request.arguments.choices.push("x"),
  ]) {
    const bad = structuredClone(card);
    edit(bad);
    assert(!steerQuestion(bad, card.id, "Which?"));
  }
});

test("read-only summary tools require a bound phase and at most four queries", async () => {
  const { summaryRead } = await import("./guards.mjs");
  const read = { action: "list_files", role: "primary", segmentId: "p", version: 1 };
  const v = {
    turnId: turn,
    nodes: [{ id: "p", mode: "summary", version: 1, role: "primary" }],
    versions: [{ version: 1, status: "resuming" }],
    rounds: [read, read, read, read],
  };
  for (const action of ["read_file", "list_files", "get_dag_results"])
    assert(summaryRead({ ...read, action }, v, turn));
  for (const action of ["prepare_dag", "ask_user", "write_output", "run_shell", "https_get"])
    assert(!summaryRead({ ...read, action }, v, turn));
  assert(!summaryRead({ ...read, version: 2 }, v, turn));
  assert(!summaryRead({ ...read, nodeId: "alpha" }, v, turn));
  assert(!summaryRead(read, v, randomUUID()));
  assert(!summaryRead(read, { ...v, versions: [{ version: 1, status: "running" }] }, turn));
  assert(!summaryRead(read, { ...v, rounds: [...v.rounds, read] }, turn));
});

test("fraction notation and escaped percent preserve operands and direction", async () => {
  const { branchMath, channelAnswer } = await import("./home.mjs");
  assert(branchMath(String.raw`\frac{15}{300}\times 100\% = 5\%`, 1));
  assert(!branchMath(String.raw`\frac{300}{15} = 5\%`, 1));
  assert(!branchMath(String.raw`\frac{15}{3000} = 5\%`, 1));
  assert(channelAnswer(String.raw`搜索 8\%，推荐 5\%。搜索比推荐高出 3 个百分点`));
  assert(!channelAnswer("搜索 8%，推荐 5%，推荐比搜索高出 3 个百分点"));
  assert(!channelAnswer("搜索 8%，推荐 5%，搜索比推荐低 3 个百分点"));
});

test("CSV producers get literal lines with a bounded final row", () => {
  for (const name of ["csv-missing", "csv-review", "csv-malformed"]) {
    const job = assignment(name);
    const task = job.plan.nodes[0].task;
    assert(!task.includes("\\n"));
    assert(task.endsWith(name === "csv-malformed" ? "tag,value\nA,15" : job.csv));
    assert.equal(task.trim(), task);
  }
});

test("independent task questions bind marker, card, and parked state", async () => {
  const { ownQuestion } = await import("./triple.mjs");
  const a = { question: "A?", card: randomUUID() };
  const c = {
    id: a.card,
    status: "pending",
    request: { name: "ask_user", arguments: { question: a.question, choices: [] } },
    expiresAt: Date.now() + 60000,
  };
  assert(ownQuestion(a, c, false));
  assert(!ownQuestion({ ...a, question: "B?" }, c, false));
  assert(!ownQuestion({ ...a, card: randomUUID() }, c, false));
  assert(!ownQuestion(a, c, true));
  assert(ownQuestion(a, { ...c, expiresAt: null }, true));
  assert(!ownQuestion(a, { ...c, node: { id: "A" } }, false));
  assert(!ownQuestion(a, { ...c, request: { name: "run_shell", arguments: { command: "pwd" } } }, false));
});

test("a comparison must explicitly identify search as the higher channel", async () => {
  const { channelAnswer } = await import("./home.mjs");
  const rates = "搜索8%，推荐5%，";
  for (const conclusion of [
    "搜索比推荐高3个百分点",
    "搜索渠道的转化率比推荐渠道要高出3个百分点",
    "因此搜索渠道高于推荐渠道，相差3个百分点",
  ])
    assert(channelAnswer(rates + conclusion));
  for (const conclusion of [
    "推荐比搜索要高3个百分点",
    "搜索没有推荐高，相差3个百分点",
    "搜索不比推荐高，相差3个百分点",
    "推荐比搜索更高，相差3个百分点",
    "搜索渠道的转化率低于推荐渠道，差3个百分点",
    "无法确定搜索和推荐哪个更高，差3个百分点",
  ])
    assert(!channelAnswer(rates + conclusion));
});

test("conversion rates must belong to their own complete equation", async () => {
  const { branchMath } = await import("./home.mjs");
  const swapped = "16/200=5%，15/300=8%";
  assert(!branchMath(swapped, 0));
  assert(!branchMath(swapped, 1));
  assert(!branchMath("16/200.5=8%", 0));
  assert(!branchMath("15/300.05=5%", 1));
  assert(!branchMath("1.16/200=8%", 0));
  assert(!branchMath("16/200 = 0.05 = 8%", 0));
  assert(!branchMath("16/200=18%", 0));
  assert(branchMath("16.0 / 200.00 = 0.08 = 8.00%", 0));
  assert(branchMath("15 ÷ 300 × 100% = 5%", 1));
});

test("typed reviewer CSV requests two string rows without a duplicate header and checks real transfer", () => {
  const job = assignment("csv-typed");
  const [a, b, c] = job.plan.nodes;
  assert(a.task.includes(JSON.stringify(job.rows)));
  assert.deepEqual(
    job.rows.map((x) => x.join(",")),
    job.csv.split("\n").slice(1),
  );
  assert.equal(b.role, "reviewer");
  assert.deepEqual(c.tools, ["read_file"]);
  assert(c.task.includes("upstream/alpha/report.csv"));
});

test("summary checks require both branches and the correct choice", async () => {
  const { businessCheck } = await import("./home.mjs");
  const cost =
    "方案 A 每秒 1200，月费900元；方案 B 每秒 1400，月费1000元。选择 A，每月节省100元。每月预算对比";
  const result = (answer) =>
    businessCheck("home-capacity", "1200 次 每月900元", "1400 次 每月1000元", cost, answer);
  assert(Object.values(result(cost)).every(Boolean));
  assert(!result(cost.replace("选择 A", "选择 B")).summaryCorrect);
  assert(!result(cost.replace("100元", "200元")).summaryCorrect);
});

test("only a bounded candidate read prefix may precede inspection and review", async () => {
  const { reviewSequence } = await import("./contracts.mjs");
  const sequence = (...actions) =>
    actions.map((action) => ({ action, role: "reviewer", nodeId: "beta", adapter: "accepted", version: 1 }));
  const allowed = sequence("list_files", "read_file", "inspect_candidates", "submit_review");
  assert(reviewSequence(allowed));
  assert(!reviewSequence(sequence("read_file", "submit_review")));
  assert(!reviewSequence(sequence("inspect_candidates", "read_file", "submit_review")));
  assert(
    !reviewSequence(
      sequence("list_files", "list_files", "read_file", "read_file", "inspect_candidates", "submit_review"),
    ),
  );
  for (const change of [
    (r) => (r[0].role = "worker"),
    (r) => (r[1].action = "run_shell"),
    (r) => (r[1].nodeId = "join"),
    (r) => (r[1].version = 2),
    (r) => (r[2].adapter = "rejected"),
  ]) {
    const rows = structuredClone(allowed);
    change(rows);
    assert(!reviewSequence(rows));
  }
});

test("a model echo of the protected envelope is not a plain summary", async () => {
  const { businessCheck } = await import("./home.mjs");
  const reply = "方案A,容量1200 req/s，月费900元。方案B,容量1400 req/s，月费1000元。选择A每月节省100元";
  const proof = businessCheck(
    "home-capacity",
    "1200 req/s，900元",
    "1400 req/s，1000元",
    reply,
    JSON.stringify({
      title: "test",
      version: 1,
      results: [{ id: "join", status: "succeeded", output: reply }],
    }),
  );
  assert(proof.alpha && proof.beta && proof.joinedCorrect);
  assert.equal(proof.plainSummary, false);
});

test("downstream CSV values allow row labels but no swaps, decimals or extra values", async () => {
  const { consumerValues } = await import("./contracts.mjs");
  const rows = [
    ["A", "21"],
    ["B", "63"],
  ];
  for (const ok of ["21,63", "A,21\nB,63", "A: 21, B: 63", "21，63"]) assert(consumerValues(ok, rows));
  for (const wrong of ["63,21", "21,63,45", "21.63", "-21,63", "B,21 A,63", "21.0,63", "21", "121,63"])
    assert(!consumerValues(wrong, rows));
});

test("feedback binds each set of references and its count to an explicit priority", async () => {
  const { businessCheck } = await import("./home.mjs");
  const good = "字号过小 2条（T2、R2）；订单消失无法取货 3条（T1、T3、R1）。优先处理订单问题。";
  const check = (answer) =>
    businessCheck("home-feedback", "订单 T1 T3，字号 T2", "取货 R1；字号 R2", good, answer);
  assert(check(good).summaryCorrect);
  for (const bad of [
    "订单问题 T1、T2、T3、R1、R2，优先处理字号",
    "订单 T1、T3、R1；字体 T2、R2。优先处理订单。",
    "订单 T1、T3、R1 共3条；字体 T2、R2 共2条。优先处理字号。",
    "订单 2条 T1、T3、R1；字体 3条 T2、R2。优先处理订单。",
    "订单 3条 T1、T2、R1；字体 2条 T3、R2。优先处理订单。",
    "订单 3条 T1、T3、R1；字体 2条 T2、R2。首要问题尚未确定。",
    good + "优先处理字号。",
  ])
    assert(!check(bad).summaryCorrect);
});
test("capacity rejects negated or conflicting decisions and separately measures the edited ending", async () => {
  const { businessCheck } = await import("./home.mjs");
  const amounts = "方案A每秒1200，月费900元；方案B每秒1400，月费1000元。每月可节省100元。";
  const good = amounts + "建议选择方案A。每月预算对比";
  const check = (answer) => businessCheck("home-capacity", "1200 900", "1400 1000", good, answer);
  assert(check(good).summaryCorrect);
  for (const bad of [
    "不推荐 A，选用 B",
    "不推荐A",
    "不建议选择A",
    "选择A，选用B",
    "选择A，但最终采用方案B",
    "推荐B，不选择A",
    "是否选择A尚未决定",
    "选择A或B",
  ])
    assert(!check(amounts + bad).summaryCorrect);
  assert(check(good).editedEnding);
  assert.equal(check(amounts + "选择A").editedEnding, false);
  assert.equal(check(good + "说明").editedEnding, false);
});
test("release requires explicit deferral tied to the evidence, never a conflicting go-ahead", async () => {
  const { businessCheck } = await import("./home.mjs");
  const evidence = "Q2、S1 重复扣款 3 次，重试后复测。";
  const check = (decision) =>
    businessCheck("home-release", "Q2重复扣款", "S1重复扣款3例", evidence + "暂缓上线", evidence + decision);
  assert(check("建议暂缓发布2.4").summaryCorrect);
  for (const bad of [
    "建议按期上线，不建议暂缓",
    "不建议延期发布",
    "建议暂缓发布，但仍按期上线",
    "不应暂缓上线",
    "暂缓发布，建议如期发布",
    "建议按期上线",
    "不建议重试",
    "是否暂缓发布仍待确认",
    "暂缓上线不是好主意",
  ])
    assert(!check(bad).summaryCorrect);
});

test("chat disclosure needs one exact persisted envelope and all three complete authorized texts", async () => {
  const { expectedPresentation } = await import("./home.mjs");
  const title = "example";
  const details = ["a", "b", "combined"].map((text) => ({ text, nextCursor: null }));
  const value = {
    title,
    version: 1,
    results: details.map(({ text: output }, i) => ({
      id: ["alpha", "beta", "join"][i],
      status: "succeeded",
      output,
    })),
  };
  const text = JSON.stringify(value);
  const message = { role: "assistant", turnId: turn, status: "succeeded", text };
  const check = (rows, items = details) => expectedPresentation(title, turn, rows, items);
  assert(check([message]).folded);
  assert.equal(check([message]).answer, "combined");
  assert(!check([{ ...message, text: "ordinary answer" }]).folded);
  assert(!check([{ ...message, text: text + " " }]).folded);
  assert(!check([{ ...message, text: JSON.stringify({ ...value, extra: true }) }]).folded);
  assert(
    !check([
      { ...message, text: text.slice(0, 12) },
      { ...message, text: text.slice(12) },
    ]).folded,
  );
  for (const f of [(d) => (d[0].text += "!"), (d) => (d[1].nextCursor = "more"), (d) => (d[2].text = "")]) {
    const copy = structuredClone(details);
    f(copy);
    assert(!check([message], copy).folded);
  }
});
test("typed browser download is gated by verified current approval before checking consumer text", async () => {
  const { readyForDownload } = await import("./contracts.mjs");
  const alpha = {
    id: "alpha",
    attempt: 1,
    validation: "verified",
    status: "succeeded",
    publication: "approved",
  };
  const beta = {
    id: "beta",
    role: "reviewer",
    dependsOn: ["alpha"],
    status: "succeeded",
    review: { verdict: "approve", candidate: "a".repeat(64) },
  };
  const plan = { digest: "b".repeat(64), run: 1, version: 1, turnId: turn, nodes: [alpha, beta] };
  const ref = command(plan);
  assert(readyForDownload(plan, ref));
  for (const f of [
    (p) => (p.nodes[0].validation = "failed"),
    (p) => (p.nodes[1].review.verdict = "reject"),
    (p) => (p.nodes[0].publication = "held"),
    (p) => (p.digest = "c".repeat(64)),
    (p) => p.run++,
    (p) => (p.turnId = randomUUID()),
  ]) {
    const q = structuredClone(plan);
    f(q);
    assert(!readyForDownload(q, ref));
  }
});

test("a balanced intermediate fraction and a quoted comparison retain the same proof", async () => {
  const { channelAnswer, branchMath } = await import("./home.mjs");
  assert(branchMath("推荐转化率（15 ÷ 300 = 0.05）= 5%", 1));
  assert(!branchMath("推荐转化率（15 ÷ 300 = 0.08）= 5%", 1));
  assert(!branchMath("推荐转化率（15 ÷ 300.5 = 0.05）= 5%", 1));
  assert(!branchMath("15 ÷ 300 = 0.05）= 5%", 1));
  assert(!branchMath("15 ÷ 300 = 0.05），搜索= 5%", 1));
  const rates = "- 搜索：8%\n- 推荐：5%\n";
  assert(channelAnswer(rates + "> 搜索渠道比推荐渠道高3个百分点。"));
  assert(!channelAnswer(rates + "> 推荐渠道比搜索渠道高3个百分点。"));
  assert(!channelAnswer(rates + "> 搜索没有推荐高，相差3个百分点。"));
});

test("an ordinary response must render the stored Markdown, not substitute the join", async () => {
  const { expectedPresentation, checkPresentation } = await import("./home.mjs");
  const original = "**搜索** 8%，推荐 5%。搜索更高，差 3 个百分点。";
  const joined = "搜索 8%，推荐 5%。搜索更高，高出 3 个百分点。";
  const message = { turnId: turn, role: "assistant", status: "succeeded", text: original };
  const expected = expectedPresentation(
    "trial",
    turn,
    [message],
    ["A", "B", joined].map((text) => ({ text, nextCursor: null })),
  );
  assert(!expected.folded);
  const article = (text) => ({
    locator: (selector) =>
      selector === ".dag-heading"
        ? { filter: () => ({ waitFor: async () => {} }) }
        : selector.includes("details")
          ? { count: async () => 0 }
          : {
              waitFor: async () => {},
              innerText: async () => text,
              textContent: async () => text,
            },
  });
  const rendered = "搜索 8%，推荐 5%。搜索更高，差 3 个百分点。";
  assert.equal(await checkPresentation(article(rendered), expected), rendered);
  await assert.rejects(checkPresentation(article(joined), expected), /ordinary-reply/);
});

test("terminal approval rechecks the download, candidate and entire receipt even with identical bytes", async () => {
  const { createHash } = await import("node:crypto");
  const { downloadCsv, verifyDelivery } = await import("./contracts.mjs");
  const job = assignment("csv-typed");
  const path = "/api/threads/" + randomUUID() + "/dags";
  const base = path + "/" + turn + "/1/nodes/alpha";
  const file = {
    name: "report.csv",
    artifactId: "0",
    url: base + "/artifacts/0",
    size: Buffer.byteLength(job.csv),
    sha256: createHash("sha256").update(job.csv).digest("hex"),
    expiresAt: Date.now() + 60000,
  };
  const detail = { artifacts: [file] };
  const nodes = job.plan.nodes.map((n) => ({ ...n, status: "succeeded", attempt: 1 }));
  Object.assign(nodes[0], { validation: "verified", publication: "approved" });
  nodes[1].review = { candidate: "c".repeat(64), verdict: "approve" };
  const plan = { run: 1, nodes };
  const receipt = (nodeId, action) => ({
    nodeId,
    action,
    version: 1,
    role: nodeId === "beta" ? "reviewer" : "worker",
    adapter: "accepted",
    startedAt: 20,
    endedAt: 21,
  });
  const view = {
    nodes: [
      { nodeId: "alpha", validation: "verified", attempt: 1 },
      { nodeId: "beta", endedAt: 21 },
      { nodeId: "join", startedAt: 22 },
    ],
    rounds: [
      receipt("alpha", "write_output"),
      receipt("beta", "inspect_candidates"),
      receipt("beta", "submit_review"),
      { ...receipt("join", "read_file"), startedAt: 22 },
      receipt("join", "message"),
    ],
  };
  let broken = false;
  const downloads = [],
    denials = [];
  const owner = {
    read: async (url) => (url === base ? detail : { text: job.rows.map((r) => r[1]).join(",") }),
    page: {
      evaluate: async (_fn, url) => {
        downloads.push(url);
        return broken ? [] : Array.from(Buffer.from(job.csv));
      },
    },
  };
  const other = {
    read: async (url, status) => {
      assert.equal(status, 404);
      denials.push(url);
    },
  };
  const ctx = { owner, other, base, detail, job, plan, attempts: 1, held: true, report: () => {} };
  const downloaded = await downloadCsv(ctx);
  const finish = () => verifyDelivery({ ...ctx, path, turnId: turn, final: { plan, view }, downloaded });
  await finish();
  assert.deepEqual(downloads, [file.url, file.url]);
  assert.equal(denials.filter((url) => url === file.url).length, 2);
  broken = true;
  await assert.rejects(finish());
  broken = false;
  for (const change of [
    () => Object.assign(file, { artifactId: "1", url: base + "/artifacts/1" }),
    () => (file.url += "/wrong"),
    () => (file.name = "outputs/report.csv"),
    () => file.expiresAt++,
    () => (nodes[1].review.candidate = "d".repeat(64)),
  ]) {
    const prior = structuredClone(file);
    change();
    await assert.rejects(finish(), /changed-download|file-receipt/);
    Object.assign(file, prior);
  }
});
