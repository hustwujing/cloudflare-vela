import type { Action, ExecutionNode, ExecutionView, Round, Wait } from "../../../src/contracts/execution";
import type { DagView } from "../api/client";
import { activityLabel, receipts } from "../sessions/ThreadControl";

export type { ExecutionNode, ExecutionView, Round };
export const roles = {
  primary: "主任务",
  decision: "计划确认",
  worker: "执行任务",
  reviewer: "独立评审",
  join: "分支汇合",
};
const actions: Record<Action, string> = {
  message: "回复",
  ask_user: "询问用户",
  write_output: "生成交付文件",
  read_file: "读取文件",
  list_files: "列出文件",
  write_file: "写入文件",
  edit_file: "修改文件",
  run_shell: "运行命令",
  https_get: "访问网址",
  npm_ci: "安装锁定依赖",
  npm_install: "安装软件包",
  prepare_dag: "提出协作计划",
  revise_dag: "修改协作计划",
  read_source: "读取原始资料",
  get_dag_results: "读取协作结果",
  inspect_candidates: "检查候选文件",
  submit_review: "提交评审",
  exec: "请求执行",
};
export const actionLabel = (action: Action | "correction") =>
  action === "correction" ? "参数纠正" : actions[action];
export const number = (n: number | null) => (n === null ? "未知" : n.toLocaleString("zh-CN"));
export const usd = (n: number | null) => (n === null ? "未知" : "$" + (n / 1_000_000).toFixed(6));
export function duration(ms: number | null, clock = false) {
  if (ms === null) return "耗时未知";
  const s = Math.floor(Math.max(0, ms) / 1000);
  if (!clock && s < 60) return s === 0 && ms > 0 ? "不足 1 秒" : s + " 秒";
  return [Math.floor(s / 60), s % 60].map((n) => String(n).padStart(2, "0")).join(":");
}
export function elapsed(start: number | null, end: number | null, live: boolean, now: number) {
  if (start === null || (!live && end === null)) return null;
  return Math.max(0, (end ?? now) - start);
}
export function raw(r: Pick<Round, "ordinary" | "cached" | "cacheWrite" | "output">) {
  if (r.ordinary === null || r.cached === null || r.cacheWrite === null || r.output === null) return null;
  return r.ordinary + r.cached + r.cacheWrite + r.output;
}
export function roundStatus(r: Round) {
  if (r.status === "running") {
    if (r.responseAt === null) return "等待模型响应";
    return r.transport === "stream" ? "正在生成" : "已收到响应";
  }
  return {
    completed: "响应完成",
    incomplete: "响应不完整",
    malformed: "响应格式异常",
    failed: "请求失败",
    interrupted: "已中断",
    unknown: "结果未知",
  }[r.status];
}
export const waitStatus = (w: Wait) =>
  w.parked && w.status === "pending"
    ? "已保留"
    : {
        pending: w.action === "ask_user" ? "等待回答" : "等待审批",
        approved: "已允许",
        denied: "已拒绝",
        answered: "已回答",
        consumed: "已处理",
        expired: "已过期",
      }[w.status];

