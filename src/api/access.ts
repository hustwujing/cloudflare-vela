import { publicError } from "../contracts/errors";

export const threadPath = /^\/threads\/([\w-]{1,128})$/;
export const taskPath = /^\/tasks(?:\/[\w-]{1,128})?$/;
const cookie = "__Host-vela-trial";
const bytes = (s: string) => new TextEncoder().encode(s);
const equal = (a: string, b: string) =>
  bytes(a).length === bytes(b).length && crypto.subtle.timingSafeEqual(bytes(a), bytes(b));

export async function accessGate(request: Request, code?: string) {
  const deny = () => publicError("forbidden", 403);
  if (!code || !/^[a-f0-9]{48}$/.test(code)) return deny();
  const { pathname, origin, searchParams } = new URL(request.url);
  const hash = await crypto.subtle.digest("SHA-256", bytes("trial:" + code));
  const token = cookie + "=" + Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2,"0")).join("");
  if (pathname === "/internal/unlock" && request.method === "POST") {
    if (request.headers.get("origin") !== origin || !request.body) return deny();
    let body = "";
    for await (const chunk of request.body) {
      if (chunk.length + body.length > 128) return deny();
      body += String.fromCharCode(...chunk);
    }
    if (!equal(body, "code=" + code)) return deny();
    const task = searchParams.get("task");
    const target = task === null ? "/threads/" + (searchParams.get("thread") ?? "") : "/tasks" + (task ? "/" + task : "");
    return new Response(null, { status: 303, headers: {
      location: threadPath.test(target) || taskPath.test(target) ? target : "/", "set-cookie": token + "; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400",
    } });
  }
  if (request.headers.get("cookie")?.split(";").some(v => equal(v.trim(), token))) return;
  const thread = threadPath.exec(pathname)?.[1];
  const deepLink = thread ? "?thread=" + thread : taskPath.test(pathname) ? "?task=" + pathname.slice(7) : "";
  if ((!deepLink && pathname !== "/") || request.method !== "GET") return deny();
  return new Response(`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width">
<title>Vela · Staging</title><main><h1>Vela · Staging</h1><form method=post action="/internal/unlock${deepLink}">
<label>测试访问码 <input name=code type=password autocomplete=off required></label>
<button>进入</button></form></main>`, { headers: {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'",
  } });
}
