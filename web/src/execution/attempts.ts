import { failureText, publicFailure } from "../../../src/contracts/failures";
import type { DagView, NodeView } from "../api/client";
import {
  preflightErrors,
  actions,
  type ExecutionNode,
  type ExecutionView,
  type Round,
} from "../../../src/contracts/execution";
import type { RetryDenied } from "../../../src/contracts/dag";

export const denied: Record<RetryDenied, string> = {
  reviewer: "评审节点不支持重试。",
  retry_limit: "已用完本节点的一次重试机会。",
  stale_plan: "请查看最新版计划。",
  not_joined: "仅已确认并完成汇总的计划可以重试。",
  expired: "原计划已过期，请重新提交任务。",
  thread_unavailable: "对话暂不可用，请检查其他任务、暂停、停止或归档状态。",
  unsafe_attempt: "无法确认上次执行可安全重试，请核实审批、回答和已发生的变更。",
  trial_budget_exhausted: "共享试用额度不足，请等待额度重置。",
  budget_exhausted: "任务或节点剩余额度不足，请检查累计用量。",
  execution_disabled: failureText("execution_disabled"),
  missing_inputs: "无法核验上游材料，请检查文件和评审结果。",
};
const phases = {
  input_validation: "输入校验", authorization: "授权", capacity: "资源调度", submission: "任务提交",
  status: "状态查询", execution: "执行", collection: "成果收集", validation: "交付校验", review: "评审",
  cancellation: "取消", reconciliation: "状态核对", cleanup: "资源清理", internal: "平台内部",
};
const effects = {
  none: "本次操作未执行", possible: "可能已执行", accepted: "已受理", completed: "已执行", unknown: "执行状态待核对",
};
const retries = {
  none: "不自动重试", wait: "等待资源或恢复", bounded: "仅限次重试", poll: "仅查询原任务",
  collect: "仅收集原成果", reconcile: "仅核对原任务", repair: "需校验修复条件", correct: "最多纠正一次",
};
function details(code: string) {
  const policy = publicFailure(code);
  return [phases[policy.phase], effects[policy.sideEffectState], retries[policy.retryClass], failureText(code)].join(" · ");
}
export function roundReason(r: Round) {
  if (r.reason === "tool_not_allowed" && (r.action === "prepare_dag" || r.action === "revise_dag"))
    return "计划提议被拒，具体原因未记录。请核对分工和工具范围后要求重新规划。（tool_not_allowed）";
  if (r.reason) return failureText(r.reason);
  if (r.adapter === "rejected") return failureText("adapter_rejected");
  if (r.status === "failed") return failureText("provider_failed");
  if (r.status === "incomplete") return failureText("provider_incomplete");
  if (r.status === "malformed") return failureText("invalid_model_response");
}

export function sourceLabel(source: NodeView["source"], planned = false) {
  const label = planned ? "计划输入来源 · " : "本次输入来源 · ";
  if (source === "candidates") return label + "仅评审候选结果，不含原始消息";
  if (source === "root_user")
    return (
      label + (planned ? "本轮原始消息、随附文件、项目快照及直接上游结果（旧版）" : "原始消息中的获准文本")
    );
  return label + "未记录";
}

export function deliveryLabel(
  attempt: Pick<NodeView, "validation" | "repair">,
  physical?: ExecutionNode["physicalState"],
) {
  const result =
    attempt.validation === "verified"
      ? "交付校验通过"
      : attempt.validation === "failed"
        ? physical === "succeeded"
          ? "执行成功，交付校验失败"
          : "交付校验失败"
        : "";
  return [attempt.repair && "自动纠正", result].filter(Boolean).join(" · ");
}

export function segmentFor(v: ExecutionView | undefined, plan: DagView, id: string, attempt = 1) {
  return v?.turnId === plan.turnId
    ? v.nodes.findLast(
        (n) =>
          n.version === plan.version &&
          n.nodeId === id &&
          (n.attempt ?? 1) === attempt &&
          !v.edges.some((e) => e.kind === "checkpoint" && e.from === n.id),
      )
    : undefined;
}

