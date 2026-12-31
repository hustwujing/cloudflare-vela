import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Activity, AudioLines, ChevronRight, RefreshCw, Workflow, X } from "lucide-react";
import { type Run } from "./useRun";
import { duration, summary, title } from "./model";
import { Timeline, Totals } from "./Timeline";
import "./execution.css";
import { Workspace } from "./Workspace";
import { Graph } from "./Graph";

export function RunControls({ run }: { run: Run }) {
  const description = useId();
  if (!run.turn) return null;
  const current = run.automatic!;
  const historical = current.turnId !== run.turn;
  const resume = "返回当前任务 " + (run.turns.indexOf(current) + 1);
  const status = !historical && run.view ? summary(run.view, run.now) : undefined;
  const rounds = status && !status.ongoing && run.view?.rounds.length;
  return (
    <div className="run-controls">
      <button
        className="run-pill"
        data-live={status?.ongoing}
        aria-label={historical ? resume : "打开执行进度"}
        aria-describedby={status ? description : undefined}
        onClick={() => run.inspect(current.turnId)}
      >
        <AudioLines />
        <span id={description}>
          {rounds ? rounds + " 轮 · " : ""}
          {historical ? resume : (status?.text ?? "执行进度")}
        </span>
        {status && status.ms !== null && <time>{duration(status.ms, true)}</time>}
      </button>
      <button className="graph-open" onClick={() => run.openGraph(current.turnId)}>
        <Workflow />
        运行图
      </button>
    </div>
  );
}
export function RunShortcuts({ run, id, index }: { run: Run; id: string; index: number }) {
  const description = useId();
  const rounds = id === run.turn ? run.view?.rounds.length : undefined;
  return (
    <div className="run-shortcuts">
      <button
        aria-label={"查看任务 " + index + " 的执行进度"}
        aria-describedby={rounds === undefined ? undefined : description}
        onClick={() => run.inspect(id)}
      >
        <Activity />
        <span id={description}>{rounds === undefined ? "进度" : rounds + " 轮"}</span>
      </button>
      <button aria-label={"查看任务 " + index + " 的运行图"} onClick={() => run.openGraph(id)}>
        <Workflow />
        运行图
      </button>
    </div>
  );
}
function TaskSelect({ run }: { run: Run }) {
  return (
    <select aria-label="查看任务" value={run.turn} onChange={(e) => run.select(e.target.value)}>
      {run.turns.map((t, i) => (
        <option key={t.turnId} value={t.turnId}>
          任务 {i + 1} · {Array.from(t.text).slice(0, 32).join("")}
        </option>
      ))}
    </select>
  );
}
function Reload({ run }: { run: Run }) {
  return (
    <button aria-label="刷新进度" onClick={run.reload}>
      <RefreshCw />
    </button>
  );
}
function Notice({ run }: { run: Run }) {
  if (run.failed)
    return (
      <p className="run-warning" role="status">
        {run.view ? "更新失败，当前显示上次记录" : "暂时无法读取执行记录，请刷新进度。"}
      </p>
    );
  if (!run.view) return <p role="status">正在读取执行记录…</p>;
  if (run.view.truncated) return <p className="run-warning">部分记录尚未加载或已超出历史范围。</p>;
  return null;
}
function Progress({ run }: { run: Run }) {
  const v = run.view;
  const status = v && summary(v, run.now);
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (ref.current) ref.current.scrollTop = 0;
  }, [run.turn]);
  if (!run.turn)
    return (
      <div className="no-run">
        <Activity />
        <strong>暂无执行记录</strong>
        <p>发送消息后，可在这里查看每轮模型调用、工具活动和运行图。</p>
      </div>
    );
  return (
    <section ref={ref} className="progress-content">
      <TaskSelect run={run} />
      <div key={run.turn}>
        <Notice run={run} />
        {status && v && (
          <>
            <div className="run-summary">
              <strong role="status">
                <AudioLines />
                {status.text}
              </strong>
              {status.node && (
                <p>
                  {title(status.node, v, run.history)} · {v.nodes.length} 个节点
                </p>
              )}
              <div className="run-stats">
                <span>
                  任务耗时<b>{duration(status.ms, true)}</b>
                </span>
                <span>
                  模型调用
                  <b>
                    {v.rounds.length} <small>轮</small>
                  </b>
                </span>
              </div>
              <button onClick={() => run.openGraph()}>
                <Workflow />
                查看运行图
                <ChevronRight />
              </button>
            </div>
            <Totals run={run} />
            <Timeline run={run} locate={(id) => run.openGraph(run.turn, id)} />
          </>
        )}
      </div>
    </section>
  );
}
function Modal({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    const previous = document.activeElement;
    if (el.showModal) el.showModal();
    else el.open = true;
    return () => {
      el.close?.();
      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
    };
  }, []);
  return createPortal(
    <dialog ref={ref} aria-label={title} className="run-modal" onCancel={close}>
      {children}
    </dialog>,
    document.body,
  );
}
export function RunInspector({ run, files }: { run: Run; files: ReactNode }) {
  const close = run.closeGraph;
  return (
    <>
      <Workspace run={run} files={files} progress={<Progress run={run} />} />
      {run.graph && (
        <Modal title="运行图" close={close}>
          <div className="graph-heading">
            <strong>
              <Workflow />
              运行图
            </strong>
            <TaskSelect run={run} />
            {run.view && (
              <span>
                {run.view.nodes.length} 个节点 · {run.view.edges.length} 条依赖 · {run.view.rounds.length}{" "}
                轮调用
              </span>
            )}
            <Reload run={run} />
            <button aria-label="关闭运行图" onClick={close}>
              <X />
            </button>
          </div>
          <Notice run={run} />
          {run.view && <Graph key={run.turn} run={run} />}
        </Modal>
      )}
    </>
  );
}
