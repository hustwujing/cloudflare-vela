import type { ExecutionView, ExecutionNode, Round } from "../../src/contracts/execution";
import type { DagView } from "../../src/contracts/dag";
import { emptyUsage } from "../../src/contracts/usage";

export const startTime = Date.UTC(2026, 11, 29, 2);
const sec = (seconds: number) => startTime + seconds * 1000;
export function primary(state: ExecutionNode["state"] = "running"): ExecutionNode {
  return {
    id: "primary.1",
    role: "primary",
    version: null,
    mode: "primary",
    state,
    createdAt: sec(0),
    startedAt: sec(1),
    endedAt: state === "running" ? null : sec(34),
    activities: [],
    waits: [],
    resultUrl: "/api/threads/abc/messages",
  };
}
export function round(
  index: number,
  from: number,
  to: number | null,
  action: Round["action"],
  extra: Partial<Round> = {},
): Round {
  return {
    id: "round." + index,
    index,
    segmentId: "primary.1",
    role: "primary",
    version: null,
    nodeId: null,
    model: "gpt-oss-20b",
    simulated: true,
    transport: "stream",
    continuation: null,
    startedAt: sec(from),
    responseAt: to === null ? null : sec(from + 1),
    endedAt: to === null ? null : sec(to),
    elapsedMs: to === null ? 2000 : (to - from) * 1000,
    status: to === null ? "running" : "completed",
    action,
    adapter: null,
    settlement: to === null ? "pending" : "verified",
    ordinary: to === null ? null : 920,
    cached: to === null ? null : 300,
    cacheWrite: to === null ? null : 20,
    output: to === null ? null : 95,
    weighted: to === null ? null : 1070,
    microUsd: to === null ? null : 83,
    heldTokens: to === null ? 2800 : 0,
    heldMicroUsd: to === null ? 190 : 0,
    ...extra,
  };
}
export function snapshot(
  nodes: ExecutionNode[],
  rounds: Round[],
  overrides: Partial<ExecutionView> = {},
): ExecutionView {
  const usage = {
    ...emptyUsage(),
    turnId: overrides.turnId ?? "one",
    limit: 2000000,
    remaining: 2000000,
    nodes: [],
  };
  for (const r of rounds) {
    usage.requests++;
    for (const key of ["ordinary", "cached", "cacheWrite", "output", "microUsd", "heldMicroUsd"] as const)
      usage[key] += r[key] ?? 0;
    usage.pending += r.settlement === "pending" ? r.heldTokens : 0;
    usage.estimated += r.settlement === "provisional" ? r.heldTokens : 0;
    usage.consumed += r.weighted ?? 0;
  }
  usage.consumed += usage.estimated;
  usage.remaining -= usage.pending + usage.consumed;
  return {
    threadId: "abc",
    turnId: "one",
    asOf: sec(34),
    phase: "running",
    usage,
    versions: [],
    nodes,
    edges: [],
    rounds,
    nextCursor: null,
    truncated: false,
    ...overrides,
  };
}
export function single(step: number) {
  const node = primary(step >= 3 ? "succeeded" : "running");
  const rounds = step === 0 ? [round(1, 1, null, null)] : [round(1, 1, 6, "read_file")];
  if (step >= 1)
    node.activities.push({
      label: "Reading file",
      startedAt: sec(6),
      endedAt: step >= 2 ? sec(8) : null,
      status: step >= 2 ? "completed" : "running",
    });
  if (step >= 2) {
    rounds.push(round(2, 8, 14, "run_shell", { ordinary: 1540, weighted: 1690 }));
    node.waits.push({
      action: "run_shell",
      startedAt: sec(14),
      endedAt: sec(20),
      status: "consumed",
      parked: false,
      expiresAt: null,
    });
    node.activities.push({
      label: "Running command",
      startedAt: sec(20),
      endedAt: sec(24),
      status: "completed",
    });
    rounds.push(round(3, 24, step >= 3 ? 33 : null, step >= 3 ? "message" : null, { responseAt: sec(25) }));
  }
  return snapshot([node], rounds, { asOf: sec([3, 7, 26, 34][step]) });
}
export const plan: DagView = {
  turnId: "one",
  version: 1,
  digest: "a".repeat(64),
  title: "城市夜跑活动上线准备",
  createdAt: sec(6),
  expiresAt: sec(86406),
  status: "completed",
  nodes: [
    {
      id: "copy",
      title: "撰写活动文案",
      task: "提炼路线和参赛须知，撰写活动介绍。",
      dependsOn: [],
      status: "succeeded",
      publication: "approved",
    },
    {
      id: "color",
      title: "校对海报配色",
      task: "核对夜景配色与文字对比度。",
      dependsOn: [],
      status: "succeeded",
    },
    {
      id: "review",
      role: "reviewer",
      title: "审核活动内容",
      task: "独立核对活动时间、路线与报名条件。",
      dependsOn: ["copy"],
      status: "succeeded",
      review: { candidate: "b".repeat(64), verdict: "approve", feedback: "路线与原稿一致，时间准确。" },
    },
    {
      id: "pack",
      title: "整理发布稿",
      task: "整合审核后的内容与配色建议。",
      dependsOn: ["copy", "color"],
      status: "succeeded",
    },
  ],
};
export function branching() {
  const nodes: ExecutionNode[] = [];
  const rounds: Round[] = [];
  const edges: ExecutionView["edges"] = [];
  function add(
    id: string,
    role: ExecutionNode["role"],
    from: number,
    to: number,
    action?: Round["action"],
    extra: Partial<ExecutionNode> = {},
  ) {
    const n: ExecutionNode = {
      id,
      role,
      version: 1,
      state: "succeeded",
      createdAt: sec(from),
      startedAt: sec(from),
      endedAt: sec(to),
      activities: [],
      waits: [],
      ...extra,
    };
    nodes.push(n);
    if (action)
      rounds.push(
        round(rounds.length + 1, from, to - 1, action, {
          role: role as Round["role"],
          nodeId: n.nodeId ?? null,
          version: 1,
          segmentId: id,
        }),
      );
  }
  add("primary.1", "primary", 1, 6, "prepare_dag", { mode: "primary", createdAt: sec(0) });
  add("decision.1", "decision", 6, 12, undefined, { state: "confirmed" });
  edges.push({ from: "primary.1", to: "decision.1", kind: "proposal" });
  const id = (key: string) => "v1." + key + ".1";
  for (const [i, n] of plan.nodes.entries()) {
    const from = [12, 12, 20, 29][i];
    const to = [20, 24, 29, 39][i];
    if (n.role === "reviewer")
      rounds.push(
        round(4, 20, 22, "inspect_candidates", {
          role: "reviewer",
          version: 1,
          nodeId: n.id,
          segmentId: id(n.id),
        }),
      );
    add(id(n.id), n.role ?? "worker", n.role ? 22 : from, to, n.role ? "submit_review" : "message", {
      nodeId: n.id,
      startedAt: sec(from),
      createdAt: sec(from),
      publication: n.publication,
      verdict: n.review?.verdict,
      resultUrl: "/api/threads/abc/dags/one/1/nodes/" + n.id,
    });
    if (n.role) rounds.at(-1)!.continuation = "inspect_candidates";
    if (!n.dependsOn.length) edges.push({ from: "decision.1", to: id(n.id), kind: "dispatch" });
    for (const dep of n.dependsOn) edges.push({ from: id(dep), to: id(n.id), kind: "dependency" });
    edges.push({ from: id(n.id), to: "join.1", kind: "join" });
  }
  add("join.1", "join", 12, 39);
  add("primary.2", "primary", 39, 47, "message", { mode: "summary", resultUrl: "/api/threads/abc/messages" });
  edges.push(
    { from: id("review"), to: id("pack"), kind: "review" },
    { from: "join.1", to: "primary.2", kind: "resume" },
  );
  return snapshot(nodes, rounds, {
    asOf: sec(47),
    edges,
    versions: [{ version: 1, status: "completed", createdAt: plan.createdAt, expiresAt: plan.expiresAt }],
  });
}

// Usage receipts predate response instrumentation. The first participant is unavailable.
export function historicalUsage() {
  const view = branching();
  view.rounds = view.rounds.map((call) => ({
    ...call,
    status: "unknown",
    endedAt: null,
    elapsedMs: null,
    responseAt: null,
    action: null,
    transport: null,
    simulated: null,
    continuation: null,
  }));
  view.rounds[0].segmentId = null;
  view.rounds[0].role = null;
  view.truncated = true;
  return view;
}
