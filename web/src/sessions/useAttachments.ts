import { useState, useEffect, useRef } from "react";
import { request, sessionScope } from "../api/client";
import { collection, discard, fileError, transfer, type FileView } from "../api/files";

type Entry = {
  key: string;
  source?: File;
  file?: FileView;
  controller: AbortController;
  bytes: number;
  error?: string;
};

export function useAttachments(
  thread: string,
  ready: FileView[] = [],
  ensureThread?: (signal: AbortSignal) => Promise<string>,
) {
  const [items, setItems] = useState<Entry[]>(() =>
    ready.map((file) => ({
      key: crypto.randomUUID(),
      file,
      bytes: file.size,
      controller: new AbortController(),
    })),
  );
  const [error, setError] = useState("");
  const lifetime = useRef<AbortSignal>(sessionScope());
  const queue = useRef(Promise.resolve());
  // Queued entries from the landing picker retain the same original render.
  // Cache the first destination until navigation unmounts this composer.
  const destination = useRef(thread);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = sessionScope(controller.signal);
    return () => controller.abort();
  }, []);

  function cleanup(id: string, target = thread) {
    const signal = lifetime.current;
    void discard(target, id, signal).catch(() => {
      if (!signal.aborted) setError("未能取消上传，请在对话文件中清理。");
    });
  }

  function enqueue(entry: Entry) {
    const scope = lifetime.current;
    const signal = AbortSignal.any([entry.controller.signal, scope]);
    function update(patch: Partial<Entry>) {
      if (!signal.aborted)
        setItems((old) => old.map((item) => (item.key === entry.key ? { ...item, ...patch } : item)));
    }
    async function upload() {
      const source = entry.source!;
      try {
        const target = thread || destination.current || (await ensureThread!(signal));
        signal.throwIfAborted();
        destination.current = target;
        // Keep a start request alive on manual cancel to get its ID for DELETE.
        const file =
          entry.file ??
          (await request<FileView>(
            collection(target),
            {
              name: source.name,
              size: source.size,
            },
            undefined,
            AbortSignal.any([scope, AbortSignal.timeout(30_000)]),
          ));
        if (scope.aborted) return;
        if (signal.aborted) return cleanup(file.id, target);
        update({ file });
        const ready = await transfer(target, source, file, signal, (file, bytes) => update({ file, bytes }));
        update({ file: ready, source: undefined });
      } catch (e) {
        update({ error: fileError(e) });
      }
    }
    queue.current = queue.current.then(async () => {
      if (signal.aborted) return;
      // Release the queue immediately while upload handles any late reservation.
      const cancelled = Promise.withResolvers<void>();
      const release = () => cancelled.resolve();
      signal.addEventListener("abort", release, { once: true });
      try {
        await Promise.race([upload(), cancelled.promise]);
      } finally {
        signal.removeEventListener("abort", release);
      }
    });
  }

  function add(files: File[]) {
    if (!files.length) return;
    if (files.length + items.length > 10) return setError("每条消息最多添加 10 个文件");
    if (files.some((f) => f.size > 536870912)) return setError("单个文件不能超过 512 MiB");
    setError("");
    const entries = files.map((source) => ({
      key: crypto.randomUUID(),
      source,
      controller: new AbortController(),
      bytes: 0,
    }));
    setItems((old) => old.concat(entries));
    entries.forEach(enqueue);
  }
  function reuse(file: FileView) {
    if (items.length >= 10 || items.some((item) => item.file?.id === file.id)) return;
    setError("");
    setItems((old) => [
      ...old,
      { key: crypto.randomUUID(), file, bytes: file.size, controller: new AbortController() },
    ]);
  }
  function remove(entry: Entry) {
    entry.controller.abort();
    if (entry.file?.status === "pending") cleanup(entry.file.id);
    setItems((old) => old.filter((item) => item.key !== entry.key));
    setError("");
  }
  function retry(entry: Entry) {
    const next = { ...entry, error: undefined };
    setItems((old) => old.map((item) => (item === entry ? next : item)));
    enqueue(next);
  }
  const ids = items.flatMap((item) => (item.file?.status === "ready" ? [item.file.id] : []));
  return {
    thread,
    items,
    ids,
    error,
    add,
    reuse,
    remove,
    retry,
    clear() {
      setItems([]);
      setError("");
    },
  };
}
export type Attachments = ReturnType<typeof useAttachments>;
