import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { apiFetch } from "../api/client";
import { imageLimit } from "./image";
import { Media } from "./Media";
import { office } from "./office";

const media = {
  "image/png": "image",
  "image/jpeg": "image",
  "image/webp": "image",
  "image/gif": "image",
  "audio/mpeg": "audio",
  "audio/mp4": "audio",
  "audio/ogg": "audio",
  "audio/wav": "audio",
  "audio/flac": "audio",
  "video/webm": "video",
  "video/mp4": "video",
  "video/quicktime": "video",
} as const;

const pdfLimit = 16 * 1024 * 1024;
const officeLimit = 8 * 1024 * 1024;
export function previewKind(file: { name: string; mime?: string; size: number }) {
  const ext = file.name.toLowerCase().split(".").at(-1)!;
  if (["html", "htm", "svg", "svgz", "xhtml"].includes(ext)) return;
  if (file.mime === "application/pdf" || (!file.mime && ext === "pdf"))
    return file.size <= pdfLimit ? "pdf" : undefined;
  const format =
    file.mime && Object.hasOwn(media, file.mime) ? media[file.mime as keyof typeof media] : undefined;
  if (format === "image" || (!file.mime && /^(png|jpe?g|gif|webp)$/.test(ext))) {
    return file.size > 0 && file.size <= imageLimit ? "image" : undefined;
  }
  if (format) return format;
  // Generated files use the private artifact route without media metadata.
  if (!file.mime) {
    if (/^(wav|ogg|mp3|flac|m4a)$/.test(ext)) return "audio";
    if (/^(webm|mp4|mov)$/.test(ext)) return "video";
  }
  if (ext === "csv") return ext;
  if (ext === "xlsx" || ext === "docx" || ext === "pptx") return file.size <= officeLimit ? ext : undefined;
  if (
    /^(txt|log|md|jsonl?|xml|css|[jt]sx?|py|java|go|rs|rb|php|sql|ya?ml|c|cc|cpp|h|hpp|sh|es6|mjs|cjs|toml|ini|diff|patch|tsv|swift|kt|vue|svelte|scala|lua|r|tex)$/.test(
      ext,
    )
  )
    return "text";
}

type Kind = NonNullable<ReturnType<typeof previewKind>>;
const Pdf = lazy(() =>
  import("./Pdf")
    .then((m) => ({ default: m.Pdf }))
    .catch(() => ({ default: () => <p>无法加载 PDF 预览，请下载查看。</p> })),
);
const limit = 65536;

function Csv({ text }: { text: string }) {
  const rows: string[][] = [];
  let row: string[] = [],
    cell = "",
    quoted = false;
  for (let i = 0; i <= text.length && rows.length < 100; i++) {
    const c = text[i] ?? "\n";
    if (c === '"') {
      if (quoted && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = !quoted;
    } else if (!quoted && (c === "," || c === "\n")) {
      if (row.length < 24) row.push(cell.trimEnd());
      cell = "";
      if (c === "\n") {
        rows.push(row);
        row = [];
      }
    } else cell += c;
  }
  return (
    <table>
      <tbody>
        {rows.map((row, i) => (
          <tr key={i}>
            {row.map((cell, j) => (
              <td key={j}>{cell}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Preview({ kind, url, size, name }: { kind: Kind; url: string; size: number; name: string }) {
  const [value, setValue] = useState<string | Uint8Array<ArrayBuffer>>();
  const [failed, setFailed] = useState(false);
  const fail = useCallback(() => setFailed(true), []);
  const text = kind === "text" || kind === "csv";
  useEffect(() => {
    if (kind === "video" || kind === "audio" || kind === "image") return;
    const controller = new AbortController();
    const signal = controller.signal;
    async function load() {
      if (!size && text) return setValue("");
      const max = text ? limit : kind === "pdf" ? pdfLimit : officeLimit;
      if (!text && size > max) throw Error();
      const response = await apiFetch(
        url.slice("/api/".length),
        { headers: { Range: "bytes=0-" + (max - 1) } },
        signal,
      );
      if (!response.body) throw Error();
      const reader = response.body.getReader();
      const bytes = new Uint8Array(Math.min(max, size));
      let offset = 0;
      try {
        while (offset < bytes.length) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = value.subarray(0, bytes.length - offset);
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
      } finally {
        await reader.cancel();
      }
      signal.throwIfAborted();
      const data = bytes.subarray(0, offset);
      if (text) {
        const decoded = new TextDecoder("utf-8", { fatal: true }).decode(data, { stream: size > limit });
        if (decoded.includes("\0")) throw Error();
        setValue(decoded);
      } else if (kind === "pdf") setValue(data);
      else if (kind === "docx" || kind === "xlsx" || kind === "pptx") setValue(await office(data, kind));
    }
    void load().catch(() => {
      if (!signal.aborted) fail();
    });
    return () => controller.abort();
  }, [url, size, kind, text, fail]);
  if (failed) return <p role="alert">无法安全预览，文件可能已过期、损坏、过大或格式不受支持。请下载查看。</p>;
  return (
    <div className="file-preview">
      {kind === "image" || kind === "audio" || kind === "video" ? (
        <Media key={url} kind={kind} url={url} size={size} name={name} />
      ) : typeof value === "string" ? (
        <>
          {(!text || kind === "csv" || size > limit) && (
            <p>
              {text
                ? kind === "csv"
                  ? "最多显示前 100 行、24 列、64 KiB"
                  : "仅显示前 64 KiB"
                : "仅预览部分文字和数据，格式及排版请下载后查看。"}
            </p>
          )}
          {kind === "csv" ? <Csv text={value} /> : <pre>{value || "空文件"}</pre>}
        </>
      ) : value ? (
        <Suspense fallback="正在载入 PDF…">
          <Pdf data={value} fail={fail} />
        </Suspense>
      ) : (
        "正在读取…"
      )}
    </div>
  );
}
