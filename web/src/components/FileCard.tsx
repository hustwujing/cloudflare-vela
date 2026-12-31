import { useEffect, useRef, useState, type ReactNode, type DragEvent } from "react";
import { createPortal } from "react-dom";
import { Download, FileAudio, FileImage, FileText, FileVideo, Sheet, X } from "lucide-react";
import type { DagView, Message } from "../api/client";
import { content, type FileView } from "../api/files";
import { supportsMedia, Thumbnail, thumbnailLimit } from "./Media";
import { Preview, previewKind } from "./Preview";
import "./files.css";

// React portals bubble to the originating composer even outside its DOM form.
function isolateDialogDrag(event: DragEvent<HTMLDialogElement>) {
  event.stopPropagation();
  const { files, types } = event.dataTransfer;
  if (files?.length || types?.includes("Files")) event.preventDefault();
}

export function FileDialog({
  title,
  close,
  closeLabel = "关闭预览",
  children,
}: {
  title: string;
  close: () => void;
  closeLabel?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    if (dialog.showModal) dialog.showModal();
    else dialog.open = true;
    return () => dialog.close?.();
  }, []);
  return createPortal(
    <dialog
      ref={ref}
      className="file-dialog"
      aria-label={title}
      onCancel={close}
      onPaste={(event) => {
        event.stopPropagation();
        if (event.clipboardData.files?.length) event.preventDefault();
      }}
      onDragOver={isolateDialogDrag}
      onDragLeave={(event) => event.stopPropagation()}
      onDrop={isolateDialogDrag}
    >
      <div className="file-heading">
        <strong title={title}>{title}</strong>
        <button type="button" aria-label={closeLabel} onClick={close}>
          <X />
        </button>
      </div>
      {children}
    </dialog>,
    document.body,
  );
}

export function formatSize(size: number) {
  if (size < 1024) return size + " B";
  if (size < 1048576) return (size / 1024).toFixed(1) + " KiB";
  return (size / 1048576).toFixed(1) + " MiB";
}

const contexts = { excerpt: "已提供文本片段", metadata: "已附文件路径", none: "未附文件路径" };

export function UploadCard({
  file,
  thread,
  history,
  children,
}: {
  file: FileView;
  thread: string;
  history?: boolean;
  children?: ReactNode;
}) {
  const url = content(thread, file);
  return (
    <FileCard
      file={file}
      url={url}
      download={url + "?download=1"}
      project={file.project}
      expired={file.expiresAt <= Date.now()}
      note={history ? contexts[file.context] : undefined}
    >
      {children}
    </FileCard>
  );
}

export function FileCard({
  file,
  url,
  download = url,
  note,
  project,
  expired,
  children,
}: {
  file: { name: string; size: number; mime?: string };
  url: string;
  download?: string;
  note?: string;
  project?: FileView["project"];
  expired?: boolean;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const type = expired ? undefined : previewKind(file);
  const kind =
    (type === "image" || type === "video" || type === "audio") &&
    !supportsMedia({ kind: type, url, size: file.size })
      ? undefined
      : type;
  const Icon =
    kind === "image"
      ? FileImage
      : kind === "audio"
        ? FileAudio
        : kind === "video"
          ? FileVideo
          : kind === "csv" || kind === "xlsx"
            ? Sheet
            : FileText;
  const label = (
    <>
      {(kind === "image" || kind === "video") && file.size <= thumbnailLimit ? (
        <Thumbnail key={url} kind={kind} url={url} size={file.size} fallback={<Icon />} />
      ) : (
        <Icon />
      )}
      <span>
        <b title={file.name}>{file.name}</b>
        {project && (
          <small className="file-version">
            V{project.version} · {project.path}
          </small>
        )}
        <small>
          {formatSize(file.size)} · {expired ? "已过期" : (note ?? (kind ? "可预览" : "仅下载"))}
          {!expired && note && !kind && " · 仅下载"}
        </small>
      </span>
    </>
  );
  return (
    <div className="file-card">
      {kind ? (
        <button
          type="button"
          className="file-main"
          aria-label={"预览 " + file.name}
          onClick={() => setOpen(true)}
        >
          {label}
        </button>
      ) : (
        <div className="file-main">{label}</div>
      )}
      {!expired && (
        <a download href={download} aria-label={file.name} title={"下载 " + file.name}>
          <Download />
        </a>
      )}
      {children}
      {open && kind && (
        <FileDialog title={file.name} close={() => setOpen(false)}>
          <Preview kind={kind} url={url} size={file.size} name={file.name} />
          <div className="file-heading">
            <small>{formatSize(file.size)}</small>
            <a download href={download}>
              <Download />
              下载原文件
            </a>
          </div>
        </FileDialog>
      )}
    </div>
  );
}

// The logical message aggregates primary artifacts across physical turns.
// Filenames and ordering are not evidence of the originating summary.
export function TurnFiles({
  files,
  plans,
  graph = false,
}: {
  files: Message["artifacts"];
  plans: DagView[];
  graph?: boolean;
}) {
  if (!files.length) return null;
  const cards = files.map((file) => (
    <FileCard
      key={file.artifactId}
      file={file}
      url={"/api/artifacts/" + encodeURIComponent(file.artifactId)}
    />
  ));
  const grid = <div className="file-grid deliverables">{cards}</div>;
  if (plans.some((plan) => (plan.run ?? 1) > 1))
    return (
      <details className="deliverables">
        <summary>历次运行的交付文件（累计）</summary>
        <p className="file-note">这里可能包含旧文件。记录中未标明每个文件来自哪次运行，请核对内容。</p>
        {grid}
      </details>
    );
  return graph ? (
    <div className="node-result">
      <strong>本任务交付文件</strong>
      {cards}
    </div>
  ) : (
    grid
  );
}
