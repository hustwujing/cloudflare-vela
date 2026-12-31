import { canRetry } from "../execution/attempts";
import type { ProjectCommand } from "../../../src/contracts/project";
import type { FileView } from "../api/files";
import { useEffect, useRef, useState } from "react";
import {
  ApiError,
  explain,
  pages,
  request,
  type Message,
  type Frame,
  type Turn,
  type DagList,
  type DagView,
  type Decision,
  type Thread,
  type ControlAction,
  type ControlView,
  sessionScope,
} from "../api/client";
export const done = (turn: Turn) => ["succeeded", "cancelled", "failed"].includes(turn.status);
export type Activity = { id: string; label: string; completed: boolean };
type Delivery = { mode: "queue" | "turn" } | { mode: "steer"; targetTurnId: string };
export type Draft = {
  answers: Map<string, string>;
  projectAttempts: Map<string, { command: ProjectCommand; key: string }>;
  text?: string;
  files?: FileView[];
  original?: string;
  references?: Map<number, string>;
  queue?: boolean;
  feedback?: Record<string, string>;
  decisions?: Map<string, string>;
  retry?: { payload: string; key: string } & Delivery;
};
export function useConversation(
  id: string,
  draft: Draft,
  ensureThread: () => Promise<string>,
  updateThread: (thread: Thread) => void,
  task: boolean,
  unavailable: (id: string) => void,
  knownVersion?: number,
) {
  const base = "threads/" + id;
  const [messages, setMessages] = useState<Message[] | undefined>(id ? undefined : []),
    [live, setLive] = useState<Record<string, string>>({}),
    [online, setOnline] = useState(false),
    [error, setError] = useState(""),
    [pending, setPending] = useState("");
  const [activity, setActivity] = useState<Record<string, Activity[]>>({});
  const [control, setControl] = useState<ControlView>({ phase: "running", epoch: 0, inbox: [], cards: [] });
  const [primary, setPrimary] = useState<string | null>(null);
  const [syncError, setSyncError] = useState("");
  const [plans, setPlans] = useState<DagView[]>([]);
  const [deciding, setDeciding] = useState(false);
  const decidingRef = useRef<"posting" | "stale" | null>(null);
  const lifetime = useRef<AbortSignal | null>(null);
  const decisions = useRef((draft.decisions ??= new Map<string, string>()));
  const [snapshot, setSnapshot] = useState<Thread>();
  const schedule = useRef(() => {});
  const revision = useRef(0);
  // A first send can outlive promotion of the landing route. Navigation remounts this hook.
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = sessionScope(controller.signal);
    return () => controller.abort();
  }, []);
  useEffect(() => {
    const controller = new AbortController(),
      signal = sessionScope(controller.signal);
    if (!id) return;
    let cursor = 0,
      delay = 500,
      socket: WebSocket | undefined,
      reconnect: number,
      poll: number,
      busy = false,
      again = false;
    const buffer = new Map<number, Frame>();
    function merge(frames: Frame[]) {
      for (const frame of frames) if (frame.cursor > cursor) buffer.set(frame.cursor, frame);
      const additions = new Map<string, string>();
      const updates: Frame[] = [];
      while (buffer.has(cursor + 1)) {
        const { event, turnId } = buffer.get(++cursor)!;
        buffer.delete(cursor);
        if (event.type === "public_text_delta")
          additions.set(turnId, (additions.get(turnId) ?? "") + event.delta);
        else if (event.type === "activity_started" || event.type === "activity_completed")
          updates.push({ turnId, event, cursor });
      }
      if (updates.length)
        setActivity((old) => {
          const next = { ...old };
          for (const { turnId, event } of updates) {
            const rows = next[turnId] ?? [];
            if (event.type === "activity_started") {
              const item = { id: event.activityId, label: event.label, completed: false };
              // Transfer updates carry their own percentage in the public activity label.
              next[turnId] = [...rows.slice(-99), item];
            } else if (event.type === "activity_completed") {
              next[turnId] = rows.map((row) =>
                row.id === event.activityId ? { ...row, completed: true } : row,
              );
            }
          }
          return next;
        });
      if (additions.size)
        setLive((old) => {
          const next = { ...old };
          for (const [turnId, text] of additions) next[turnId] = (next[turnId] ?? "") + text;
          return next;
        });
    }
    function stop() {
      controller.abort();
      clearTimeout(reconnect);
      clearTimeout(poll);
      socket?.close();
    }
    async function refresh() {
      if (signal.aborted || document.visibilityState === "hidden") return;
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      clearTimeout(poll);
      const version = revision.current;
      let wait = 1500;
      try {
        // Read the version *before* history so a later completion cannot be acknowledged by an older view.
        const thread = await request<Thread>(task ? "tasks/" + id : base, undefined, undefined, signal);
        if (signal.aborted) return;
        if ((task && thread.kind !== "task") || (!task && thread.kind === "task")) throw new ApiError(404);
        const [rows, history, state] = await Promise.all([
          pages<Message>(base + "/messages", "messages", signal),
          request<DagList>(base + "/dags", undefined, undefined, signal),
          request<ControlView>(base + "/control", undefined, undefined, signal),
        ]);
        if (signal.aborted) return;
        // A terminal message can land between the summary and history reads. Do not
        // expose the completed result with a steer target that has already retired.
        if (thread.activeTurnId && !rows.some((m) => m.turnId === thread.activeTurnId && !done(m))) {
          const head = await request<Thread>(base, undefined, undefined, signal);
          if (head.activeTurnId !== thread.activeTurnId) {
            again = true;
            return;
          }
        }
        if (version === revision.current && decidingRef.current !== "posting") {
          setSnapshot(thread);
          setMessages(rows);
          setPrimary(thread.activeTurnId);
          if (thread.threadId === id) updateThread(thread);
          setControl(state);
          setPlans(history.dags);
          if (decidingRef.current === "stale") {
            decidingRef.current = null;
            setDeciding(false);
          }
        }
        if (!socket) connect();
        merge(await pages<Frame>(base + "/events", "events", signal, cursor));
        setSyncError("");
        if (
          !thread.activeTurnId &&
          rows.every(done) &&
          !history.dags.some(isOpen) &&
          !state.cards.length &&
          ["running", "paused", "stopped"].includes(state.phase)
        )
          wait = 12000;
      } catch (e) {
        if (!signal.aborted && e instanceof ApiError && e.status === 404) {
          unavailable(id);
          stop();
        } else if (!signal.aborted) {
          setSyncError(explain(e));
        }
      } finally {
        busy = false;
        if (!signal.aborted)
          poll = window.setTimeout(refresh, again ? 0 : version !== revision.current ? 500 : wait);
        again = false;
      }
    }
    function connect() {
      const url = new URL("/api/" + base + "/events", location.href);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(url);
      socket.addEventListener("open", () => {
        delay = 500;
        setOnline(true);
        void refresh();
      });
      socket.addEventListener("message", (e) => {
        const frame: Frame = JSON.parse(e.data);
        merge([frame]);
        if (buffer.size || frame.event.type === "execution_terminal") void refresh();
      });
      socket.addEventListener("close", () => {
        if (signal.aborted) return;
        setOnline(false);
        reconnect = window.setTimeout(connect, delay);
        delay = Math.min(delay * 2, 10000);
      });
    }
    schedule.current = () => {
      if (signal.aborted) return;
      clearTimeout(poll);
      poll = window.setTimeout(refresh, 250);
    };
    document.addEventListener("visibilitychange", refresh);
    void refresh();
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      stop();
    };
  }, [base, task, unavailable]);
  // Acknowledge only after React committed that history in a visible document.
  useEffect(() => {
    if (snapshot && knownVersion && snapshot.version < knownVersion) {
      schedule.current();
      return;
    }
    if (
      !snapshot?.unread ||
      !snapshot.turnId ||
      !messages?.some((m) => m.turnId === snapshot.turnId) ||
      document.visibilityState !== "visible"
    )
      return;
    const signal = lifetime.current!;
    void request<Thread>(
      base + "/lifecycle",
      { action: "read", version: snapshot.version },
      undefined,
      signal,
    )
      .then(updateThread)
      .catch((e) => {
        if (!signal.aborted && e instanceof ApiError && e.status === 409) schedule.current();
      });
  }, [snapshot, base, knownVersion, updateThread]);
  // Serialize visible decisions. A stale command stays disabled until a complete snapshot arrives.
  async function mutate(operation: (signal: AbortSignal) => Promise<void>, conflict?: string) {
    const signal = lifetime.current;
    if (!signal || signal.aborted || decidingRef.current) return false;
    decidingRef.current = "posting";
    setDeciding(true);
    setError("");
    try {
      await operation(signal);
      return true;
    } catch (e) {
      if (!signal.aborted) {
        if (e instanceof ApiError && e.status === 409) {
          decidingRef.current = "stale";
          setError(conflict ?? "状态已变化，请查看最新进度后再操作。");
        } else setError(explain(e));
      }
      return false;
    } finally {
      revision.current++;
      if (decidingRef.current !== "stale") {
        decidingRef.current = null;
        setDeciding(false);
      }
      schedule.current();
    }
  }
  function decision(path: string, body: unknown, plan = false, verify?: (plans: DagView[]) => boolean) {
    return mutate(
      async (signal) => {
        if (verify) {
          const fresh = await request<DagList>(base + "/dags", undefined, undefined, signal);
          if (!verify(fresh.dags)) throw new ApiError(409);
        }
        const payload = path + (plan ? "" : control.epoch) + JSON.stringify(body);
        const keys = decisions.current;
        const key = keys.get(payload) ?? crypto.randomUUID();
        keys.set(payload, key);
        if (plan) {
          try {
            setPlans((await request<DagList>(base + path, body, key, signal)).dags);
          } catch (e) {
            // A refused reservation stays refused on replay. Keep ambiguous deliveries pinned.
            if (e instanceof ApiError && e.status === 409) keys.delete(payload);
            throw e;
          }
        } else setControl(await request<ControlView>(base + path, body, key, signal));
        keys.delete(payload);
      },
      plan ? "计划状态已变化，请查看最新版本后再操作。" : undefined,
    );
  }
  function decide(plan: DagView, action: Decision, text?: string, nodeId?: string) {
    const { turnId, version, digest, run = 1 } = plan;
    const path = "/dags/" + action;
    const target = { turnId, version, digest };
    if (action !== "retry" && action !== "cancel") return decision(path, { ...target, text }, true);
    const task = plan.nodes.find((n) => n.id === nodeId);
    const attempt = task?.attempt ?? 1;
    return decision(path, nodeId ? { ...target, nodeId, attempt } : { ...target, run }, true, (plans) => {
      const latest = plans.findLast((p) => p.turnId === turnId);
      if (!latest || latest.version !== version || latest.digest !== digest || (latest.run ?? 1) !== run)
        return false;
      if (!nodeId) return action === "cancel" && isOpen(latest) && latest.status !== "cancelling";
      const next = latest.nodes.find((n) => n.id === nodeId);
      if (!task || !next || (next.attempt ?? 1) !== attempt) return false;
      return action === "retry"
        ? canRetry(plan, task) && canRetry(latest, next)
        : latest.status === "running" && !next.cancelling && ["pending", "running"].includes(next.status);
    });
  }
  function command(body: ControlAction) {
    return decision("/control", body);
  }
  function send(text: string, attachmentIds: string[], queue: boolean) {
    const body = attachmentIds.length ? { text, attachmentIds } : { text };
    // Pin transport as well as key if the server may have accepted a previous attempt.
    const payload = JSON.stringify({ body, queue });
    const delivery: Delivery =
      queue || control.phase !== "running"
        ? { mode: "queue" }
        : primary
          ? { mode: "steer", targetTurnId: primary }
          : { mode: "turn" };
    return mutate(async (signal) => {
      const attempt =
        draft.retry?.payload === payload ? draft.retry : { key: crypto.randomUUID(), payload, ...delivery };
      draft.retry = attempt;
      setPending(text);
      try {
        if (attempt.mode === "turn") {
          const target = id || (await ensureThread());
          signal.throwIfAborted();
          const turn = await request<Turn>("threads/" + target + "/turns", body, attempt.key, signal);
          if (turn.status === "active" || turn.status === "running") setPrimary(turn.turnId);
          setMessages((old) =>
            old?.some((m) => m.turnId === turn.turnId)
              ? old
              : [...(old ?? []), { ...turn, role: "user", text, artifacts: [] }],
          );
        } else {
          const state = await request<ControlView>(
            base + "/control",
            attempt.mode === "steer"
              ? { action: "steer", targetTurnId: attempt.targetTurnId, ...body }
              : { action: "queue", ...body },
            attempt.key,
            signal,
          );
          setControl(state);
        }
        delete draft.retry;
      } catch (error) {
        if (attachmentIds.length && error instanceof ApiError && error.status === 404)
          throw new ApiError(404, "attachment_missing");
        // Only a definitive conflict permits a new target on a fresh user submission.
        if (attempt.mode === "steer" && error instanceof ApiError && error.status === 409) delete draft.retry;
        throw error;
      } finally {
        setPending("");
      }
    });
  }
  function cancel({ turnId, generation }: Turn) {
    return mutate(async (signal) => {
      const turn = await request<Turn>("turns/" + turnId + "/cancel", { generation }, undefined, signal);
      // A follow-up can arrive before the next history snapshot. Never
      // steer it to a turn we already know has retired.
      if (done(turn)) setPrimary((active) => (active === turnId ? null : active));
      setMessages((old) =>
        old?.map((m) => (m.turnId === turnId && !done(m) ? { ...m, status: turn.status } : m)),
      );
    });
  }
  return {
    plans,
    snapshot,
    sync: schedule.current,
    primary,
    control,
    command,
    activity,
    decide,
    deciding,
    messages,
    online: online && !syncError,
    live,
    error: error || syncError,
    pending,
    send,
    cancel,
  };
}

export function isOpen(plan: DagView) {
  return ["awaiting_confirmation", "running", "revising", "resuming", "cancelling"].includes(plan.status);
}
