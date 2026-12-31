import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, explain, request, sessionScope, type Thread } from "../api/client";

type Page = { threads?: Thread[]; tasks?: Thread[]; nextCursor?: string | null };
type List = "tasks" | "threads" | "archived";
const lists: List[] = ["tasks", "threads", "archived"];
function bucket(row: Thread): List {
  return row.kind === "task" ? "tasks" : row.archived ? "archived" : "threads";
}
function combine(previous: Thread | undefined, next: Thread) {
  if (!previous || !previous.version || previous.version < next.version) return next;
  if (previous.version > next.version) return previous;
  // A local summary omits DAG state. Preserve a reconciled batch until the next sample.
  const unread = previous.unread && next.unread;
  if (previous.admission && !next.admission) return { ...previous, unread };
  return { ...next, unread };
}
function statusBatch(rows: Thread[], signal: AbortSignal) {
  return request<Page>("threads/status", { threadIds: rows.map((t) => t.threadId) }, undefined, signal);
}

// A 404 covers the entire batch. Narrow it in at most five probes, then
// verify any inferred miss before dropping a row from the loaded pages.
async function missingRow(batch: Thread[], signal: AbortSignal, selected: string) {
  const multiple = batch.length > 1;
  while (batch.length > 1) {
    const middle = Math.ceil(batch.length / 2);
    try {
      await statusBatch(batch.slice(0, middle), signal);
      batch = batch.slice(middle);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) throw e;
      batch = batch.slice(0, middle);
    }
  }
  const [row] = batch;
  try {
    if (row.threadId === selected) await request<Thread>("threads/" + selected, undefined, undefined, signal);
    else if (multiple) await statusBatch(batch, signal);
    else return row;
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return row;
  }
}

