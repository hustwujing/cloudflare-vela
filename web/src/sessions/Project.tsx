import { useEffect, useRef, useState } from "react";
import { FileCode2, Folder, History, Upload, RefreshCw } from "lucide-react";
import { ApiError, request, sessionScope } from "../api/client";
import type { ProjectCommand } from "../../../src/contracts/project";
import { FileCard } from "../components/FileCard";
import { AttachmentTray, Library } from "./Attachments";
import type { Draft } from "./useConversation";
import { useAttachments } from "./useAttachments";

export type Version = {
  path: string;
  version: number;
  size: number;
  mime?: string;
  createdAt: number;
  expiresAt: number | null;
  author: "owner" | "agent";
  deleted: boolean;
};
type Confirmation = Extract<ProjectCommand, { op: "restore" | "delete" }>;
const projectIntent = (command: ProjectCommand) => JSON.stringify({ ...command, base: undefined });
type Project = { revision: number; files: Version[] };
type HistoryView = { revision: number; versions: Version[] };
type Diff = { lines: { op: string; text: string }[] };
type TreeProps = { files: Version[]; select: (f: Version) => void; selected?: number; depth?: number };

function Tree({ files, selected, select, depth = 0 }: TreeProps) {
  const dirs = new Map<string, Version[]>(),
    leaves: Version[] = [];
  for (const file of files) {
    const parts = file.path.split("/");
    if (parts.length === depth + 1) leaves.push(file);
    else {
      const name = parts[depth];
      if (!dirs.has(name)) dirs.set(name, []);
      dirs.get(name)!.push(file);
    }
  }
  return (
    <>
      {[...dirs].map(([name, children]) => (
        <details key={name} open>
          <summary>
            <Folder />
            {name}
          </summary>
          <Tree files={children} selected={selected} select={select} depth={depth + 1} />
        </details>
      ))}
      {leaves.map((f) => (
        <button
          key={f.version}
          title={f.path}
          aria-pressed={selected === f.version}
          onClick={() => select(f)}
        >
          <FileCode2 />
          {f.path.split("/").at(-1)}
        </button>
      ))}
    </>
  );
}

function Compare({ base, versions, file }: { base: string; versions: Version[]; file: Version }) {
  const others = versions.filter((v) => !v.deleted && v.version !== file.version);
  const [other, setOther] = useState(others.find((v) => v.path === file.path)?.version ?? others[0]?.version);
  const [diff, setDiff] = useState<Diff>();
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!other) return;
    const controller = new AbortController();
    const from = Math.min(file.version, other),
      to = Math.max(file.version, other);
    setDiff(undefined);
    setError(false);
    request<Diff>(base + "/diff?from=" + from + "&to=" + to, undefined, undefined, controller.signal)
      .then(setDiff)
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [file.version, other, base]);
  if (!others.length) return <p>还没有其他版本可供对比。</p>;
  return (
    <>
      <select aria-label="对比版本号" value={other} onChange={(e) => setOther(Number(e.target.value))}>
        {others.map((v) => (
          <option key={v.version} value={v.version}>
            V{v.version} · {v.path}
          </option>
        ))}
      </select>
      <p>
        V{Math.min(other, file.version)} → V{Math.max(other, file.version)}
      </p>
      {error ? (
        <p role="alert">无法对比。请选择 64 KiB 和 2048 行以内的 UTF-8 文本。</p>
      ) : diff ? (
        <pre className="diff">
          {diff.lines.map(({ op, text }, i) => (
            <span key={i} data-op={op}>
              {op}
              {text}
            </span>
          ))}
        </pre>
      ) : (
        <p>正在对比…</p>
      )}
    </>
  );
}

