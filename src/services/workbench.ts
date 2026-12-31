import { downloadBytes, publicURL } from "../../container/src/workbench-contract.ts";

// Re-validate at the actual network boundary. Never proxy a Request, headers,
// a redirect target or a response cookie from either side.
export async function publicGet(url: string, signal: AbortSignal, send: typeof fetch = fetch) {
  const response = await send(publicURL(url), { method: "GET", redirect: "manual", signal });
  if (
    response.status !== 200 ||
    response.redirected ||
    !response.body ||
    Number(response.headers.get("content-length")) > downloadBytes
  ) {
    await response.body?.cancel();
    throw Error();
  }
  const bytes = new Uint8Array(downloadBytes);
  let offset = 0;
  for await (const chunk of response.body) {
    if (offset + chunk.length > downloadBytes) throw Error();
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new Response(bytes.subarray(0, offset), {
    headers: { "content-type": "application/octet-stream", "cache-control": "no-store" },
  });
}

// The trusted supervisor validates the approved lock snapshot, resolved
// packages and integrity. Its download RPC carries only the canonical URL.
// Spend one slot per lock entry and allow a matching registry fallback only
// when the gateway observed the mirror fail.
export type DownloadState = { count: number; pending?: string; fallback?: string };
export function spendDownload(
  name: string, args: Record<string, string>, url: string, state: DownloadState,
): { next: DownloadState; mirror?: string } {
  publicURL(url);
  if (name === "https_get" && args.url === url && state.count === 0) return { next: { count: 1 } };
  if (name !== "npm_install" && name !== "npm_ci") throw Error("forbidden");
  const { origin, pathname, href } = new URL(url);
  if (href !== origin + pathname) throw Error("forbidden");
  if (origin === "https://registry.npmjs.org" && state.fallback === pathname)
    return { next: { count: state.count } };
  const match = /^\/(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?([a-z0-9][a-z0-9._-]{0,95})\/-\/\1-(\d{1,6}\.\d{1,6}\.\d{1,6})\.tgz$/.exec(pathname);
  if (origin !== "https://registry.npmmirror.com" || !match) throw Error("forbidden");
  if (name === "npm_install" && (args.package !== match[1] + "@" + match[2] || pathname.startsWith("/@")))
    throw Error("forbidden");
  if (state.count >= (name === "npm_ci" ? Number(args.packageCount) : 1)) throw Error("forbidden");
  return { next: { count: state.count + 1, pending: pathname }, mirror: pathname };
}
