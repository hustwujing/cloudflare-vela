import type { RetryControls } from "../sessions/Retry";
import type { Layout } from "../sessions/useLayout";
import { useEffect, useRef, useState } from "react";
import { request, sessionScope, type ControlView, type DagView, type Message } from "../api/client";
import { done, isOpen } from "../sessions/useConversation";
import { active, type ExecutionView, type Round } from "./model";

export async function readExecution(thread: string, turn: string, signal: AbortSignal) {
  const path = "threads/" + encodeURIComponent(thread) + "/turns/" + encodeURIComponent(turn) + "/execution";
  const rounds = new Map<string, Round>();
  let suffix = "";
  const cursors = new Set<string>();
  for (;;) {
    const page = await request<ExecutionView>(path + suffix, undefined, undefined, signal);
    if (page.threadId !== thread || page.turnId !== turn || page.usage.turnId !== turn) throw Error();
    for (const r of page.rounds) rounds.set(r.id, r);
    const cursor = page.nextCursor;
    if (cursor === null)
      return { ...page, rounds: Array.from(rounds.values()).sort((a, b) => a.index - b.index) };
    if (!/^\d+$/.test(cursor) || cursors.has(cursor)) throw Error();
    cursors.add(cursor);
    suffix = "?cursor=" + cursor;
  }
}
type Snapshot = { view: ExecutionView; received: number };
function useSnapshot(thread: string, turn: string | undefined, watch: boolean, revision: string) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const latest = useRef(0);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    latest.current = 0;
    setSnapshot(undefined);
    setFailed(false);
  }, [thread, turn]);
  useEffect(() => {
    if (!turn) return;
    const resume = () => {
      if (document.visibilityState === "visible") setRefresh((n) => n + 1);
    };
    document.addEventListener("visibilitychange", resume);
    const controller = new AbortController(),
      scope = sessionScope(controller.signal);
    let timer: number,
      errors = 0,
      stragglers = 0;
    const update = async () => {
      if (scope.aborted || document.visibilityState === "hidden") return;
      let delay = 0;
      try {
        const view = await readExecution(thread, turn, AbortSignal.any([scope, AbortSignal.timeout(15000)]));
        if (scope.aborted) return;
        if (view.asOf < latest.current) throw Error();
        latest.current = view.asOf;
        setSnapshot({ view, received: performance.now() });
        setFailed(false);
        errors = 0;
        // Thread and permit data are sampled independently. Drain an in-flight last
        // response even after /messages switches to terminal, never poll stale holds forever.
        const busy = view.nodes.some(active) || view.rounds.some((r) => r.status === "running");
        if (watch) delay = view.phase === "paused" ? 5000 : 1500;
        else if (busy || view.usage.pending) {
          if (++stragglers <= 4) delay = 1500;
          else if (busy) setFailed(true);
        }
      } catch {
        if (scope.aborted) return;
        setFailed(true);
        errors++;
        if (watch || errors <= 2) delay = Math.min(15000, 1500 * 2 ** Math.min(errors, 4));
      }
      if (delay) timer = window.setTimeout(update, delay);
    };
    void update();
    return () => {
      document.removeEventListener("visibilitychange", resume);
      controller.abort();
      clearTimeout(timer);
    };
  }, [thread, turn, watch, revision, refresh]);
  const data = snapshot?.view.turnId === turn && snapshot?.view.threadId === thread ? snapshot : undefined;
  const view = data?.view;
  const ticking =
    !failed && !!view && (view.nodes.some(active) || view.rounds.some((r) => r.status === "running"));
  useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(() => setTick(performance.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  const now = data ? data.view.asOf + Math.max(0, tick - data.received) : 0;
  return { view, failed, now, reload: () => setRefresh((n) => n + 1) };
}
export function useRun(
  thread: string,
  messages: Message[] | undefined,
  plans: DagView[],
  primary: string | null,
  inbox: ControlView["inbox"],
  layout: Layout,
  representative?: string | null,
  retry?: RetryControls,
) {
  const turns = messages?.filter((m) => m.role === "user") ?? [];
  const [selection, setSelection] = useState<string>();
  const [graph, setGraph] = useState<{ turn: string; node?: string }>();
  const [drawer, setDrawer] = useState(false);
  const [project, setProject] = useState(false);
  useEffect(() => {
    if (!layout.mobile) setDrawer(false);
  }, [layout.mobile]);
  function show(project: boolean) {
    setProject(project);
    if (layout.mobile) setDrawer(true);
    else layout.showPanel(true);
  }
  const running = (m: Message) =>
    !done(m) || m.turnId === primary || plans.some((p) => p.turnId === m.turnId && isOpen(p));
  const automatic =
    turns.find((m) => m.turnId === representative) ??
    turns.find((m) => m.turnId === primary) ??
    turns.findLast((m) => m.status === "running" || m.status === "active") ??
    turns.findLast(running) ??
    turns.at(-1);
  const selected = turns.find((m) => m.turnId === (graph?.turn ?? selection)) ?? automatic;
  const turn = selected?.turnId;
  const history = plans.filter((p) => p.turnId === turn);
  // Steer acknowledgements change delivery while the fallback turn remains cancelled.
  const delivery = inbox.find((entry) => entry.id === turn)?.status;
  const revision = [
    selected?.status,
    delivery,
    ...history.map((p) => [p.version, p.status, p.run].join("-")),
  ].join("/");
  const data = useSnapshot(thread, turn, !!selected && running(selected), revision);
  function select(id?: string) {
    if (graph && id) setGraph({ turn: id });
    else setSelection(id === automatic?.turnId ? undefined : id);
  }
  function inspect(id: string) {
    select(id);
    show(false);
  }
  function openGraph(id = turn, node?: string) {
    if (id) setGraph({ turn: id, node });
  }
  return {
    ...data,
    retry,
    turns,
    selected,
    turn,
    history,
    inspect,
    automatic,
    focus: graph?.turn === turn ? graph?.node : undefined,
    openGraph,
    graph,
    closeGraph: () => setGraph(undefined),
    drawer,
    setDrawer,
    layout,
    project,
    show,
    select,
  };
}
export type Run = ReturnType<typeof useRun>;
