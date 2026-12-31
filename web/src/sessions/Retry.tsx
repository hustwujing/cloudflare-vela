import { useState } from "react";
import { RotateCcw } from "lucide-react";
import type { DagView, NodeView } from "../api/client";
import { canRetry, denied, dependencies } from "../execution/attempts";

export type RetryControls = {
  allowed: boolean;
  busy: boolean;
  error: string;
  submit: (plan: DagView, node: NodeView) => void;
};

function downstream(plan: DagView, task: NodeView) {
  const affected = new Set([task.id]);
  for (let i = 0; i < plan.nodes.length; i++) {
    for (const child of plan.nodes) {
      if (
        child.status === "skipped" &&
        ["dependency_failed", "review_blocked"].includes(child.error ?? "") &&
        dependencies(plan, child).some((parent) => affected.has(parent.id))
      )
        affected.add(child.id);
    }
  }
  return plan.nodes.filter((n) => affected.has(n.id) && n !== task).map((n) => n.title);
}

type Props = { plan: DagView; task: NodeView; controls?: RetryControls };
export function Retry({ plan, task, controls }: Props) {
  if (task.status !== "failed") return null;
  if (task.retryDenied) return <p>暂不可重试 · {denied[task.retryDenied]}</p>;
  if (!controls?.allowed || !canRetry(plan, task)) return null;
  const identity = [plan.turnId, plan.version, plan.digest, plan.run, task.id, task.attempt].join("/");
  return <ConfirmRetry key={identity} task={task} plan={plan} controls={controls} />;
}

function ConfirmRetry({ plan, task, controls }: Required<Props>) {
  const [confirming, setConfirming] = useState(false);
  const skipped = downstream(plan, task);
  return (
    <div className="node-retry">
      {!confirming ? (
        <button disabled={controls.busy} onClick={() => setConfirming(true)}>
          <RotateCcw aria-hidden />
          重试子任务
        </button>
      ) : (
        <div role="group" aria-label="确认重试子任务">
          <strong>
            重试「{task.title}」第 {task.attempt! + 1} 次？
          </strong>
          <p>
            重试沿用 V{plan.version} 的目标、获准材料、工具及交付要求。
            {skipped.length > 0 && "上游放行后可能启动已跳过的「" + skipped.join("、") + "」。"}
            成功节点不会重跑，将重新汇总。
          </p>
          <p>继续消耗原任务额度。请核实已有变更，避免重复写入等副作用。需要审批的操作仍须单独批准。</p>
          <button
            disabled={controls.busy}
            className="primary"
            onClick={() => {
              setConfirming(false);
              controls.submit(plan, task);
            }}
          >
            确认重试
          </button>
          <button onClick={() => setConfirming(false)}>暂不重试</button>
        </div>
      )}
    </div>
  );
}
