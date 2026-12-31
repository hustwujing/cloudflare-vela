import { publicFailure } from "../contracts/failures";
import type { AgentRole, ExecutionEdge, ExecutionNode, ExecutionView, Round } from "../contracts/execution";
import type { Phase } from "../contracts/control";
import type { CapacityDO } from "../durable-objects/capacity-do";
import type { DagDO } from "../durable-objects/dag-do";
import type { ThreadRef } from "../durable-objects/thread-do";
import type { Segments } from "../storage/execution-segments";

type Versions = ReturnType<DagDO["executionPlans"]>;
type Plan = Versions["plans"][number];
type Segment = Segments["segments"][number];
type Root = ThreadRef & { turnId: string };
type Link = { id: string; role: AgentRole; version: number | null; nodeId?: string };

function decision(p: Plan): ExecutionNode["state"] {
  if (p.decision === "confirm") return "confirmed";
  if (p.decision === "reject") return "rejected";
  if (p.decision === "direct" || p.decision === "replan") return p.decision;
  if (p.decision === "revise") return "revising";
  if (p.expiry || p.status === "expired") return "expired";
  if (p.blocked || p.status === "failed") return "failed";
  if (p.decision === "cancel" || p.status === "cancelled") return "cancelled";
  if (p.status === "cancelling") return "cancelling";
  return "pending";
}

function timing(s?: Segment) {
  return {
    createdAt: s?.createdAt ?? null, startedAt: s?.startedAt ?? null, endedAt: s?.endedAt ?? null,
    activities: s?.activities ?? [], waits: s?.waits ?? [], physicalState: s?.state,
    continuation: !!s?.checkpointOf, delivery: s?.delivery ?? undefined, error: s?.error ?? undefined,
  };
}