export function planFor(n: ExecutionNode, turn: string, plans: DagView[]) {
  const plan = plans.find((p) => p.turnId === turn && p.version === n.version);
  return { plan, task: plan?.nodes.find((t) => t.id === n.nodeId) };
}
export function attemptLabel(n: ExecutionNode, v: ExecutionView, plans: DagView[]) {
  const { plan, task } = planFor(n, v.turnId, plans);
  if (n.nodeId) {
    const prior = task?.history?.some((h) => h.attempt === (n.attempt ?? 1));
    return (prior ? "历史 · " : "") + "第 " + (n.attempt ?? 1) + " 次";
  }
  if ((plan?.run ?? 1) <= 1 || (n.role !== "join" && n.mode !== "summary")) return "";
  // A previous join can include unchanged successes. Follow its resume and
  // checkpoint edges back to the workers, without decoding opaque segment IDs.
  let id = n.id;
  const visited = new Set<string>();
  while (!visited.has(id)) {
    visited.add(id);
    const parent = v.edges.find((e) => e.to === id && (e.kind === "resume" || e.kind === "checkpoint"));
    if (!parent) break;
    id = parent.from;
  }
  const children = v.edges
    .filter((e) => e.to === id && e.kind === "join")
    .map((e) => v.nodes.find((p) => p.id === e.from));
  if (!children.length) return "";
  if (
    children.some(
      (c) => c && planFor(c, v.turnId, plans).task?.history?.some((h) => h.attempt === (c.attempt ?? 1)),
    )
  )
    return "历史";
  return children.length === plan?.nodes.length &&
    children.every((c) => {
      const task = c && planFor(c, v.turnId, plans).task;
      return c && task && (c.attempt ?? 1) === (task.attempt ?? 1);
    })
    ? "当前"
    : "";
}
export function title(n: ExecutionNode, v: ExecutionView, plans: DagView[]) {
  const { plan, task } = planFor(n, v.turnId, plans);
  if (n.live) return "即时投递";
  if (n.role === "decision") return plan?.title ?? roles.decision;
  if (n.role === "join") return "汇合各分支";
  if (task) return task.title;
  if (n.mode === "summary") return "汇总任务结果";
  if (n.mode === "direct") return "直接回答";
  if (n.mode === "replan") return "重新规划";
  if (n.mode === "revise") return "修改计划";
  if (n.mode === "reject") return "重新考虑";
  if (n.role === "primary" && v.edges.some((e) => e.from === n.id && e.kind === "proposal"))
    return "拟定协作计划";
  return roles[n.role];
}
const statuses = {
  queued: "排队中",
  active: "排队中",
  running: "运行中",
  pending: "等待调度",
  cancelling: "正在取消",
  cancelled: "已取消",
  failed: "失败",
  succeeded: "已完成",
  checkpoint: "已保存进度",
  confirmed: "已确认",
  rejected: "已拒绝",
  direct: "直接回答",
  replan: "重新规划",
  revising: "已提出修改",
  expired: "已过期",
  skipped: "已跳过",
  unknown: "状态未知",
};
// The coordinator assigns a child before its physical turn receives capacity.
// Keep terminal outcomes and live delivery receipts authoritative.
export function queued(n: ExecutionNode) {
  return (
    n.state === "queued" ||
    n.state === "active" ||
    (n.state === "running" && (n.physicalState === "active" || n.physicalState === "queued"))
  );
}
export function state(n: ExecutionNode, v: ExecutionView) {
  if (n.live && n.delivery) return receipts[n.delivery];
  if (queued(n)) return statuses.queued;
  if (n.nodeId && n.state === "running" && !n.physicalState && n.startedAt === null) return "等待启动";
  if (n.state === "pending") {
    if (n.role === "decision") return "待确认";
    if (n.role === "join") return "等待汇合";
    if (!v.nodes.some((d) => d.role === "decision" && d.version === n.version && d.state === "confirmed"))
      return "未派发";
  }
  return statuses[n.state];
}
export function active(n: ExecutionNode) {
  return (
    ["queued", "active", "running", "cancelling"].includes(n.state) ||
    (n.state === "pending" && ["decision", "join", "primary"].includes(n.role))
  );
}
export function category(n: ExecutionNode) {
  if (n.state === "unknown") return "unknown";
  if (
    ["failed", "cancelled", "expired", "skipped", "rejected"].includes(n.state) ||
    n.publication === "blocked" ||
    n.verdict === "reject"
  )
    return "issue";
  if (
    queued(n) ||
    (n.nodeId && n.state === "running" && !n.physicalState && n.startedAt === null) ||
    n.state === "pending" ||
    n.waits.some((w) => w.status === "pending") ||
    n.publication === "held"
  )
    return "waiting";
  return active(n) ? "live" : "done";
}
export function current(v: ExecutionView) {
  const live =
    v.nodes.find((n) => active(n) && n.waits.some((w) => w.status === "pending")) ??
    v.nodes.find((n) => n.state === "running" && !queued(n)) ??
    v.nodes.find(active);
  if (live) return live;
  // A rejected proposal and failed branches are history once a primary resumes.
  // Use the end of the control path, independent of graph array order.
  const continued = new Set(
    v.edges.filter((e) => ["proposal", "resume", "checkpoint"].includes(e.kind)).map((e) => e.from),
  );
  const joined = new Set(v.nodes.filter((n) => n.role === "join").map((n) => n.version));
  const terminal = v.nodes.filter(
    (n) =>
      ["primary", "decision", "join"].includes(n.role) &&
      !continued.has(n.id) &&
      !(n.role === "decision" && joined.has(n.version)),
  );
  const time = (n: ExecutionNode) => n.endedAt ?? n.startedAt ?? n.createdAt ?? 0;
  return terminal.sort((a, b) => time(b) - time(a))[0] ?? v.nodes[0];
}
export function stage(v: ExecutionView, n: ExecutionNode) {
  const wait = n.waits.find((w) => w.status === "pending");
  if (wait) return waitStatus(wait) + " · " + actions[wait.action];
  const tool = n.activities.findLast((a) => a.status === "running");
  if (tool) return activityLabel(tool.label);
  const r = v.rounds.findLast((r) => r.segmentId === n.id && r.status === "running");
  if (r) return "第 " + r.index + " 轮 · " + roundStatus(r);
  return state(n, v);
}
export function summary(v: ExecutionView, now: number) {
  const node = current(v);
  const ongoing = v.nodes.some(active) || v.rounds.some((r) => r.status === "running");
  const starts = v.nodes.map((n) => n.createdAt ?? n.startedAt).filter((n) => n !== null);
  const ends = v.nodes.map((n) => n.endedAt).filter((n) => n !== null);
  const phase = {
    paused: "已暂停",
    pausing: "正在暂停",
    stopped: "已全部停止",
    stopping: "停止中",
    resuming: "正在恢复",
    running: "",
  }[v.phase];
  const orphan = v.rounds.find((r) => r.status === "running");
  const text =
    ongoing && phase
      ? phase
      : orphan && !v.nodes.some((n) => n.id === orphan.segmentId)
        ? roundStatus(orphan)
        : node
          ? stage(v, node)
          : "暂无节点";
  const end = !ongoing && ends.length && node?.endedAt != null ? Math.max(...ends) : null;
  const ms = elapsed(starts.length ? Math.min(...starts) : null, end, ongoing, now);
  return { node, ongoing, text, ms };
}
