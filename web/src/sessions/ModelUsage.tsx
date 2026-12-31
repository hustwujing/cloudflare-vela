import { useEffect, useState } from "react";
import { request, sessionScope } from "../api/client";
import type { TaskUsage } from "../../../src/contracts/usage";

const format = (value: number) => value.toLocaleString("zh-CN");
const dollars = (micro: number) => "$" + (micro / 1_000_000).toFixed(6);

function Counts({ data }: { data: TaskUsage | TaskUsage["nodes"][number] }) {
  return (
    <>
      <p>
        {format(data.requests)} 次请求 · 已用 {format(data.consumed)}（含暂估 {format(data.estimated)}） ·
        待结算 {format(data.pending)}
      </p>
      <p>
        普通输入 {format(data.ordinary)} · 缓存读取 {format(data.cached)} · 缓存写入 {format(data.cacheWrite)}
        · 输出 {format(data.output)}
      </p>
    </>
  );
}

export function ModelUsage({
  thread,
  turn,
  active,
  node,
}: {
  thread: string;
  turn: string;
  active: boolean;
  node?: { id: string; version: number };
}) {
  const [open, setOpen] = useState(false);
  const [retry, setRetry] = useState(0);
  const [data, setData] = useState<TaskUsage>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const signal = sessionScope(controller.signal);
    let timer: number | undefined;
    async function load() {
      if (signal.aborted) return;
      try {
        const path = `threads/${encodeURIComponent(thread)}/turns/${encodeURIComponent(turn)}/usage`;
        const result = await request<TaskUsage>(path, undefined, undefined, signal);
        if (signal.aborted) return;
        if (result.turnId !== turn) throw Error();
        setData(result);
        setFailed(false);
        if (active || result.pending) timer = window.setTimeout(load, 5000);
      } catch {
        if (!signal.aborted) setFailed(true);
      }
    }
    void load();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [thread, turn, active, open, retry]);

  const usage = data?.nodes.find((n) => n.version === node?.version && n.nodeId === node?.id);
  return (
    <details className="model-usage" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{node ? "子任务用量" : "模型用量"}</summary>
      {open &&
        (failed ? (
          <p>
            暂时无法读取用量<button onClick={() => setRetry(retry + 1)}>重试</button>
          </p>
        ) : data && node ? (
          <section>
            <p>本节点历次尝试累计，共享主任务额度。</p>
            {usage ? <Counts data={usage} /> : <p>尚无用量记录</p>}
          </section>
        ) : data ? (
          <section>
            <strong>
              剩余 {format(data.remaining)} / {format(data.limit)} 加权 Token
            </strong>
            <Counts data={data} />
            {!active && !data.pending && data.estimated > 0 && (
              <button type="button" onClick={() => setRetry(retry + 1)}>
                刷新用量
              </button>
            )}
            <p>
              按模型单价估算 · 已核验用量 {dollars(data.microUsd)} · 预留 {dollars(data.heldMicroUsd)}
            </p>
            {data.nodes.map((node) => (
              <div key={node.version + ":" + node.nodeId}>
                <strong>
                  V{node.version} · {node.nodeId}
                </strong>
                <Counts data={node} />
              </div>
            ))}
            <p>
              主任务与各节点共享额度。缓存读取按 10%、写入按 125% 计入，每次分别向上取整。
              暂估与待结算均占用额度，输入和输出明细仅含已核验用量。
            </p>
          </section>
        ) : (
          <p>正在读取用量…</p>
        ))}
    </details>
  );
}
