import { FileCard } from "../components/FileCard";
import { useEffect, useId, useState } from "react";
import { ChevronDown, Workflow } from "lucide-react";
import { request, explain, type DagView, type NodeView, type NodeDetail, type Decision } from "../api/client";
import { NodeContract, PlanScope } from "./Contract";
import { deliveryLabel, failure, segmentFor, skipped, sourceLabel } from "../execution/attempts";
import { Retry, type RetryControls } from "./Retry";
import { readExecution } from "../execution/useRun";
import { queued, type ExecutionView } from "../execution/model";
import { ModelUsage } from "./ModelUsage";
import { activityLabel } from "./ThreadControl";
import { isOpen } from "./useConversation";
import "./dag.css";

export const planStages = {
  awaiting_confirmation: "待确认",
  running: "执行中",
  cancelling: "正在停止",
  cancelled: "已停止",
  rejected: "已拒绝",
  revising: "正在修改",
  revised: "已修改",
  resuming: "主任务继续中",
  completed: "已完成",
  failed: "执行失败",
  expired: "已过期",
};
const nodeStates = {
  pending: "待执行",
  running: "执行中",
  succeeded: "已完成",
  failed: "失败",
  skipped: "已跳过",
  cancelled: "已停止",
};

export function nodeStatus(plan: DagView, node: NodeView, execution?: ExecutionView) {
  if (node.cancelling) return "停止中";
  if (node.status === "pending" && plan.status !== "running") return "未派发";
  if (node.status === "running") {
    const segment = segmentFor(execution, plan, node.id, node.attempt);
    if (!segment) return "启动状态未知";
    if (queued(segment)) return "排队中";
    if (!segment.physicalState && segment.startedAt === null) return "等待启动";
  }
  return nodeStates[node.status];
}

export function awaiting(plan?: DagView) {
  return plan?.status === "awaiting_confirmation" && plan.expiresAt > Date.now();
}

export function Detail({
  path,
  status,
  reviewer,
  attempt,
  released = true,
}: {
  path: string;
  status: NodeView["status"];
  reviewer: boolean;
  attempt?: number;
  released?: boolean;
}) {
  const query = attempt ? "?attempt=" + attempt : "";
  const [detail, setDetail] = useState<NodeDetail>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    let timer: number;
    async function update() {
      try {
        const result = await request<NodeDetail>(path + query, undefined, undefined, signal);
        if (signal.aborted) return;
        while (result.nextCursor) {
          const next = await request<NodeDetail>(
            path + query + (query ? "&cursor=" : "?cursor=") + encodeURIComponent(result.nextCursor),
            undefined,
            undefined,
            signal,
          );
          result.nextCursor = next.nextCursor;
          result.text += next.text;
          result.activities.push(...next.activities);
          result.artifacts = next.artifacts;
        }
        setDetail(result);
        setError("");
      } catch (e) {
        if (!signal.aborted) setError(explain(e));
      }
      if (!signal.aborted && status === "running") timer = window.setTimeout(update, 1500);
    }
    void update();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [path, status, query]);
  if (error) return <p role="alert">{error}</p>;
  if (!detail) return <p>正在读取子任务…</p>;
  return (
    <>
      {detail.activities.map(({ label, completed }, i) => (
        <p key={i}>
          {completed ? "已结束" : status === "running" ? "进行中" : "未完成"} · {activityLabel(label)}
        </p>
      ))}
      {!reviewer && <div className="response">{detail.text || "暂无公开输出"}</div>}
      {!reviewer &&
        released &&
        status === "succeeded" &&
        detail.artifacts.map((file) => {
          const prefix = "/api/" + path + "/artifacts/" + file.artifactId;
          if (
            !/^\d+$/.test(file.artifactId) ||
            (file.url !== prefix + query && !(attempt === 1 && file.url === prefix))
          )
            return null;
          if (file.expiresAt <= Date.now()) return <p key={file.artifactId}>{file.name} 已过期</p>;
          return <FileCard key={file.artifactId} file={file} url={file.url} />;
        })}
    </>
  );
}

// Place each task below all its prerequisites. Keep two columns even on narrow screens.
function layout(nodes: NodeView[]) {
  const placed = new Set<string>();
  const rows: NodeView[][] = [];
  while (placed.size < nodes.length) {
    const ready = nodes.filter((n) => !placed.has(n.id) && n.dependsOn.every((id) => placed.has(id)));
    if (!ready.length) break;
    ready.forEach((n) => placed.add(n.id));
    for (let i = 0; i < ready.length; i += 2) rows.push(ready.slice(i, i + 2));
  }
  const positions = rows.flatMap((row, rank) =>
    row.map((node, i) => ({
      node,
      rank,
      x: row.length === 1 ? 500 : i ? 745 : 255,
    })),
  );
  const paths = positions.flatMap(({ node, rank, x }) =>
    node.dependsOn.map((id) => {
      const source = positions.find((p) => p.node.id === id)!;
      const start = source.rank * 120 + 84;
      const end = rank * 120;
      // Long edges travel around intervening rows through a side gutter.
      const lane = source.x > 500 ? 992 : 8;
      return rank === source.rank + 1
        ? `M${source.x} ${start} C${source.x} ${start + 24} ${x} ${end - 24} ${x} ${end}`
        : `M${source.x} ${start} v12 H${lane} V${end - 12} H${x} V${end}`;
    }),
  );
  return { rows, paths };
}

