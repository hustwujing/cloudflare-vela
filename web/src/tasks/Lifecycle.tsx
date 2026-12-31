import { useEffect, useRef, useState } from "react";
import { Archive, ArchiveRestore, Trash2 } from "lucide-react";
import { ApiError, explain, request, type Thread } from "../api/client";
import { FileDialog } from "../components/FileCard";

export function Lifecycle({
  row,
  blocked,
  update,
  refresh,
  deleted,
  unavailable,
}: {
  row: Thread;
  blocked: boolean;
  update: (row: Thread) => void;
  refresh: () => void;
  deleted: () => void;
  unavailable: () => void;
}) {
  const lifetime = useRef(new AbortController());
  useEffect(() => () => lifetime.current.abort(), []);
  const [confirm, setConfirm] = useState<Thread>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const task = row.kind === "task";
  const type = task ? "任务" : "对话";
  const terminal = row.idle && !!row.turnId && ["succeeded", "failed", "stopped"].includes(row.status);
  async function perform(action: "restore" | "archive" | "delete", version: number) {
    const path = "threads/" + row.threadId;
    setBusy(true);
    setError("");
    setConfirm(undefined);
    try {
      const result = await request<Thread | { deleted: true }>(
        path + "/lifecycle",
        { action, version, ...(action === "delete" && { confirm: true }) },
        undefined,
        lifetime.current.signal,
      );
      if ("deleted" in result) deleted();
      else update(result);
    } catch (e) {
      if (lifetime.current.signal.aborted) return;
      if (e instanceof ApiError && e.status === 409) setError("状态已变化，请核对最新进度后重试。");
      else if (e instanceof ApiError && e.status === 404) unavailable();
      else if (action === "delete") {
        // Lost acknowledgement. Recheck visibility without claiming permanent deletion.
        try {
          update(await request<Thread>(path, undefined, undefined, lifetime.current.signal));
          setError("删除结果未确认，请核对后重试。");
        } catch (check) {
          if (check instanceof ApiError && check.status === 404) unavailable();
          else setError("删除结果未确认，请刷新查看。");
        }
      } else setError(explain(e));
    } finally {
      setBusy(false);
      refresh();
    }
  }
  return (
    <div className="lifecycle">
      {row.archived && <small>已归档 · 只读</small>}
      {error && <span role="alert">{error}</span>}
      {!task && row.idle && !blocked && (
        <button
          disabled={busy}
          onClick={() => void perform(row.archived ? "restore" : "archive", row.version)}
        >
          {row.archived ? (
            <>
              <ArchiveRestore />
              恢复对话
            </>
          ) : (
            <>
              <Archive />
              归档对话
            </>
          )}
        </button>
      )}
      {terminal && !blocked && (
        <button className="danger" disabled={busy} onClick={() => setConfirm(row)}>
          <Trash2 />
          删除{type}
        </button>
      )}
      {confirm && (
        <FileDialog title={"删除" + type + "？"} closeLabel="取消删除" close={() => setConfirm(undefined)}>
          <p>将永久删除「{confirm.title || "未命名"}」及关联的历史记录、附件和交付文件。此操作无法撤销。</p>
          <button className="danger" onClick={() => void perform("delete", confirm.version)}>
            确认删除
          </button>
        </FileDialog>
      )}
    </div>
  );
}
