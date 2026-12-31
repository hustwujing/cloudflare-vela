import { useId, useLayoutEffect, useRef, useState } from "react";
import {
  Bot,
  CheckCheck,
  ChevronRight,
  ClipboardCheck,
  Crosshair,
  GitMerge,
  Maximize,
  Minus,
  Plus,
  Search,
  ShieldCheck,
} from "lucide-react";
import { TurnFiles } from "../components/FileCard";
import { Retry } from "../sessions/Retry";
import { NodeContract, PlanScope } from "../sessions/Contract";
import { deliveryLabel, failure, skipped, sourceLabel } from "./attempts";
import { Detail } from "../sessions/Dag";
import { layout, width, height, edgeName } from "./layout";
import {
  active,
  attemptLabel,
  category,
  current,
  duration,
  elapsed,
  number,
  planFor,
  raw,
  roles,
  stage,
  state,
  title,
  type ExecutionNode,
} from "./model";
import type { Run } from "./useRun";
import { Timeline, Totals } from "./Timeline";
import "./graph.css";

const icons = {
  primary: Bot,
  worker: ClipboardCheck,
  reviewer: ShieldCheck,
  decision: CheckCheck,
  join: GitMerge,
};
const groups = { live: "进行中", waiting: "等待中", issue: "异常或取消", unknown: "未知", done: "已结束" };
type Camera = { x: number; y: number; scale: number };
function NodeInfo({ run, node, jump }: { run: Run; node: ExecutionNode; jump: (id: string) => void }) {
  const v = run.view!;
  const { plan, task } = planFor(node, v.turnId, run.history);
  const label = attemptLabel(node, v, run.history);
  const currentAttempt = task && (task.attempt ?? 1) === (node.attempt ?? 1);
  const prior = task?.history?.find((h) => h.attempt === (node.attempt ?? 1));
  const final = !v.edges.some((e) => e.kind === "checkpoint" && e.from === node.id);
  const Icon = icons[node.role];
  const name = title(node, v, run.history);
  const outcome = deliveryLabel(node, node.physicalState);
  const path = "threads/" + v.threadId + "/dags/" + v.turnId + "/" + node.version + "/nodes/" + node.nodeId;
  const released =
    currentAttempt &&
    task.status === "succeeded" &&
    node.state === "succeeded" &&
    node.resultUrl === "/api/" + path &&
    [node.publication, task.publication].every((p) => !p || p === "approved");
  const links = v.edges.filter((e) => e.from === node.id || e.to === node.id);
  return (
    <section className="node-inspection" aria-label="节点详情">
      <div className="node-title">
        <Icon />
        <div>
          <small>
            {roles[node.role]} {node.version && " · V" + node.version}
            {label && " · " + label}
            {node.continuation && " · 断点续行"}
          </small>
          <strong>{name}</strong>
        </div>
      </div>
      <div className="node-summary">
        <div className="event-line">
          <strong className={category(node) === "issue" ? "event-warning" : undefined}>
            {stage(v, node)}
          </strong>
          <small>{duration(elapsed(node.startedAt, node.endedAt, active(node), run.now))}</small>
        </div>
        {outcome && (
          <p className="delivery-status" data-result-state={node.validation}>
            {outcome}
          </p>
        )}
        {node.nodeId && <p>{sourceLabel(node.source)}</p>}
        {node.state === "failed" && <p className="event-warning">{failure(v, node)}</p>}
        {node.state === "skipped" && plan && task && (
          <p className="event-warning">{skipped(plan, task, v, node)}</p>
        )}
        {node.state === "failed" && final && currentAttempt && plan && plan === run.history.at(-1) && (
          <Retry plan={plan} task={task} controls={run.failed ? undefined : run.retry} />
        )}
        {run.retry?.error && (
          <p role="alert" className="event-warning">
            {run.retry.error}
          </p>
        )}
        {node.verdict && (
          <p>
            {node.verdict === "approve" ? "评审通过" : "评审拒绝"}
            {task?.review?.verdict === node.verdict && " · " + task.review.feedback}
          </p>
        )}
        {node.publication && (
          <p>
            {
              { approved: "评审已放行", held: "等待评审，文件暂未开放", blocked: "评审未通过，文件不可用" }[
                node.publication
              ]
            }
          </p>
        )}
        {node.role === "decision" && node.state === "pending" && <p>请在当前计划卡片核对并决定。</p>}
        {task && plan && (
          <NodeContract plan={plan} task={task} historical={!!prior} sharedLimit={v.usage.limit} />
        )}
        {plan && (task || node.role === "decision" || node.mode === "summary") && <PlanScope plan={plan} />}
        {node.liveTargetId && v.nodes.some((n) => n.id === node.liveTargetId) && (
          <button onClick={() => jump(node.liveTargetId!)}>
            查看接收任务
            <ChevronRight />
          </button>
        )}
      </div>
      <Totals run={run} node={node} />
      <Timeline run={run} node={node} />
      {!!links.length && (
        <div className="node-links">
          <strong>依赖关系</strong>
          {links.map((e) => {
            const incoming = e.to === node.id;
            const other = v.nodes.find((n) => n.id === (incoming ? e.from : e.to));
            return (
              other && (
                <button key={e.from + ":" + e.to + e.kind} onClick={() => jump(other.id)}>
                  <small>
                    {incoming ? "上游" : "下游"} · {edgeName[e.kind]}
                  </small>
                  {[title(other, v, run.history), state(other, v), attemptLabel(other, v, run.history)]
                    .filter(Boolean)
                    .join(" · ")}
                  <ChevronRight />
                </button>
              )
            );
          })}
        </div>
      )}
      {released && node.role !== "reviewer" && (
        <div className="node-result">
          <strong>公开输出</strong>
          <Detail key={path} path={path} attempt={task.attempt} status={task.status} reviewer={false} />
        </div>
      )}
      {prior && final && (
        <div className="node-result">
          <strong>历史记录</strong>
          <Detail
            key={path}
            path={path}
            attempt={prior.attempt}
            status={prior.status}
            reviewer={node.role === "reviewer"}
            released={false}
          />
        </div>
      )}
      {node.role === "primary" &&
        label !== "历史" &&
        node.resultUrl === "/api/threads/" + v.threadId + "/messages" &&
        run.selected && <TurnFiles files={run.selected.artifacts} plans={run.history} graph />}
    </section>
  );
}

