import { failureText } from "../../../src/contracts/failures";
import { ArrowLeft, ClipboardList, FolderOpen, PanelLeft, Workflow, Activity } from "lucide-react";
import { deliveryLabel, turnFailure } from "../execution/attempts";
import { nodeStatus } from "../sessions/Dag";
import type { DagView, Thread } from "../api/client";
import { duration, summary } from "../execution/model";
import type { Run } from "../execution/useRun";
import type { Layout } from "../sessions/useLayout";
import { activityLabel } from "../sessions/ThreadControl";
import "./tasks.css";

export const labels = {
  draft: "草稿",
  idle: "空闲",
  queued: "排队中",
  running: "执行中",
  waiting: "待处理",
  pausing: "正在暂停",
  paused: "已暂停",
  resuming: "正在恢复",
  cancelling: "正在停止",
  stopped: "已停止",
  succeeded: "已完成",
  failed: "执行失败",
};
export type TaskNav = { back: () => void; create: () => void };
export function TaskHeading({ layout, nav, run }: { layout: Layout; nav: TaskNav; run?: Run }) {
  return (
    <header className="task-heading">
      <button
        id="sidebar-toggle"
        aria-label="对话列表"
        title="对话列表"
        aria-expanded={layout.sidebar}
        onClick={layout.toggleNav}
      >
        <PanelLeft />
      </button>
      <button onClick={nav.back} aria-label="返回聊天" title="返回聊天">
        <ArrowLeft />
        <span>返回聊天</span>
      </button>
      <strong>
        <ClipboardList />
        Vela 任务中心
      </strong>
      {run && (
        <>
          <button id="workspace-toggle" title="项目文件" aria-label="项目文件" onClick={() => run.show(true)}>
            <FolderOpen />
          </button>
          <button className="primary" onClick={nav.create}>
            新建任务
          </button>
        </>
      )}
    </header>
  );
}
function Wave() {
  return (
    <svg aria-hidden className="task-wave" viewBox="0 0 760 60" preserveAspectRatio="none">
      {Array.from({ length: 20 }, (_, i) => (
        <path
          key={i}
          d={`M-10 ${18 + i} C180 ${52 - i * 1.4} 260 ${10 + i * 2} 420 33 S630 ${6 - i * 0.7} 770 ${23 + i}`}
        />
      ))}
      {[12, 138, 168, 304, 418, 487, 623, 673, 743].map((x, i) => (
        <circle key={x} cx={x} cy={[29, 35, 34, 30, 33, 30, 16, 15, 30][i]} r="3" />
      ))}
    </svg>
  );
}
export function Overview({ row, run, plans = [] }: { row?: Thread; run?: Run; plans?: DagView[] }) {
  const id = row?.turnId ?? run?.automatic?.turnId;
  const stats = run?.view && run.turn === id ? summary(run.view, run.now) : undefined;
  const group = row?.subtasks;
  const queue = row?.admission;
  const plan = plans.findLast((p) => p.turnId === id);
  return (
    <section className="task-overview">
      <Wave />
      {run && (
        <div className="task-shortcuts">
          <button
            aria-label="打开执行进度"
            title="打开执行进度"
            disabled={!id}
            onClick={() => id && run.inspect(id)}
          >
            <Activity />
          </button>
          <button aria-label="运行图" title="运行图" disabled={!id} onClick={() => id && run.openGraph(id)}>
            <Workflow />
          </button>
        </div>
      )}
      <small>任务进度</small>
      <h2>任务详情</h2>
      {!row ? (
        <p>提交或选择一条任务查看进度。</p>
      ) : (
        <>
          <div className="task-metrics">
            <b>{labels[row.status]}</b>
            {!!row.decisions && <span>{row.decisions} 项待处理</span>}
            {row.priority && <span>优先级 {row.priority}</span>}
            {queue?.position != null && <span>队列第 {queue.position} 位</span>}
            {stats && <span>耗时 {duration(stats.ms, true)}</span>}
            {!!row.usage?.requests && <span>{row.usage.requests} 轮模型调用</span>}
          </div>
          <h3>{row.title || "未命名任务"}</h3>
          <p>
            {row.status === "failed" && id
              ? turnFailure(run?.view, id, row.failure?.code ?? queue?.error)
              : queue?.error ? failureText(queue.error) : stats?.text || labels[row.status]}
          </p>
          {!!group?.total && (
            <div className="task-group">
              <b>任务组成</b>
              <span>
                {group.finished}/{group.total} 已结束 · {group.succeeded} 成功 · {group.failed} 失败
              </span>
              <progress aria-label="子任务进度" max={group.total} value={group.finished} />
              {plan?.nodes.map((node) => (
                <div className="task-node" key={node.id}>
                  <b>{node.title}</b>
                  <span>
                    {node.attempt && "第 " + node.attempt + " 次 · "}
                    {nodeStatus(plan, node, run?.view)}
                    {deliveryLabel(node) && (
                      <>
                        <br />
                        {deliveryLabel(node)}
                      </>
                    )}
                  </span>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
export function Latest({ row, reveal }: { row: Thread; reveal: () => void }) {
  return (
    <div className="task-latest">
      <b>最新进展</b>
      {row.turnId && row.idle && <button onClick={reveal}>查看结果 ↓</button>}
      <time>{new Date(row.updatedAt).toLocaleString("zh-CN")}</time>
      <p>
        {row.activity ? activityLabel(row.activity) : labels[row.status]}
        {!!row.deliverables && " · " + row.deliverables + " 个交付文件"}
      </p>
    </div>
  );
}
