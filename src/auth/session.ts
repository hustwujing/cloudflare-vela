import { AuthRepository, type Identity } from "../storage/auth-repository";

export interface Env {
  DB: D1Database;
  REGISTER_LIMIT: RateLimit;
  LOGIN_LIMIT: RateLimit;
}

export class Unauthorized extends Error {}

const day = 86_400_000;
const lifetime = 7 * day;
const cookieName = "__Host-vela";

function cookie(token: string) {
  const maxAge = token ? lifetime / 1000 : 0;
  return `${cookieName}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}

function readToken(request: Request) {
  const cookies = request.headers.get("cookie")?.split(";") ?? [];
  const matches = cookies.map(pair => pair.trim()).filter(pair => pair.startsWith(cookieName + "="));
  if (matches.length !== 1) return null;
  const token = matches[0].slice(cookieName.length + 1);
  return /^[0-9a-f]{64}$/.test(token) ? token : null;
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

async function digest(token: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return hex(new Uint8Array(bytes));
}

export async function createSession(userId: string, env: Env): Promise<string> {
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  await new AuthRepository(env.DB).createSession(await digest(token), userId, now, now + lifetime);
  return cookie(token);
}

function canRenew(request: Request) {
  // Browser GETs often omit Origin. Any evidence of another origin vetoes renewal.
  const origin = new URL(request.url).origin;
  const source = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  const referer = request.headers.get("referer");
  return (source === null || source === origin) &&
    (site === null || site === "same-origin") &&
    (referer === null || URL.parse(referer)?.origin === origin);
}

export async function requireSession(
  request: Request, env: Env, responseHeaders?: Headers,
) {
  const token = readToken(request);
  if (!token) throw new Unauthorized();
  const repo = new AuthRepository(env.DB);
  const tokenHash = await digest(token);
  const now = Date.now();
  const session = await repo.resolveSession(tokenHash, now);
  if (!session) throw new Unauthorized();

  if (responseHeaders && now - session.renewedAt >= day && canRenew(request)) {
    // Only the request winning the compare-and-set refreshes the browser cookie.
    if (await repo.renewSession(tokenHash, session.renewedAt, now, now + lifetime)) {
      responseHeaders.append("set-cookie", cookie(token));
    } else if (!await repo.resolveSession(tokenHash, now)) {
      throw new Unauthorized();
    }
  }
  return { identity: { userId: session.userId, username: session.username }, tokenHash };
}

export async function requireIdentity(
  request: Request, env: Env, responseHeaders?: Headers,
): Promise<Identity> {
  return (await requireSession(request, env, responseHeaders)).identity;
}

export async function revokeSession(request: Request, env: Env) {
  const token = readToken(request);
  if (token) await new AuthRepository(env.DB).revokeSession(await digest(token));
  return cookie("");
}
