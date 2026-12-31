import { useState } from "react";
import {
  ArrowUpRight,
  Bot,
  ChartNoAxesColumn,
  ChevronDown,
  CircleCheck,
  CircleDot,
  CircleQuestionMark,
  CircleX,
  Clock3,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import { activityLabel } from "../sessions/ThreadControl";
import { deliveryLabel, roundReason, sourceLabel, skipped, failure } from "./attempts";
import type { Run } from "./useRun";
import {
  actionLabel,
  attemptLabel,
  planFor,
  active,
  duration,
  elapsed,
  number,
  raw,
  roundStatus,
  state,
  title,
  usd,
  waitStatus,
  type ExecutionNode,
  type Round,
} from "./model";

function Breakdown({ r }: { r: Round }) {
  return (
    <div className="round-details">
      <div>
        {r.transport === "stream" ? "流式" : r.transport === "native" ? "原生" : "传输方式未知"} ·{" "}
        {r.simulated === true ? "模拟调用" : r.simulated === false ? "真实调用" : "来源未知"}
      </div>
      <div>
        {new Date(r.startedAt).toLocaleTimeString("zh-CN")} {r.status === "unknown" ? "用量登记" : "发起"}
        {r.responseAt !== null &&
          " · " +
            duration(r.responseAt - r.startedAt) +
            (r.transport === "stream" ? " 收到响应头" : " 收到响应")}
      </div>
      {r.action && (
        <div>
          返回动作 · {actionLabel(r.action)}（{r.action}）{r.adapter === "accepted" && " · 已接收"}
        </div>
      )}
      {r.settlement === "verified" ? (
        <>
          <div>
            原始 {number(raw(r))} · 加权 {number(r.weighted)} Token
          </div>
          <div>
            普通输入 {number(r.ordinary)} · 输出 {number(r.output)}
          </div>
          <div>
            缓存读取 {number(r.cached)} · 缓存写入 {number(r.cacheWrite)}
          </div>
          <div>已核验 · 估算费用 {usd(r.microUsd)}</div>
        </>
      ) : (
        <div>
          {r.settlement === "pending" ? "待结算 · 预留" : "暂估预留"} {number(r.heldTokens)} 加权 Token ·{" "}
          {usd(r.heldMicroUsd)}
        </div>
      )}
    </div>
  );
}

function Call({ r, now, agent, onNode }: { r: Round; now: number; agent: string; onNode?: () => void }) {
  const live = r.status === "running";
  const ms = live ? elapsed(r.startedAt, r.endedAt, true, now) : r.elapsedMs;
  const tone =
    r.status === "unknown"
      ? "unknown"
      : live
        ? "live"
        : r.status !== "completed" || r.adapter === "rejected"
          ? "issue"
          : "done";
  const Icon = { unknown: CircleQuestionMark, live: CircleDot, issue: CircleX, done: CircleCheck }[tone];
  return (
    <li className="run-call" data-tone={tone}>
      <details>
        <summary>
          <Icon className="event-dot" />
          <span>
            <span className="event-line">
              <strong>第 {r.index} 轮</strong>
              <b>{roundStatus(r)}</b>
              <small>{duration(ms)}</small>
              <ChevronDown />
            </span>
            <span className="event-label">
              {agent} · {r.model}
              {r.simulated && " · 模拟"}
            </span>
            {(r.action || !live) && (
              <span className="event-line">
                {r.action ? "返回 " + actionLabel(r.action) : ""}
                <small>
                  {r.settlement === "verified"
                    ? number(raw(r)) + " Token"
                    : r.settlement === "pending"
                      ? "待结算"
                      : "暂估"}
                </small>
              </span>
            )}
            {r.continuation && <span className="event-label">{actionLabel(r.continuation)}后续调用</span>}
            {r.adapter === "rejected" && <span className="event-warning">适配器拒绝</span>}
            {roundReason(r) && <span className="event-warning">{roundReason(r)}</span>}
          </span>
        </summary>
        <Breakdown r={r} />
        {onNode && (
          <button className="jump-node" onClick={onNode}>
            定位节点
            <ArrowUpRight />
          </button>
        )}
      </details>
    </li>
  );
}
type Props = { run: Run; node?: ExecutionNode; locate?: (node: string) => void };
export function Timeline({ run, node, locate, callsOnly }: Props & { callsOnly?: boolean }) {
  const v = run.view!;
  const nodes = node ? [node] : v.nodes;
  const calls = node ? v.rounds.filter((r) => r.segmentId === node.id) : v.rounds;
  const [filter, setFilter] = useState("全部");
  const identity = (n: ExecutionNode) =>
    n.role === "primary" && !n.continuation && n.mode === "primary"
      ? "主任务"
      : [title(n, v, run.history), n.version && "V" + n.version, attemptLabel(n, v, run.history)]
          .filter(Boolean)
          .join(" · ");
  const rows = calls.map((r) => {
    const n = nodes.find((n) => n.id === r.segmentId);
    return {
      time: r.startedAt,
      index: r.index,
      kind: "模型",
      element: (
        <Call
          key={r.id}
          r={r}
          now={run.now}
          agent={n ? identity(n) : "节点未知"}
          onNode={n && locate ? () => locate(n.id) : undefined}
        />
      ),
    };
  });

  for (const n of callsOnly ? [] : nodes) {
    const { plan, task } = planFor(n, v.turnId, run.history);
    const outcome = deliveryLabel(n, n.physicalState);
    const entries = [
      ...n.activities.map((a, i) => ({
        key: "activity" + i,
        label: a.label === "Tool" ? "工具活动" : activityLabel(a.label),
        from: a.startedAt,
        to: a.endedAt,
        text: { running: "进行中", completed: "已结束", interrupted: "已中断" }[a.status],
        Icon: Terminal,
        live: a.status === "running",
        issue: a.status === "interrupted",
      })),
      ...n.waits.map((w, i) => ({
        key: "wait" + i,
        label: actionLabel(w.action),
        from: w.startedAt,
        to: w.endedAt,
        text: waitStatus(w),
        Icon: ShieldCheck,
        live: w.status === "pending",
        issue: ["expired", "denied"].includes(w.status),
      })),
    ];

    if (
      !node &&
      (n.role !== "primary" ||
        n.continuation ||
        n.live ||
        n.error ||
        n.verdict ||
        n.state === "failed" ||
        n.state === "cancelled")
    ) {
      entries.push({
        key: "stage",
        label: identity(n),
        from: n.startedAt ?? n.createdAt,
        to: n.endedAt,
        text: n.verdict ? (n.verdict === "approve" ? "评审通过" : "评审拒绝") : state(n, v),
        Icon: Clock3,
        live: active(n),
        issue: !!n.error || n.state === "skipped" || n.state === "failed" || n.verdict === "reject",
      });
    }
    for (const e of entries) {
      const event = (
        <>
          <e.Icon className="event-dot" />
          <span>
            <span className="event-line">
              <strong>{e.label}</strong>
              <small>{e.text}</small>
            </span>
            <span className="event-label">
              {e.key.startsWith("wait")
                ? "审批与问答 · " + identity(n) + " · "
                : e.key !== "stage" && identity(n) + " · "}
              {duration(elapsed(e.from, e.to, e.live, run.now))}
            </span>
            {e.key === "stage" && outcome && <span className="event-label">{outcome}</span>}
            {e.key === "stage" && n.nodeId && <span className="event-label">{sourceLabel(n.source)}</span>}
            {e.key === "stage" && n.state === "failed" && (
              <span className="event-warning">{failure(v, n)}</span>
            )}
            {e.key === "stage" && n.state === "skipped" && plan && task && (
              <span className="event-warning">{skipped(plan, task, v, n)}</span>
            )}
          </span>
        </>
      );
      rows.push({
        time: e.from ?? 0,
        index: 0,
        kind: "活动",
        element: (
          <li
            className="run-event"
            key={n.id + e.key}
            data-tone={e.issue ? "issue" : e.live ? "live" : "done"}
          >
            {locate ? <button onClick={() => locate(n.id)}>{event}</button> : <div>{event}</div>}
          </li>
        ),
      });
    }
  }
  return (
    <div className="run-log">
      {!callsOnly && (
        <div className="log-title">
          <Bot />
          模型调用 {calls.length} 轮 · 活动 {rows.length - calls.length} 次
        </div>
      )}
      {calls.some((r) => r.status === "unknown") && <p>部分历史调用只有用量记录，未记录响应结果和耗时。</p>}
      {!callsOnly && rows.length > 0 && (
        <div className="log-filters" role="group" aria-label="筛选执行记录">
          {["全部", "模型", "活动"].map((f) => (
            <button key={f} aria-pressed={f === filter} onClick={() => setFilter(f)}>
              {f}
            </button>
          ))}
        </div>
      )}
      {!calls.length && (!node || !["decision", "join"].includes(node.role)) && <p>尚无模型调用记录</p>}
      <ol>
        {rows
          .sort((a, b) => b.time - a.time || b.index - a.index)
          .filter((r) => filter === "全部" || r.kind === filter)
          .map((r) => r.element)}
      </ol>
      {filter === "活动" && !rows.some((r) => r.kind === "活动") && <p>暂无活动记录</p>}
    </div>
  );
}

export function Totals({ run, node }: Props) {
  const view = run.view!;
  const calls = node ? view.rounds.filter((r) => r.segmentId === node.id) : view.rounds;
  const verified = calls.filter((r) => r.settlement === "verified");
  if (!calls.length && node) return null;
  const total = (field: "ordinary" | "cached" | "cacheWrite" | "output" | "weighted" | "microUsd") =>
    verified.reduce((n, r) => n + (r[field] ?? 0), 0);
  const tokens = node
    ? {
        ordinary: total("ordinary"),
        cached: total("cached"),
        cacheWrite: total("cacheWrite"),
        output: total("output"),
      }
    : view.usage;
  const weighted = node ? total("weighted") : view.usage.consumed - view.usage.estimated;
  const peak = Math.max(1, ...calls.map((r) => raw(r) ?? 0));
  const held = calls.reduce((n, r) => n + (r.settlement === "verified" ? 0 : r.heldTokens), 0);
  return (
    <details className="run-totals">
      <summary>
        <ChartNoAxesColumn />
        {verified.length
          ? "原始 " + number(raw(tokens)) + " · 加权 " + number(weighted) + " Token"
          : calls.length
            ? "用量待核验"
            : "无用量记录"}
        <ChevronDown />
      </summary>
      <div>
        {!!verified.length && (
          <>
            <div className="token-grid">
              {[
                ["普通输入", tokens.ordinary],
                ["缓存读取", tokens.cached],
                ["缓存写入", tokens.cacheWrite],
                ["输出", tokens.output],
              ].map(([k, v]) => (
                <span key={k}>
                  {k}
                  <b>{number(Number(v))}</b>
                </span>
              ))}
            </div>
            <p>已核验用量 · 估算费用 {usd(node ? total("microUsd") : view.usage.microUsd)}</p>
          </>
        )}
        {calls.some((r) => r.settlement !== "verified") && (
          <p>
            未核验预留 {number(held)} 加权 Token ·{" "}
            {usd(calls.reduce((n, r) => n + (r.settlement === "verified" ? 0 : r.heldMicroUsd), 0))}
          </p>
        )}
        {!!calls.length && (
          <div className="token-trend" aria-label="各轮原始 Token">
            {calls.map((r) => (
              <div key={r.id}>
                <span>第 {r.index} 轮</span>
                <i>
                  <b style={{ width: (100 * (raw(r) ?? 0)) / peak + "%" }} />
                </i>
                {number(raw(r))}
              </div>
            ))}
          </div>
        )}
      </div>
    </details>
  );
}
