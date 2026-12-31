import { useEffect, useRef, useState } from "react";
import { AtSign, History, RefreshCw } from "lucide-react";
import { ApiError, request, sessionScope } from "../api/client";
import { fileError, type FileView } from "../api/files";
import { FileDialog, formatSize } from "../components/FileCard";
import type { Version } from "./Project";
import type { Attachments } from "./useAttachments";

type Props = { files: Attachments; disabled: boolean; attempts: Map<number, string> };

export function ProjectPicker(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="file-tool"
        title="引用项目文件"
        aria-label="引用项目文件"
        disabled={props.disabled || props.files.items.length >= 10}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <AtSign />
        <span>引用</span>
      </button>
      {open && <Picker key={props.files.thread} {...props} close={() => setOpen(false)} />}
    </>
  );
}

function Picker({ files, disabled, attempts, close }: Props & { close: () => void }) {
  const [history, setHistory] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [list, setList] = useState<Version[]>();
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<number>();
  const lifetime = useRef(new AbortController());
  const base = "threads/" + files.thread + "/project";
  useEffect(() => {
    const controller = (lifetime.current = new AbortController());
    const signal = sessionScope(controller.signal);
    setList(undefined);
    setError("");
    const load = history
      ? request<{ versions: Version[] }>(base + "/history", undefined, undefined, signal).then(
          (r) => r.versions,
        )
      : request<{ files: Version[] }>(base, undefined, undefined, signal).then((r) => r.files);
    void load
      .then((rows) => {
        if (!signal.aborted)
          setList(rows.filter((v) => !v.deleted && (v.expiresAt == null || v.expiresAt > Date.now())));
      })
      .catch((e) => {
        if (!signal.aborted) setError(fileError(e));
      });
    return () => controller.abort();
  }, [base, history, refresh]);

  async function attach({ version, path, size }: Version) {
    if (busy || disabled) return;
    setBusy(version);
    setError("");
    const signal = sessionScope(lifetime.current.signal);
    const key = attempts.get(version) ?? crypto.randomUUID();
    attempts.set(version, key);
    try {
      const file = await request<FileView>(base + "/reference", { version, path }, key, signal);
      signal.throwIfAborted();
      if (
        file.status !== "ready" ||
        !file.id ||
        file.project?.version !== version ||
        file.project.path !== path ||
        file.size !== size ||
        file.name !== path.split("/").at(-1) ||
        !Number.isSafeInteger(file.expiresAt) ||
        file.expiresAt <= Date.now()
      ) {
        throw new ApiError(409);
      }
      // Reuse the same logical upload on remove and re-add. A 404 (e.g.
      // manual deletion in the library) discards this key on the next try.
      files.reuse(file);
      close();
    } catch (e) {
      if (signal.aborted) return;
      if (e instanceof ApiError && [404, 409].includes(e.status)) {
        attempts.delete(version);
        setError("此版本已失效或不匹配，请刷新后重新选择。");
      } else setError(fileError(e));
      setBusy(undefined);
    }
  }
  const matches = list?.filter((v) => v.path.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <FileDialog title="引用项目文件" closeLabel="关闭项目文件选择" close={close}>
      <p>仅引用当前工作区。文件会固定在所选版本，之后的修改不会影响本次附件。</p>
      <div className="project-choice actions">
        <button type="button" aria-pressed={!history} disabled={!!busy} onClick={() => setHistory(false)}>
          当前文件
        </button>
        <button type="button" aria-pressed={history} disabled={!!busy} onClick={() => setHistory(true)}>
          <History />
          历史版本
        </button>
        <button
          type="button"
          disabled={!!busy}
          aria-label="刷新文件列表"
          onClick={() => setRefresh((n) => n + 1)}
        >
          <RefreshCw />
        </button>
      </div>
      <input
        type="search"
        autoComplete="off"
        className="project-query"
        aria-label="搜索项目文件"
        placeholder="按文件名或路径搜索"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {error && <p role="alert">{error}</p>}
      <div className="file-library">
        {!list && !error && <p>正在读取…</p>}
        {matches?.length === 0 && (
          <p>{list?.length ? "没有符合条件的文件" : "暂无可用版本。可在「文件」面板上传项目文件。"}</p>
        )}
        {matches?.map((v) => {
          const selected = files.items.some((item) => item.file?.project?.version === v.version);
          return (
            <button
              key={v.version}
              type="button"
              className="project-row"
              aria-label={"引用 " + v.path + " V" + v.version}
              disabled={!!busy || selected || disabled}
              onClick={() => attach(v)}
            >
              <span>
                <b>{v.path}</b>
                <small>
                  V{v.version} · {formatSize(v.size)}
                </small>
              </span>
              {selected ? "已添加" : busy === v.version ? "引用中…" : "引用"}
            </button>
          );
        })}
      </div>
    </FileDialog>
  );
}
