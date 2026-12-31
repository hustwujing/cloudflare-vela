import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Play } from "lucide-react";
import { trialPromptBytes, trialPromptLimit } from "../../../src/contracts/trial-prompt";
import { ApiError, explain, request, sessionScope, type Config, type Thread, type Turn } from "../api/client";
import type { FileView } from "../api/files";
import { AttachmentButtons, AttachmentTray } from "../sessions/Attachments";
import { useAttachments } from "../sessions/useAttachments";
import { Examples, BrowseExamples } from "../sessions/Examples";
import { Priority } from "./Priority";
import { RecentTasks } from "./RecentTasks";
import type { Directory } from "./useDirectory";

export type TaskDraft = {
  original?: { text: string; title: string };
  title?: string;
  text?: string;
  priority?: number;
  id?: string;
  files?: FileView[];
  creation?: { key: string; title: string };
  submission?: {
    key: string;
    body: { text: string; title?: string; priority?: number; attachmentIds: string[] };
  };
};

export function TaskEditor({
  config,
  directory,
  select,
  saved,
  priority,
  submitted,
  reset,
}: {
  reset: () => void;
  config: Config;
  directory: Directory;
  select: (id: string) => void;
  saved: TaskDraft;
  priority: number;
  submitted: (id: string) => void;
}) {
  const [title, setTitle] = useState(saved.title ?? "");
  const [text, setText] = useState(saved.text ?? "");
  const [choice, setChoice] = useState(saved.priority);
  const [id, setId] = useState(saved.id ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lifetime = useRef(new AbortController());
  const sending = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => () => lifetime.current.abort(), []);
  const tooLong = trialPromptBytes(text) > trialPromptLimit && config.model === "gpt-oss-20b";
  const name = title.trim();
  const invalid = !name.isWellFormed() || /[\p{Cc}]/u.test(name) || [...name].length > 80;
  const frozen = !!saved.submission;
  const locked = busy || frozen;
  const value = saved.submission ? (saved.submission.body.priority ?? 0) : (choice ?? priority);
  async function ensureThread(upload?: AbortSignal) {
    const signal = sessionScope(
      upload ? AbortSignal.any([lifetime.current.signal, upload]) : lifetime.current.signal,
    );
    signal.throwIfAborted();
    if (saved.id) return saved.id;
    if (saved.creation?.title !== name) saved.creation = { key: crypto.randomUUID(), title: name };
    const { key } = saved.creation;
    const result = await request<Thread>("tasks", name ? { title: name } : {}, key, signal);
    signal.throwIfAborted();
    if (saved.creation?.key !== key) throw new DOMException("Superseded", "AbortError");
    saved.id = result.threadId;
    setId(saved.id);
    return saved.id;
  }
  const files = useAttachments(id, saved.files, ensureThread);
  const transferring = files.items.length !== files.ids.length;
  useLayoutEffect(() => {
    saved.files = files.items.flatMap((item) => (item.file?.status === "ready" ? [item.file] : []));
    saved.title = title;
    saved.text = text;
    saved.priority = choice;
  }, [files.items, text, title, choice, saved]);
  async function submit() {
    if (sending.current || transferring || !text.trim() || invalid || tooLong) return;
    const signal = sessionScope(lifetime.current.signal);
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      const thread = await ensureThread();
      signal.throwIfAborted();
      const attempt = (saved.submission ??= {
        key: crypto.randomUUID(),
        body: {
          text,
          title: name === saved.creation?.title ? undefined : name,
          priority: value || undefined,
          attachmentIds: files.ids,
        },
      });
      await request<Turn>("tasks/" + thread + "/submit", attempt.body, attempt.key, signal);
      signal.throwIfAborted();
      submitted(thread);
    } catch (e) {
      if (signal.aborted) return;
      // A later error cannot prove that an earlier request with a lost
      // acknowledgement failed. Keep retrying that exact body and key.
      if (
        !frozen &&
        e instanceof ApiError &&
        e.status === 404 &&
        saved.submission?.body.attachmentIds.length
      ) {
        delete saved.submission;
        setError("任务或附件可能已过期，请检查草稿并重新选择文件。");
        return;
      }
      if (!frozen && e instanceof ApiError && [400, 413, 429].includes(e.status)) delete saved.submission;
      setError(explain(e));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  const [original, setOriginal] = useState(saved.original);
  function fill(sample: { text: string; title: string }) {
    if (locked) return;
    setOriginal((saved.original ??= { title, text }));
    setTitle(sample.title);
    setText(sample.text);
    input.current?.focus();
  }
  return (
    <div className="task-page">
      <div className="task-grid">
        <form
          className="task-card task-editor"
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
          onDrop={(e) => {
            if (e.dataTransfer.files.length) {
              e.preventDefault();
              if (!locked && !invalid) files.add(Array.from(e.dataTransfer.files));
            }
          }}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes("Files")) e.preventDefault();
          }}
          onPaste={(e) => {
            if (e.clipboardData.files?.length) {
              e.preventDefault();
              if (!locked && !invalid) files.add(Array.from(e.clipboardData.files));
            }
          }}
        >
          <h1>提交任务</h1>
          {!locked && (text || title || id) && (
            <small>当前草稿尚未提交，刷新或退出登录会丢失草稿内容。</small>
          )}
          <BrowseExamples task compact transferring={transferring} fill={fill} disabled={locked} />
          <label>
            执行方式
            <output>Codex {config.demo && <em>模拟模型</em>}</output>
          </label>
          <Priority value={value} change={setChoice} disabled={locked} />
          <small>数字越大，优先级越高，仅影响本次任务。</small>
          <label>
            任务标题（可选）
            <input
              disabled={locked}
              placeholder="未填写时从任务要求生成"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          {invalid && <small role="alert">标题最多 80 个字符，请勿使用控制字符</small>}
          {id && !locked && <small>已创建任务草稿，提交前仍可修改标题。</small>}
          <label>
            任务要求
            <textarea
              ref={input}
              disabled={locked}
              required
              maxLength={65536}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </label>
          {tooLong && <small role="alert">请缩短至 {trialPromptLimit} UTF-8 字节以内</small>}
          {original && (
            <button
              className="restore-draft"
              type="button"
              disabled={locked}
              onClick={() => {
                setText(original.text);
                setTitle(original.title);
                setOriginal(undefined);
                delete saved.original;
                input.current?.focus();
              }}
            >
              恢复原草稿
            </button>
          )}
          <AttachmentTray files={files} disabled={locked} />
          <div className="actions">
            <AttachmentButtons files={files} disabled={locked || invalid} />
          </div>
          {error && <p role="alert">{error}</p>}
          {frozen && !busy && <p>提交结果尚未确认。请核对任务列表，重试会沿用原请求。</p>}
          {id && !busy && !transferring && (
            <button
              type="button"
              onClick={() => {
                if (confirm("清空当前草稿和附件选择？这不会取消已提交的任务。")) reset();
              }}
            >
              清空草稿
            </button>
          )}
          <button className="primary" disabled={busy || transferring || !text.trim() || invalid || tooLong}>
            <Play />
            {busy ? "提交中…" : "提交任务"}
          </button>
        </form>
        <RecentTasks directory={directory} select={select} />
        <div className="task-card">
          <Examples task transferring={transferring} demo={false} fill={fill} disabled={locked} />
        </div>
      </div>
    </div>
  );
}