const choices = [
  ["confirm", "确认执行", "按本版计划派发"],
  ["revise", "提出修改", "在对话中写修改意见"],
  ["replan", "重新规划", "新计划需确认"],
  ["direct", "直接回答", "主任务回答，不委派"],
  ["reject", "拒绝计划", "结束，不再调用模型"],
  ["cancel", "停止本组", "仅取消本组"],
] as const;

type Props = {
  thread: string;
  defaultModel: string;
  plan: DagView;
  execution?: ExecutionView;
  retry?: RetryControls;
  active: boolean;
  busy: boolean;
  decide: (plan: DagView, action: Decision, text?: string, nodeId?: string) => void;
  revise: () => void;
};
export function Dag({ thread, defaultModel, plan, execution, retry, active, busy, decide, revise }: Props) {
  const id = useId();
  const [selected, select] = useState("");
  const { nodes, version, status } = plan;
  const node = nodes.find((n) => n.id === selected);
  const [past, setPast] = useState<ExecutionView>();
  const needsView =
    !!node &&
    (node.status === "failed" || node.status === "skipped" || !!node.history) &&
    execution?.turnId !== plan.turnId;
  useEffect(() => {
    if (!needsView) return;
    const controller = new AbortController();
    void readExecution(thread, plan.turnId, controller.signal)
      .then((view) => {
        if (!controller.signal.aborted) setPast(view);
      })
      .catch(() => {
        if (!controller.signal.aborted) setPast(undefined);
      });
    return () => controller.abort();
  }, [thread, plan.turnId, plan.run, needsView]);
  const view = execution?.turnId === plan.turnId ? execution : needsView ? past : undefined;
  const decision = view?.nodes.find((n) => n.role === "decision" && n.version === version)?.state;
  const segment = node && segmentFor(view, plan, node.id, node.attempt);
  const path = `threads/${thread}/dags/${plan.turnId}/${version}/nodes/${node?.id}`;
  const { rows, paths } = layout(nodes);
  const finished = nodes.filter((n) => !["pending", "running"].includes(n.status)).length;
  const outcome = node && deliveryLabel(node, segment?.physicalState);
  const expired = status === "awaiting_confirmation" && !awaiting(plan);
  return (
    <section className="dag" aria-label={"协作计划 V" + version}>
      <div className="dag-heading">
        <Workflow />
        {plan.exampleId ? "示例计划" : "协作计划"} · {plan.turnId.slice(0, 6)} / V{version}
        <span aria-live="polite">
          {expired
            ? planStages.expired
            : status === "revising" && decision === "replan"
              ? "正在重新规划"
              : status === "resuming" && decision === "direct"
                ? "正在直接回答"
                : planStages[status]}
        </span>
      </div>
      <strong>{plan.title}</strong>
      <p>
        {status === "awaiting_confirmation" && !expired
          ? "逐个点开子任务，核对目标、材料、工具和交付要求。"
          : `${nodes.length} 个子任务 · 已结束 ${finished}/${nodes.length}`}
        {nodes.some((n) => n.status === "failed") &&
          " · " + nodes.filter((n) => n.status === "failed").length + " 失败"}
        {nodes.some((n) => n.status === "skipped") &&
          " · " + nodes.filter((n) => n.status === "skipped").length + " 已跳过"}
      </p>
      {decision === "direct" && <p>已选择直接回答，未派发子任务。</p>}
      {decision === "replan" && <p>已请求重新规划，替换版本需要重新确认。</p>}
      <div className="dag-board">
        <svg
          className="dag-lines"
          viewBox={`0 0 1000 ${rows.length * 120 - 36}`}
          preserveAspectRatio="none"
          aria-hidden
        >
          {paths.map((d, i) => (
            <path key={i} d={d} vectorEffect="non-scaling-stroke" />
          ))}
        </svg>
        {rows.map((row, i) => (
          <div key={i} className="dag-row">
            {row.map((n) => (
              <button
                type="button"
                key={n.id}
                data-status={n.status}
                title={n.title}
                aria-expanded={selected === n.id}
                aria-controls={selected === n.id ? id : undefined}
                aria-pressed={selected === n.id}
                onClick={() => select(selected === n.id ? "" : n.id)}
              >
                <small>
                  {nodeStatus(plan, n, execution)}
                  {n.role === "reviewer" ? " · 评审" : n.repair ? " · 纠正" : ""}
                  <ChevronDown aria-hidden />
                </small>
                <b>{n.title}</b>
              </button>
            ))}
          </div>
        ))}
      </div>
      {node && (
        <div className="dag-detail" id={id}>
          <strong>{node.title}</strong>
          <p>
            第 {node.attempt ?? 1} 次 · {nodeStatus(plan, node, view)}
          </p>
          {outcome && (
            <p className="delivery-status" data-result-state={node.validation}>
              {outcome}
            </p>
          )}
          {segment && node.status === "failed" && <p>{sourceLabel(segment.source)}</p>}
          {node.status === "failed" && <p className="node-issue">{failure(view, segment, node.error)}</p>}
          {node.status === "skipped" && <p className="node-issue">{skipped(plan, node, view, segment)}</p>}
          {active && <Retry plan={plan} task={node} controls={retry} />}
          {node.history?.map((h) => (
            <PastAttempt key={path + h.attempt} path={path} node={node} plan={plan} history={h} view={view} />
          ))}
          {node.publication && (
            <p>
              {
                { held: "等待评审，文件暂未开放", blocked: "评审未通过，文件不可用", approved: "评审通过" }[
                  node.publication
                ]
              }
            </p>
          )}
          {node.review && (
            <div className="response">
              <strong>{node.review.verdict === "approve" ? "评审通过" : "评审拒绝"}</strong> ·{" "}
              {node.review.feedback}
            </div>
          )}
          <NodeContract plan={plan} task={node} defaultModel={defaultModel} sharedLimit={view?.usage.limit} />
          {active && status === "running" && ["pending", "running"].includes(node.status) && (
            <button
              className="danger"
              disabled={busy || node.cancelling}
              onClick={() => decide(plan, "cancel", undefined, node.id)}
            >
              停止子任务
            </button>
          )}
          {["running", "succeeded", "failed", "cancelled"].includes(node.status) && (
            <>
              <ModelUsage
                key={path + node.attempt}
                thread={thread}
                turn={plan.turnId}
                active={node.status === "running"}
                node={{ id: node.id, version }}
              />
              <Detail
                key={path + node.attempt + node.publication}
                path={path}
                attempt={node.attempt}
                released={!node.publication || node.publication === "approved"}
                status={node.status}
                reviewer={node.role === "reviewer"}
              />
            </>
          )}
        </div>
      )}
      {(node || awaiting(plan)) && <PlanScope plan={plan} />}
      {plan.feedback && <p>修改意见 · {plan.feedback}</p>}
      {active && isOpen(plan) && status !== "cancelling" && (
        <div className="dag-actions" role="group" aria-label="处理协作计划">
          {choices.map(
            ([action, label, hint]) =>
              (awaiting(plan) || action === "cancel") && (
                <button
                  key={action}
                  disabled={busy}
                  className={
                    action === "confirm" ? "primary" : action === "cancel" ? "stop-group" : undefined
                  }
                  onClick={() => (action === "revise" ? revise() : decide(plan, action))}
                  aria-label={label}
                  title={hint}
                  aria-describedby={id + action}
                >
                  {label}
                  <small id={id + action}>{hint}</small>
                </button>
              ),
          )}
        </div>
      )}
    </section>
  );
}

function PastAttempt({
  path,
  node,
  plan,
  history,
  view,
}: {
  path: string;
  node: NodeView;
  plan: DagView;
  history: NonNullable<NodeView["history"]>[number];
  view?: ExecutionView;
}) {
  const [open, toggle] = useState(false);
  const segment = segmentFor(view, plan, node.id, history.attempt);
  const outcome = deliveryLabel(history, segment?.physicalState);
  return (
    <div className="past-attempt">
      <button aria-expanded={open} onClick={() => toggle(!open)}>
        历史 · 第 {history.attempt} 次 · {nodeStates[history.status]}
        {history.repair && " · 自动纠正"}
        <ChevronDown />
      </button>
      {open && (
        <>
          {outcome && (
            <p className="delivery-status" data-result-state={history.validation}>
              {outcome}
            </p>
          )}
          {history.status === "failed" && <p>{sourceLabel(segment?.source)}</p>}
          <p>
            {history.status === "skipped"
              ? skipped(plan, node, view, segment, history.error)
              : failure(view, segment, history.error)}
          </p>
          <Detail
            path={path}
            attempt={history.attempt}
            status={history.status}
            reviewer={node.role === "reviewer"}
            released={false}
          />
        </>
      )}
    </div>
  );
}
