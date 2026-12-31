import { useState, useEffect, useRef } from "react";
import { FolderOpen, Paperclip, RotateCw, X } from "lucide-react";
import { FileDialog, UploadCard, formatSize } from "../components/FileCard";
import { request } from "../api/client";
import { collection, discard, fileError, type FileView } from "../api/files";
import type { Attachments } from "./useAttachments";

type Props = { files: Attachments; disabled: boolean };

export function Library({ files, close, disabled }: Props & { close: () => void }) {
  const [list, setList] = useState<FileView[]>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const lifetime = useRef(new AbortController());
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    request<{ files: FileView[] }>(collection(files.thread), undefined, undefined, controller.signal)
      .then((result) => setList(result.files))
      .catch((e) => setError(fileError(e)));
    return () => controller.abort();
  }, [files.thread]);
  async function remove(file: FileView) {
    setError("");
    setBusy(true);
    try {
      await discard(files.thread, file.id, lifetime.current.signal);
      setList((old) => old?.filter((f) => f.id !== file.id));
    } catch (e) {
      setError(fileError(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <FileDialog title="对话文件" closeLabel="关闭文件列表" close={close}>
      <p>文件保留 30 天，未完成的上传保留 24 小时。移除附件后，仍可在这里添加或删除未使用的文件。</p>
      {error && <p role="alert">{error}</p>}
      <div className="file-library">
        {!list && !error && <p>正在读取…</p>}
        {list?.length === 0 && <p>暂无文件</p>}
        {list?.map((file) => {
          const selected = files.items.some((item) => item.file?.id === file.id);
          const action = !file.used && !selected && (
            <button disabled={busy} aria-label={"删除 " + file.name} onClick={() => remove(file)}>
              删除
            </button>
          );
          return file.status === "ready" ? (
            <UploadCard key={file.id} file={file} thread={files.thread}>
              {action}
              <button
                type="button"
                aria-label={"添加 " + file.name}
                disabled={disabled || busy || selected || files.items.length >= 10}
                onClick={() => {
                  files.reuse(file);
                  close();
                }}
              >
                {selected ? "已添加" : "添加"}
              </button>
            </UploadCard>
          ) : (
            <div key={file.id} className="file-card">
              <div className="file-main">
                <span>
                  <b>{file.name}</b>
                  <small>未完成 · {formatSize(file.size)}</small>
                </span>
              </div>
              {action}
            </div>
          );
        })}
      </div>
    </FileDialog>
  );
}

export function AttachmentButtons({ files, disabled }: Props) {
  const picker = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <input
        type="file"
        aria-label="选择本地文件"
        ref={picker}
        hidden
        multiple
        disabled={disabled}
        onChange={(e) => {
          files.add(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />
      <button
        type="button"
        className="file-tool"
        disabled={disabled || files.items.length >= 10}
        aria-label="添加附件"
        title="选择文件，或拖放、粘贴到输入框"
        onClick={() => picker.current?.click()}
      >
        <Paperclip />
        <span>添加文件</span>
      </button>
      {!!files.thread && (
        <button
          type="button"
          className="file-tool"
          disabled={disabled}
          aria-label="对话文件"
          title="对话文件"
          onClick={() => setOpen(true)}
        >
          <FolderOpen />
        </button>
      )}
      {open && <Library files={files} close={() => setOpen(false)} disabled={disabled} />}
    </>
  );
}

export function AttachmentTray({ files, disabled, project }: Props & { project?: boolean }) {
  return (
    <>
      {files.error && <p role="alert">{files.error}</p>}
      {!!files.items.length && (
        <>
          <div className="file-grid file-tray">
            {files.items.map((item) => {
              const file = item.file;
              const name = item.source?.name ?? file!.name;
              const ready = file?.status === "ready";
              const remove = (
                <button
                  type="button"
                  disabled={disabled}
                  aria-label={(ready || item.error ? "移除 " : "取消上传 ") + name}
                  onClick={() => files.remove(item)}
                >
                  <X />
                </button>
              );
              if (ready)
                return (
                  <UploadCard key={item.key} thread={files.thread} file={file}>
                    {remove}
                  </UploadCard>
                );
              const size = item.source!.size;
              return (
                <div key={item.key} className="file-card">
                  <div className="file-main">
                    <span>
                      <b>{name}</b>
                      {item.error ? (
                        <small role="alert">{item.error}</small>
                      ) : (
                        <>
                          <small>
                            {!file
                              ? "准备上传"
                              : item.bytes === size
                                ? "正在保存"
                                : "已上传 " + Math.floor((100 * item.bytes) / size) + "%"}
                          </small>
                          <progress aria-label={name} max={size || 1} value={item.bytes} />
                        </>
                      )}
                    </span>
                  </div>
                  {item.error && (
                    <button
                      type="button"
                      aria-label={"重试 " + name}
                      disabled={disabled}
                      onClick={() => files.retry(item)}
                    >
                      <RotateCw />
                    </button>
                  )}
                  {remove}
                </div>
              );
            })}
          </div>
          <p className="file-note">
            {project
              ? "指定项目相对路径后写入。"
              : files.items.length +
                "/10 · 附件会放入 inbox/。压缩包需指示 Codex 解压，修改请保存到 project/。"}
          </p>
        </>
      )}
    </>
  );
}