export function failure(v?: ExecutionView, n?: ExecutionNode, error = n?.error) {
  const generic = !error || error === "internal_error" || error === "execution_failed";
  if (!generic) {
    const prefix = preflightErrors.some(code => code === error) ? "模型调用前检查未通过 · " : "";
    return prefix + details(error);
  }
  // On older records this is evidence, not a proven cause. Do not walk
  // past a correction, in-flight call, missing page or another segment.
  const r = n && v && !v.truncated && !v.nextCursor && v.rounds.findLast(r => r.segmentId === n.id);
  const reason = r && r.status !== "running" && roundReason(r);
  if (!r || !reason) return failureText(error);
  const action = actions.some(name => name === r.action) ? " " + r.action : "";
  return "最后记录为第 " + r.index + " 轮 · " + (r.adapter === "rejected" ? "适配器拒绝" : "模型调用") + action + " · " + reason;
}

export function turnFailure(view: ExecutionView | undefined, turn: string, code?: string) {
  if (code && code !== "internal_error" && code !== "execution_failed") return failureText(code);
  const v = view?.turnId === turn ? view : undefined;
  const last = v?.nodes.findLast(n => n.role === "primary" && !n.live);
  if (!last || last.state !== "failed") return failureText(code);
  return failure(v, last);
}

export function dependencies(plan: DagView, node: NodeView) {
  return plan.nodes.filter(
    (parent) =>
      node.dependsOn.includes(parent.id) ||
      (node.role !== "reviewer" &&
        parent.role === "reviewer" &&
        parent.dependsOn.some((id) => node.dependsOn.includes(id))),
  );
}

export function skipped(
  plan: DagView,
  task: NodeView,
  v?: ExecutionView,
  n?: ExecutionNode,
  error = n?.error ?? task.error,
) {
  const decision =
    v?.turnId === plan.turnId && v.nodes.find((d) => d.role === "decision" && d.version === plan.version);
  if (decision && decision.state === "replan") return "未执行 · 已选择重新规划，本版未派发。";
  if (decision && decision.state === "direct") return "未执行 · 已选择由主任务直接回答。";
  if (plan.status === "rejected") return "未执行 · 本版计划已拒绝。";
  if (plan.status === "revised" || plan.status === "revising") return "未执行 · 本版计划已关闭。";
  if (plan.status === "expired") return "未执行 · 计划已过期。";
  if (!error && plan.status === "cancelled") return "未执行 · 本组已停止。";
  if (!error) return "未执行 · 原因未记录。";
  const blockers = dependencies(plan, task).flatMap((parent) => {
    const linked =
      n &&
      v?.nodes.find((p) => p.nodeId === parent.id && v.edges.some((e) => e.to === n.id && e.from === p.id));
    const current = !n || (task.attempt ?? 1) === (n.attempt ?? 1);
    const status = linked?.state ?? (current ? parent.status : undefined);
    const blocked = linked ? linked.publication === "blocked" : current && parent.publication === "blocked";
    const why = blocked
      ? "评审未放行"
      : status === "failed"
        ? "失败"
        : status === "skipped"
          ? "已跳过"
          : status === "cancelled"
            ? "已停止"
            : "";
    return why ? [parent.title + " " + why] : [];
  });
  return (
    "未执行 · " +
    (blockers.length ? blockers.join("、") + "。" : "") +
    failureText(error)
  );
}

export function canRetry(plan: DagView, task: NodeView) {
  return (
    ["completed", "failed"].includes(plan.status) &&
    plan.expiresAt > Date.now() &&
    task.status === "failed" &&
    task.role !== "reviewer" &&
    !task.cancelling &&
    task.retryable === true &&
    !task.retryDenied &&
    !!task.attempt
  );
}