export function useDirectory(id: string, taskMode: boolean) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("");
  const [archive, setArchive] = useState(false);
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((n) => n + 1), []);
  const [unavailable, setUnavailable] = useState("");
  const [rows, setRows] = useState(new Map<string, Thread>());
  const [cursors, setCursors] = useState<Partial<Record<List, string | null>>>({});
  const expanded = useRef(new Set<List>());
  const previousFilter = useRef(filter);
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [loading, setLoading] = useState(false);
  const selected = useRef(id);
  selected.current = id;
  const current = useRef(rows);
  current.current = rows;
  const scope = useRef<AbortSignal | undefined>(undefined);
  const removed = useRef(new Set<string>());
  const update = useCallback((row: Thread) => {
    if (!row.threadId || removed.current.has(row.threadId)) return;
    setRows((old) => new Map(old).set(row.threadId, combine(old.get(row.threadId), row)));
  }, []);
  const remove = useCallback((key: string, confirmed = false) => {
    // Projection lag and foreign IDs also produce 404. Only a delete receipt
    // permanently fences an ID from this session's list.
    if (confirmed) removed.current.add(key);
    else if (selected.current === key) setUnavailable(key);
    setRows((old) => {
      const map = new Map(old);
      map.delete(key);
      return map;
    });
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => setFilter(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);
  async function load(list: List, signal: AbortSignal, cursor?: string) {
    const params = new URLSearchParams();
    if (list === "archived") params.set("archived", "1");
    if (filter) params.set("q", filter);
    if (cursor) params.set("cursor", cursor);
    const path = (list === "tasks" ? "tasks" : "threads") + (params.size ? "?" + params : "");
    const page = await request<Page>(path, undefined, undefined, signal);
    const incoming = page.tasks ?? page.threads ?? [];
    // Refresh just the head. The cursor still seals the last scanned boundary
    // of the tail, even if individual rows moved since that page was loaded.
    const retainTail = !cursor && expanded.current.has(list) && !!page.nextCursor;
    if (cursor) expanded.current.add(list);
    else if (!retainTail) expanded.current.delete(list);
    setRows((old) => {
      const map = new Map(old);
      if (!cursor && !retainTail)
        for (const [key, row] of map)
          if (bucket(row) === list && key !== id && row.idle !== false) map.delete(key);
      for (const row of incoming)
        if (!removed.current.has(row.threadId)) map.set(row.threadId, combine(old.get(row.threadId), row));
      return map;
    });
    if (!retainTail) setCursors((old) => ({ ...old, [list]: page.nextCursor }));
  }
  useEffect(() => {
    if (query.trim() !== filter) return;
    const ctrl = new AbortController();
    const signal = (scope.current = sessionScope(ctrl.signal));
    setLoading(true);
    setError("");
    if (previousFilter.current !== filter) {
      previousFilter.current = filter;
      expanded.current.clear();
      setCursors({});
    }
    Promise.all(lists.filter((list) => list !== "archived" || archive).map((list) => load(list, signal)))
      .catch((e) => {
        if (!signal.aborted) setError(explain(e));
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [id, taskMode, filter, query, archive, revision]);
  async function more(list: List) {
    const cursor = cursors[list],
      signal = scope.current;
    if (!cursor || !signal || loading) return;
    setLoading(true);
    try {
      await load(list, signal, cursor);
    } catch (e) {
      if (signal.aborted) return;
      if (e instanceof ApiError && e.status === 400) {
        expanded.current.delete(list);
        setCursors((old) => ({ ...old, [list]: null }));
        reload();
      } else setError(explain(e));
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }
  // A single visibility-aware sampler covers the directory, including off-screen active work.
  useEffect(() => {
    const ctrl = new AbortController();
    const signal = sessionScope(ctrl.signal);
    let timer: number,
      busy = false,
      failures = 0,
      activeIndex = 0,
      idleIndex = 0;
    async function sample() {
      clearTimeout(timer);
      if (signal.aborted || busy || document.visibilityState === "hidden") return;
      busy = true;
      const rows = Array.from(current.current.values());
      const tracked = rows.filter((t) => t.version && (archive || !t.archived));
      const pending = tracked.filter((t) => !t.idle);
      const idle = tracked.filter((t) => t.idle);
      // One bounded batch per tick. Prioritize active work and rotate both
      // sets so even a long queue cannot starve idle or off-screen rows.
      const batch: Thread[] = [];
      const count = Math.min(pending.length, idle.length ? 19 : 20);
      for (let i = 0; i < count; i++) batch.push(pending[activeIndex++ % pending.length]);
      for (let i = 0; i < idle.length && batch.length < 20; i++) batch.push(idle[idleIndex++ % idle.length]);
      let active = pending.length > count;
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
      try {
        if (batch.length) {
          const page = await statusBatch(batch, timeout);
          if (!page.threads) throw Error();
          let refresh = false;
          for (const row of page.threads) {
            const old = current.current.get(row.threadId);
            if (!old) continue;
            refresh ||= (old.idle === false && row.idle) || old.archived !== row.archived;
            update(row);
            active ||= !row.idle;
          }
          if (refresh) reload();
        }
        failures = 0;
        setStale(false);
      } catch (e) {
        if (signal.aborted) return;
        if (e instanceof ApiError && e.status === 404) {
          const missing = await missingRow(batch, timeout, selected.current).catch(() => undefined);
          if (signal.aborted) return;
          if (missing && current.current.get(missing.threadId) === missing) remove(missing.threadId);
          reload();
        }
        setStale(true);
        failures++;
      } finally {
        busy = false;
        if (!signal.aborted)
          timer = window.setTimeout(
            sample,
            failures ? Math.min(30000, 2000 * 2 ** failures) : active ? 2500 : 10000,
          );
      }
    }
    timer = window.setTimeout(sample, 1200);
    document.addEventListener("visibilitychange", sample);
    return () => {
      ctrl.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", sample);
    };
  }, [archive, update, reload, remove]);
  const results = Array.from(rows.values())
    .filter(
      (t) =>
        t.status !== "draft" && (t.title || "未命名对话").toLowerCase().includes(query.toLowerCase().trim()),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt || a.threadId.localeCompare(b.threadId));
  const section = (list: List) => ({
    rows: results.filter((t) => bucket(t) === list),
    more: query.trim() === filter && cursors[list] ? () => more(list) : undefined,
  });
  return {
    missing: !!id && unavailable === id,
    retry: () => setUnavailable(""),
    selected: rows.get(id),
    update,
    remove,
    query,
    setQuery,
    archive,
    setArchive,
    section,
    error,
    stale,
    reload,
    loading,
  };
}
export type Directory = ReturnType<typeof useDirectory>;