// The join keys below never leave this projection. Everything public is scoped
// to the logical root, including ordinals for primary and child checkpoints.
export function executionView(
  ref: Root, phase: Phase, primary: Segments, versions: Versions, children: Map<string, Segments>,
  attempts: ReturnType<CapacityDO["attempts"]>, offset: number,
): ExecutionView {
  const { threadId, turnId } = ref;
  const asOf = Date.now();
  const nodes: ExecutionNode[] = [];
  const edges: ExecutionEdge[] = [];
  const physical = new Map<string, Link>();
  const plans = new Map(versions.plans.map(p => [p.source, p]));
  const joinId = (version: number, run: number) => "join." + version + (run === 1 ? "" : "." + run);
  const summaries = new Map(versions.plans.flatMap(p =>
    [...p.joins.map(j => j.source), p.resumeSource].map((id, i) => [id, { plan: p, join: joinId(p.version, i + 1) }] as const),
  ));
  const base = "/api/threads/" + threadId;
  let truncated = primary.truncated || versions.truncated;
  function edge(from: string | undefined, to: string, kind: ExecutionEdge["kind"]) {
    if (from) edges.push({ from, to, kind });
    else truncated = true;
  }
  const key = (thread: string, turn: string) => thread + "/" + turn;
  const source = (turn: string) => physical.get(key(threadId, turn))?.id;
  for (const [index, s] of primary.segments.entries()) {
    const id = "primary." + (index + 1);
    const summary = s.mode === "summary" && s.source ? summaries.get(s.source) : undefined;
    const parent = summary?.plan ?? (s.source && plans.get(s.source));
    const version = parent ? parent.version : plans.get(s.physical)?.version ?? null;
    const link = { id, role: "primary", version } as const;
    physical.set(key(threadId, s.physical), link);
    // A live ACK retires its fallback without creating a physical execution.
    // Keep that receipt distinct from a cancellation and from task success.
    const receipt = s.liveTarget ? {
      live: true, liveTargetId: source(s.liveTarget), physicalState: undefined,
      endedAt: s.acknowledgedAt,
      state: s.delivery === "applied" ? "succeeded" : s.delivery === "failed" ? "failed" :
        s.delivery === "unknown" ? "unknown" : "pending",
    } as const : {};
    nodes.push({
      ...link, ...timing(s), state: s.state, mode: s.mode, resultUrl: base + "/messages", ...receipt,
      ...(s.error && { failure: publicFailure(s.error, s.terminalCursor) }),
    });
    if (s.checkpointOf) edge(source(s.checkpointOf), id, "checkpoint");
    else if (parent) edge(summary?.join ?? "decision." + parent.version, id, "resume");
  }

  for (const p of versions.plans) {
    const { version, createdAt, decidedAt } = p;
    const gate = "decision." + version;
    const join = joinId(version, p.joins.length + 1);
    const state = decision(p);
    const confirmed = state === "confirmed";
    nodes.push({
      id: gate, role: "decision", version, state, ...timing(),
      createdAt, startedAt: createdAt, endedAt: decidedAt ?? null,
    });
    if (!p.exampleId) edge(source(p.source), gate, "proposal");

    // Keep the first attempt's stable segment IDs, including skips. A
    // replacement is a fresh session, never a checkpoint of the failed one.
    const prefix = (id: string, attempt: number) =>
      "v" + version + "." + id + "." + (attempt === 1 ? "" : "r" + attempt + ".");
    const last = new Map<string, string>();
    for (const n of p.nodes) for (const a of [...n.history, n]) {
      const history = a.child ? children.get(a.child) : undefined;
      truncated ||= !!history?.truncated;
      const segments = history?.segments ?? [];
      const keyPrefix = prefix(n.id, a.attempt);
      let previous: string | undefined;
      for (let i = 0; i < Math.max(1, segments.length); i++) {
        const s = segments[i] as Segment | undefined;
        const id = keyPrefix + (i + 1);
        const link = { id, role: n.role, version, nodeId: n.id };
        if (a.child && s) physical.set(key(a.child, s.physical), link);
        if (previous) edge(previous, id, "checkpoint");
        previous = id;
        const final = i + 1 >= segments.length;
        const terminal = a.status !== "pending" && a.status !== "running";
        const current = a.attempt === n.attempt;
        nodes.push({
          ...link, ...timing(s), attempt: a.attempt, repair: a.repair, validation: final ? a.validation : undefined, source: s?.deliveredSource ?? undefined,
          mode: n.role === "reviewer" ? "reviewer" : "node",
          state: !final && s ? s.state : current && n.cancelling ? "cancelling" : a.status,
          endedAt: s?.endedAt ?? (final && terminal ? a.endedAt ?? null : null),
          error: final ? a.error ?? s?.error ?? undefined : s?.error ?? undefined,
          publication: current ? n.publication : undefined, verdict: current && final ? n.verdict : undefined,
          resultUrl: current && final && n.visible ? base + "/dags/" + turnId + "/" + version + "/nodes/" + n.id : undefined,
        });
        last.set(keyPrefix, id);
      }
    }
    const end = (id: string, run: number) => {
      const i = p.nodes.findIndex(node => node.id === id);
      return last.get(prefix(id, p.joins[run - 1]?.attempts[i] ?? p.nodes[i].attempt));
    };
    for (const n of p.nodes) for (const a of [...n.history, n]) {
      const first = prefix(n.id, a.attempt) + 1;
      if (!n.dependsOn.length) edge(gate, first, "dispatch");
      for (const dep of n.dependsOn) edge(end(dep, a.run), first, "dependency");
      if (n.role !== "reviewer") {
        for (const r of p.nodes)
          if (r.role === "reviewer" && r.dependsOn.some(dep => n.dependsOn.includes(dep)))
            edge(end(r.id, a.run), first, "review");
      }
    }
    for (const [i, prior] of p.joins.entries()) {
      const id = joinId(version, i + 1);
      nodes.push({
        ...timing(), id, role: "join", version, state: "succeeded",
        createdAt: prior.startedAt ?? null, startedAt: prior.startedAt ?? null, endedAt: prior.endedAt ?? null,
      });
      for (const n of p.nodes) edge(end(n.id, i + 1), id, "join");
    }
    if (confirmed) {
      for (const n of p.nodes) edge(end(n.id, p.joins.length + 1), join, "join");
      const joined = p.joinedAt !== undefined || p.status === "completed" || p.status === "resuming";
      nodes.push({
        ...timing(), id: join, role: "join", version,
        state: joined ? "succeeded" : p.blocked ? "failed" : p.expiry ? "expired" :
          ["cancelled", "cancelling", "failed", "expired"].includes(p.status)
            ? p.status as ExecutionNode["state"] : "pending",
        createdAt: p.retriedAt ?? decidedAt ?? null, startedAt: p.retriedAt ?? decidedAt ?? null, endedAt: p.joinEndedAt ?? p.joinedAt ?? null,
      });
    }
  }

  const rounds = attempts.rows.map(({ participant, physical: turn, simulated, ...a }, i): Round => {
    const link = physical.get(key(participant, turn));
    const index = offset + i + 1;
    if (!link) truncated = true;
    return {
      ...a, ...(a.reason && { failure: publicFailure(a.reason) }), id: "round." + index, index, segmentId: link?.id ?? null, role: link?.role ?? null,
      version: link?.version ?? a.version, simulated: simulated === null ? null : !!simulated,
      elapsedMs: a.endedAt !== null || a.status === "running"
        ? Math.max(0, (a.endedAt ?? asOf) - a.startedAt) : null,
    };
  });
  for (const node of nodes) {
    if (!node.error) continue;
    node.failure ??= publicFailure(node.error);
    node.error = node.failure.code;
  }
  return {
    threadId, turnId, asOf, phase, usage: attempts.usage, nodes, edges, rounds, truncated,
    versions: versions.plans.map(({ version, status, createdAt, expiresAt }) => ({
      version, status, createdAt, expiresAt,
    })),
    nextCursor: attempts.nextCursor,
  };
}