export function ProjectPanel({
  thread,
  open,
  locked,
  attempts,
}: {
  thread: string;
  open: boolean;
  locked: boolean;
  attempts: Draft["projectAttempts"];
}) {
  const base = "threads/" + thread + "/project";
  const files = useAttachments(thread);

  const [library, setLibrary] = useState(false);
  const [history, setHistory] = useState(false);
  const [snapshot, setSnapshot] = useState<Project>();
  const [versions, setVersions] = useState<Version[]>([]);
  const [selected, setSelected] = useState<number>();
  const [target, setTarget] = useState("");
  const [rename, setRename] = useState("");
  const [action, setAction] = useState<Confirmation | "rename" | "diff" | "">("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const lifetime = useRef<AbortSignal | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = sessionScope(controller.signal);
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    const signal = controller.signal;
    async function load() {
      if (!open) return;
      const data = await request<HistoryView>(base + "/history", undefined, undefined, signal);
      setVersions(data.versions);
      setSnapshot({
        revision: data.revision,
        files: data.versions
          .filter((v) => !v.deleted && v.expiresAt === null)
          .sort((a, b) => a.path.localeCompare(b.path)),
      });
    }
    void load().catch(() => {
      if (!signal.aborted && open) setError("读取项目失败，请刷新重试。");
    });
    return () => controller.abort();
  }, [base, locked, open, refresh, busy]);
  const current = snapshot?.files ?? [];
  const file = (history ? versions : current).find((v) => v.version === selected);
  const disabled = locked || busy || !snapshot;
  function select(v?: Version) {
    setSelected(v?.version);
    setRename(v?.path ?? "");
    setAction("");
  }
  async function save(command: ProjectCommand) {
    const signal = lifetime.current;
    if (!signal || signal.aborted || disabled) return;
    setError("");
    setBusy(true);
    // A lost response can be followed by a read of the newly committed revision.
    // Preserve both the key and original body until that same intent is acknowledged.
    const intent = projectIntent(command);
    const attempt = attempts.get(intent) ?? { command, key: crypto.randomUUID() };
    attempts.set(intent, attempt);
    try {
      const data = await request<Project>(base, attempt.command, attempt.key, signal);
      setSnapshot(data);
      attempts.delete(intent);
      if (command.op === "put") {
        files.clear();
        setTarget("");
      }
      setHistory(false);
      select(data.files.find((v) => v.version === data.revision));
    } catch (e) {
      if (e instanceof ApiError && e.status < 500) attempts.delete(intent);
      setError(
        e instanceof ApiError && e.status === 409
          ? "项目已变化、正在使用或路径冲突。请核对最新版本后再操作。"
          : e instanceof ApiError && e.status === 429
            ? "项目或历史版本已达上限。"
            : "保存失败，请检查路径或重试。",
      );
    } finally {
      setBusy(false);
    }
  }
  const source = files.items[0];
  const path = target;
  const pick = useRef<HTMLInputElement>(null);
  const revision = snapshot?.revision ?? 0;
  // An unsent confirmation covers the reviewed revision only. An ambiguous POST
  // can still be retried because save reuses its exact original body and key.
  const stale =
    typeof action === "object" && action.base !== revision && !attempts.has(projectIntent(action));
  return (
    <section className="project">
      <div className="actions">
        <button
          aria-pressed={!history}
          onClick={() => {
            select();
            setHistory(false);
          }}
        >
          当前文件
        </button>
        <button
          aria-pressed={history}
          onClick={() => {
            select();
            setHistory(true);
          }}
        >
          <History />
          版本历史
        </button>
        <button
          aria-label="刷新项目"
          disabled={busy}
          onClick={() => {
            setError("");
            setRefresh(refresh + 1);
          }}
        >
          <RefreshCw />
        </button>
        <small>修订 {revision}</small>
      </div>
      <p>
        {locked
          ? "任务未结束，暂时只能查看已保存的文件。"
          : history
            ? "历史版本保留 30 天。恢复后会生成一个新版本。"
            : "Codex 可以在 project/ 下读取和修改这里的文件。"}
      </p>
      {error && <p role="alert">{error}</p>}
      <div className="project-grid">
        <div className="tree">
          {history ? (
            versions.map((v) => (
              <button key={v.version} aria-pressed={v.version === selected} onClick={() => select(v)}>
                V{v.version} {v.path}
                {v.deleted ? " · 已删除" : ""}
              </button>
            ))
          ) : (
            <Tree files={current} selected={selected} select={select} />
          )}
          {!(history ? versions : current).length && <p>{history ? "暂无版本记录" : "项目中还没有文件"}</p>}
        </div>
        <div className="inspector">
          {file ? (
            <>
              <strong>{file.path}</strong>
              <p>
                V{file.version} · {file.author === "owner" ? "你" : "Codex"} ·{" "}
                {new Date(file.createdAt).toLocaleString("zh-CN")}
              </p>
              {file.deleted ? (
                <p>此版本已删除文件，请选择之前的版本恢复。</p>
              ) : (
                <>
                  <FileCard
                    key={file.version}
                    file={{ ...file, name: file.path.split("/").at(-1)! }}
                    url={"/api/" + base + "/versions/" + file.version + "/content"}
                    download={"/api/" + base + "/versions/" + file.version + "/content?download=1"}
                  />
                  <div className="actions">
                    <button
                      aria-pressed={action === "diff"}
                      onClick={() => setAction(action === "diff" ? "" : "diff")}
                    >
                      对比版本
                    </button>
                    {history ? (
                      file.expiresAt !== null && (
                        <button
                          disabled={disabled}
                          onClick={() => setAction({ op: "restore", base: revision, version: file.version })}
                        >
                          恢复此版本
                        </button>
                      )
                    ) : (
                      <>
                        <button disabled={disabled} onClick={() => setAction("rename")}>
                          重命名
                        </button>
                        <button
                          disabled={disabled}
                          className="danger"
                          onClick={() => setAction({ op: "delete", base: revision, version: file.version })}
                        >
                          删除文件
                        </button>
                      </>
                    )}
                  </div>
                  {action === "diff" && (
                    <Compare key={file.version} base={base} file={file} versions={versions} />
                  )}
                  {action === "rename" && (
                    <div className="actions">
                      <input aria-label="新路径" value={rename} onChange={(e) => setRename(e.target.value)} />
                      <button
                        disabled={disabled || !rename || rename === file.path}
                        className="primary"
                        onClick={() =>
                          save({ op: "rename", base: revision, version: file.version, path: rename })
                        }
                      >
                        保存路径
                      </button>
                    </div>
                  )}
                  {stale && <p role="alert">项目修订已变化，请重新核对文件和版本后再操作。</p>}
                  {typeof action === "object" && !stale && (
                    <>
                      <p>
                        {action.op === "delete"
                          ? "将从项目中删除此文件。"
                          : "将恢复原路径，覆盖该路径的当前文件。"}
                        可从历史版本恢复。
                      </p>
                      <div className="actions">
                        <button className="danger" disabled={disabled} onClick={() => save(action)}>
                          {action.op === "delete" ? "确认删除" : "确认恢复"}
                        </button>
                        <button onClick={() => setAction("")}>取消</button>
                      </div>
                    </>
                  )}
                </>
              )}
            </>
          ) : (
            <p>选择文件可预览、下载或对比不同版本。</p>
          )}
        </div>
      </div>
      {!history && (
        <div className="project-upload">
          <AttachmentTray files={files} disabled={busy} project />
          <div className="actions">
            <input
              hidden
              type="file"
              aria-label="选择项目文件"
              ref={pick}
              disabled={disabled || !!source}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) {
                  files.add([file]);
                  setTarget(file.name);
                }
                e.target.value = "";
              }}
            />
            {!source ? (
              <>
                <button className="primary" disabled={disabled} onClick={() => pick.current?.click()}>
                  <Upload />
                  上传到项目
                </button>
                <button disabled={disabled} onClick={() => setLibrary(true)}>
                  从对话文件添加
                </button>
              </>
            ) : (
              <>
                <input
                  aria-label="项目路径"
                  value={path}
                  placeholder="相对路径，如 src/main.ts"
                  onChange={(e) => setTarget(e.target.value)}
                />
                <button
                  className="primary"
                  disabled={disabled || !files.ids.length || !path}
                  onClick={() => save({ op: "put", base: revision, fileId: files.ids[0], path })}
                >
                  {current.some((v) => v.path === path) ? "覆盖已有文件" : "写入项目"}
                </button>
              </>
            )}
          </div>
          {library && (
            <Library
              files={{
                ...files,
                reuse(f) {
                  files.reuse(f);
                  setTarget(f.name);
                },
              }}
              disabled={disabled}
              close={() => setLibrary(false)}
            />
          )}
        </div>
      )}
    </section>
  );
}
