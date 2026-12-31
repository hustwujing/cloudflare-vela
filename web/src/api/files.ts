import type { FileView } from "../../../src/contracts/files";
import { apiFetch, ApiError, request } from "./client";

export type { FileView };
export const collection = (thread: string) => "threads/" + thread + "/files";
export const content = (thread: string, file: FileView) =>
  "/api/" + collection(thread) + "/" + encodeURIComponent(file.id) + "/content";

export function fileError(e: unknown) {
  if (e instanceof ApiError) {
    if (e.status === 429) return "对话文件额度已满，请清理未用文件";
    if (e.status === 400) return "文件名或数据无效";
    if (e.status === 404) return "文件不存在或已过期";
    if (e.status === 409) return "文件正在使用，请稍后重试";
  }
  return "文件操作失败，请重试";
}

export async function discard(thread: string, id: string, signal: AbortSignal) {
  for (const delay of [0, 300, 1200]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    signal.throwIfAborted();
    try {
      await apiFetch(collection(thread) + "/" + id, { method: "DELETE" }, signal);
      return;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return;
      if (!(e instanceof ApiError && e.status === 409 && delay < 1200)) throw e;
    }
  }
}

// Only one 8 MiB slice is read at a time. Retry the last unacknowledged
// request with the same reservation, bytes and part number.
export async function transfer(
  thread: string,
  source: File,
  file: FileView,
  signal: AbortSignal,
  advance: (file: FileView, bytes: number) => void,
) {
  const path = collection(thread) + "/" + file.id;
  const chunk = file.partSize;
  if (chunk !== 8388608) throw Error();
  for (let offset = 0; offset < source.size; offset += chunk) {
    const number = 1 + offset / chunk;
    if (file.parts.some((part) => part.number === number)) continue;
    signal.throwIfAborted();
    const body = await source.slice(offset, offset + chunk).arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", body);
    const sha = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    signal.throwIfAborted();
    const response = await apiFetch(
      path + "/parts/" + number,
      {
        method: "PUT",
        headers: { "X-Content-SHA256": sha },
        body,
      },
      signal,
    );
    const received = await response.json();
    signal.throwIfAborted();
    advance(received, offset + body.byteLength);
  }
  return request<FileView>(path + "/complete", {}, undefined, signal);
}
