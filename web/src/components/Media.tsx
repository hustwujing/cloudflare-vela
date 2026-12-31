import { useEffect, useRef, useState, type ReactNode } from "react";
import { apiFetch, sessionScope } from "../api/client";
import { checkImageHeader, imageLimit } from "./image";

type Kind = "image" | "video" | "audio";
type Source = { kind: Kind; url: string; size: number };
const headerLimit = 65536;
export const thumbnailLimit = 4 * 1024 * 1024;
const artifactMediaLimit = 16 * 1024 * 1024;
const ranged = /^\/api\/threads\/[\w-]+\/(?:files\/[\w-]+|project\/versions\/[1-9]\d*)\/content$/;
const artifact =
  /^\/api\/(?:artifacts\/[\w-]+(?:\.[\w-]+)*|threads\/[\w-]+\/dags\/[\w-]+\/[1-9]\d*\/nodes\/[\w-]+\/artifacts\/\d+(?:\?attempt=[1-9]\d{0,7})?)$/;

export function supportsMedia({ kind, url, size }: Source) {
  if (!Number.isSafeInteger(size) || size <= 0 || (kind === "image" && size > imageLimit)) return false;
  return ranged.test(url) ? size <= 512 * 1024 * 1024 : artifact.test(url) && size <= artifactMediaLimit;
}

// Opaque generated files have no trusted MIME. Never pass a filename-derived
// format, HTML or playlist straight to the browser's media loader.
function inspect(kind: Kind, bytes: Uint8Array) {
  const prefix = String.fromCharCode(...bytes.subarray(0, 48));
  if (kind === "image") {
    checkImageHeader(bytes);
    return bytes[0] === 137
      ? "image/png"
      : bytes[0] === 255
        ? "image/jpeg"
        : bytes[0] === 71
          ? "image/gif"
          : "image/webp";
  }
  if (kind === "video") {
    if (prefix.startsWith("\x1a\x45\xdf\xa3") && prefix.includes("webm")) return "video/webm";
    if (/^ftyp(isom|iso[2-9]|avc1|mp4[12]|M4V |qt  )/.test(prefix.slice(4)))
      return prefix.slice(8, 12) === "qt  " ? "video/quicktime" : "video/mp4";
  } else {
    if (prefix.startsWith("RIFF") && prefix.slice(8, 12) === "WAVE") return "audio/wav";
    if (prefix.startsWith("fLaC")) return "audio/flac";
    if (prefix.startsWith("OggS") && /OpusHead|vorbis/.test(prefix)) return "audio/ogg";
    if (/^ID3[\x02-\x04]/.test(prefix)) return "audio/mpeg";
    if (prefix.slice(4, 12) === "ftypM4A ") return "audio/mp4";
  }
  throw Error();
}

async function mediaSource({ kind, url, size }: Source, thumb: boolean, signal: AbortSignal) {
  if (!supportsMedia({ kind, url, size })) throw Error();
  const rangeLimit = thumb ? Math.min(size, thumbnailLimit) : headerLimit;
  const response = await apiFetch(
    url.slice("/api/".length),
    {
      redirect: "error",
      cache: "no-store",
      headers: { Range: "bytes=0-" + (rangeLimit - 1) },
    },
    signal,
  );
  const reader = response.body?.getReader();
  if (!reader) throw Error();
  try {
    // Uploads support seeking. Only reuse their authenticated, version-checked
    // URL after checking the exact prefix. Artifacts ignore Range. In that
    // case consume one bounded body and give the decoder only the checked bytes.
    const partial = response.status === 206;
    const length = partial ? Math.min(size, rangeLimit) : size;
    if (
      partial &&
      (!ranged.test(url) || response.headers.get("content-range") !== "bytes 0-" + (length - 1) + "/" + size)
    )
      throw Error();
    if (!partial && (response.status !== 200 || size > artifactMediaLimit)) throw Error();
    if (response.headers.has("content-length") && Number(response.headers.get("content-length")) !== length)
      throw Error();
    const bytes = new Uint8Array(length);
    let offset = 0;
    while (true) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      bytes.set(chunk.value, offset);
      offset += chunk.value.length;
    }
    if (offset !== length) throw Error();
    const type = inspect(kind, bytes.subarray(0, headerLimit));
    if (length < size) {
      if (response.headers.get("content-type") !== type) throw Error();
      return url;
    }
    return new Blob([bytes], { type });
  } finally {
    await reader.cancel();
  }
}

export function Media({ kind, url, size, name, fallback }: Source & { name: string; fallback?: ReactNode }) {
  const [src, setSrc] = useState<string>();
  const [failed, setFailed] = useState(false);
  const thumb = fallback !== undefined;
  useEffect(() => {
    const controller = new AbortController();
    const signal = sessionScope(controller.signal);
    let object: string | undefined;
    mediaSource({ kind, size, url }, thumb, signal)
      .then((value) => {
        if (signal.aborted) return;
        if (typeof value === "string") setSrc(value);
        else {
          object = URL.createObjectURL(value);
          setSrc(object);
        }
      })
      .catch(() => {
        if (!signal.aborted) setFailed(true);
      });
    return () => {
      controller.abort();
      if (object) URL.revokeObjectURL(object);
    };
  }, [kind, url, size, thumb]);
  if (failed)
    return (
      fallback ?? <p role="alert">无法安全预览，文件可能已过期、损坏、过大或格式不受支持。请下载查看。</p>
    );
  if (!src) return fallback ?? "正在检查文件…";
  const fail = () => setFailed(true);
  if (kind === "image") return <img src={src} alt={thumb ? "" : name} decoding="async" onError={fail} />;
  if (kind === "audio") return <audio src={src} controls preload="metadata" onError={fail} />;
  const checkVideo = ({ videoWidth: width, videoHeight: height }: HTMLVideoElement) => {
    if (!width || !height || width > 8192 || height > 8192 || width * height > 16_000_000) {
      fail();
      return false;
    }
    return true;
  };
  return (
    <video
      src={src}
      muted={thumb}
      controls={!thumb}
      playsInline
      preload="metadata"
      onResize={(e) => checkVideo(e.currentTarget)}
      onLoadedMetadata={(e) => {
        if (checkVideo(e.currentTarget) && thumb) e.currentTarget.currentTime = 0;
      }}
      onError={fail}
    />
  );
}

export function Thumbnail({ fallback, ...source }: Source & { fallback: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, show] = useState(false);
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => show(entry.isIntersecting));
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, []);
  return (
    <span className="file-thumbnail" aria-hidden ref={ref}>
      {visible ? <Media {...source} name="" fallback={fallback} /> : fallback}
    </span>
  );
}