export function Graph({ run }: { run: Run }) {
  const v = run.view!;
  const map = layout(v);
  const canvas = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 940, h: 620 });
  const [camera, setCamera] = useState<Camera>();
  const drag = useRef<{ pointer: number; x: number; y: number; start: Camera } | undefined>(undefined);
  const [selected, setSelected] = useState(run.focus ?? current(v)?.id);
  const [allCalls, setAllCalls] = useState(false);
  const nodeButton = useRef<HTMLButtonElement>(null);
  const [filter, setFilter] = useState("");
  const [query, setQuery] = useState("");
  const arrow = useId();
  const node = v.nodes.find((n) => n.id === selected) ?? current(v);
  const matches = Array.from(map.places.values()).filter(
    ({ node: n }) =>
      (!filter || category(n) === filter) &&
      (roles[n.role] + " " + title(n, v, run.history)).toLowerCase().includes(query.trim().toLowerCase()),
  );
  const fit = Math.min(1.12, Math.max(1, size.w - 48) / map.w, Math.max(1, size.h - 48) / map.h);
  function centered(scale: number, id?: string): Camera {
    const place = id && map.places.get(id);
    const axis = (viewport: number, extent: number, point: number) => {
      if (extent * scale <= viewport - 60) return (viewport - extent * scale) / 2;
      return Math.max(viewport - extent * scale - 30, Math.min(30, viewport / 2 - point * scale));
    };
    return {
      scale,
      x: axis(size.w, map.w, place ? place.x + width / 2 : map.w / 2),
      y: axis(size.h, map.h, place ? place.y + height / 2 + map.top : map.h / 2) + map.top * scale,
    };
  }
  const pose = camera ?? (fit < 0.77 ? centered(0.92, node?.id) : centered(fit));
  function zoom(multiplier: number, x = size.w / 2, y = size.h / 2) {
    const scale = Math.max(0.05, Math.min(2.25, pose.scale * multiplier));
    setCamera({
      scale,
      x: x + ((pose.x - x) * scale) / pose.scale,
      y: y + ((pose.y - y) * scale) / pose.scale,
    });
  }
  function jump(id: string) {
    setAllCalls(false);
    setSelected(id);
    setCamera(centered(Math.max(pose.scale, 0.9), id));
  }
  function next() {
    if (matches.length)
      jump(matches[(matches.findIndex((p) => p.node.id === node?.id) + 1) % matches.length].node.id);
  }
  useLayoutEffect(() => {
    const el = canvas.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      setSize({ w: el.clientWidth, h: el.clientHeight });
      setCamera(undefined);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [!!node]);
  if (!node)
    return (
      <section className="node-inspection">
        <p>暂无运行节点</p>
        <Totals run={run} />
        <Timeline run={run} />
      </section>
    );
  return (
    <div className="graph-body">
      <div className="graph-left">
        <div className="graph-tools">
          <select aria-label="筛选状态" value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">全部状态</option>
            {Object.entries(groups).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <label>
            <Search />
            <input
              placeholder="定位节点"
              aria-label="定位节点"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) next();
              }}
            />
          </label>
          {matches.length ? (
            <button onClick={next}>下一个{(query || filter) && " · " + matches.length}</button>
          ) : (
            <span>无匹配节点</span>
          )}
          <div className="graph-legend">
            {Object.entries(groups).map(([key, label]) => (
              <span key={key} data-tone={key}>
                {label}
              </span>
            ))}
          </div>
        </div>
        <div
          className="graph-canvas"
          ref={canvas}
          aria-label="运行图画布"
          role="group"
          tabIndex={0}
          onPointerDown={(e) => {
            if (e.button !== 0 || (e.target as Element).closest("button")) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, start: pose };
          }}
          onPointerMove={(e) => {
            const d = drag.current;
            if (d?.pointer === e.pointerId)
              setCamera({ ...d.start, x: d.start.x + e.clientX - d.x, y: d.start.y + e.clientY - d.y });
          }}
          onLostPointerCapture={() => {
            drag.current = undefined;
          }}
          onWheel={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            zoom(Math.exp(-e.deltaY * 0.0015), e.clientX - rect.left, e.clientY - rect.top);
          }}
          onKeyDown={(e) => {
            if (e.key === "+" || e.key === "=") zoom(1.2);
            else if (e.key === "-") zoom(1 / 1.2);
            else if (e.key === "Home") setCamera(centered(fit));
            else if (e.key.startsWith("Arrow"))
              setCamera({
                ...pose,
                x: pose.x + (e.key === "ArrowLeft" ? 60 : e.key === "ArrowRight" ? -60 : 0),
                y: pose.y + (e.key === "ArrowUp" ? 60 : e.key === "ArrowDown" ? -60 : 0),
              });
            else return;
            e.preventDefault();
          }}
        >
          <div
            className="graph-plane"
            style={{ transform: "translate(" + pose.x + "px," + pose.y + "px) scale(" + pose.scale + ")" }}
          >
            <svg className="graph-lines" aria-hidden="true">
              <defs>
                <marker
                  id={arrow}
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="5"
                  markerHeight="5"
                  orient="auto-start-reverse"
                >
                  <polygon points="0,0 10,5 0,10" fill="context-stroke" />
                </marker>
              </defs>
              {map.paths.map(({ edge, d, labelX, labelY }) => {
                const related = edge.from === node.id || edge.to === node.id;
                return (
                  <g key={edge.from + ":" + edge.to + edge.kind} data-related={related} data-kind={edge.kind}>
                    <path d={d} markerEnd={"url(#" + arrow + ")"} />
                    {(related || edge.kind === "proposal" || edge.kind === "resume") && (
                      <text x={labelX} y={labelY - 7} textAnchor="middle">
                        {edgeName[edge.kind]}
                      </text>
                    )}
                  </g>
                );
              })}
            </svg>
            {Array.from(map.places.values()).map(({ node: n, x, y }) => {
              const Icon = icons[n.role];
              const label = title(n, v, run.history);
              const calls = v.rounds.filter((r) => r.segmentId === n.id);
              const measured = calls.filter((r) => raw(r) !== null);
              const token = measured.reduce((sum, r) => sum + raw(r)!, 0);
              const ms = elapsed(n.startedAt, n.endedAt, active(n), run.now);
              const text = state(n, v);
              const attempt = attemptLabel(n, v, run.history);
              return (
                <button
                  key={n.id}
                  className="graph-node"
                  style={{ left: x, top: y, width, height }}
                  data-tone={category(n)}
                  data-match={matches.some((m) => m.node === n)}
                  aria-label={
                    roles[n.role] +
                    (n.version ? " · V" + n.version : "") +
                    (attempt ? " · " + attempt : "") +
                    (n.repair ? " · 自动纠正" : "") +
                    (n.continuation ? " · 续" : "") +
                    " · " +
                    label +
                    " · " +
                    text
                  }
                  title={label}
                  aria-pressed={node.id === n.id}
                  onClick={() => {
                    setAllCalls(false);
                    setSelected(n.id);
                    setCamera(pose);
                  }}
                  onFocus={(e) => {
                    if (!e.currentTarget.matches(":focus-visible")) return;
                    if (
                      x * pose.scale + pose.x < 0 ||
                      (x + width) * pose.scale + pose.x > size.w ||
                      y * pose.scale + pose.y < 0 ||
                      (y + height) * pose.scale + pose.y > size.h
                    )
                      setCamera(centered(Math.max(0.9, pose.scale), n.id));
                  }}
                >
                  <span className="graph-role">
                    <Icon />
                    <span>
                      {n.repair ? "自动纠正" : roles[n.role]}
                      {n.version && " V" + n.version}
                      {attempt &&
                        " · " +
                          attempt.replace("历史 · 第 ", "历史").replace("第 ", "第").replace(" 次", "次")}
                      {n.continuation && " 续"}
                    </span>
                    <i />
                  </span>
                  <strong title={label}>{label}</strong>
                  <span className="graph-state">
                    {text}
                    {ms !== null && " · " + duration(ms)}
                    {calls.length > 0 && " · " + calls.length + " 轮"}
                  </span>
                  {!!measured.length && <span className="graph-token">{number(token)} Token</span>}
                </button>
              );
            })}
          </div>
          {map.w * pose.scale > size.w && (
            <svg
              className="graph-overview"
              aria-hidden="true"
              viewBox={[-30, -map.top - 30, map.w + 60, map.h + 60].join(" ")}
            >
              {map.paths.map(({ d }, i) => (
                <path key={i} d={d} fill="none" stroke="#94c4d0" strokeWidth={6} />
              ))}
              {Array.from(map.places.values()).map(({ node: n, x, y }) => (
                <rect
                  key={n.id}
                  x={x}
                  y={y}
                  width={width}
                  height={height}
                  rx={15}
                  data-tone={category(n)}
                  fill={n.id === node.id ? "white" : "var(--tone)"}
                />
              ))}
              <rect
                fill="#94d3e414"
                stroke="#c8f9ff"
                strokeWidth={8}
                x={-pose.x / pose.scale}
                y={-pose.y / pose.scale}
                width={size.w / pose.scale}
                height={size.h / pose.scale}
              />
            </svg>
          )}
        </div>
        <div className="graph-bottom">
          <span>拖动画布 · 滚轮缩放</span>
          <button aria-label="缩小" onClick={() => zoom(1 / 1.2)}>
            <Minus />
          </button>
          {Math.round(pose.scale * 100)}%
          <button aria-label="放大" onClick={() => zoom(1.2)}>
            <Plus />
          </button>
          <button onClick={() => setCamera(centered(fit))}>
            <Maximize />
            适应画布
          </button>
          <button aria-label="定位所选节点" onClick={() => jump(node.id)}>
            <Crosshair />
          </button>
        </div>
      </div>
      <div className="graph-inspector">
        <div className="graph-scope" role="group" aria-label="查看执行记录">
          <button ref={nodeButton} aria-pressed={!allCalls} onClick={() => setAllCalls(false)}>
            节点详情
          </button>
          <button aria-pressed={allCalls} onClick={() => setAllCalls(true)}>
            全部调用 · {v.rounds.length} 轮
          </button>
        </div>
        {allCalls ? (
          <section className="node-inspection" aria-label="全部调用">
            <Totals run={run} />
            <Timeline
              run={run}
              callsOnly
              locate={(id) => {
                nodeButton.current?.focus({ preventScroll: true });
                jump(id);
              }}
            />
          </section>
        ) : (
          <NodeInfo key={node.id} node={node} run={run} jump={jump} />
        )}
      </div>
    </div>
  );
}
