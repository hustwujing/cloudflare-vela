/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env as bindings } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { PublicErrorSchema } from "../../src/contracts/errors";
import type { Env } from "../../src/auth/session";

const env = bindings as Env & { TEST_MIGRATIONS: D1Migration[] };
const origin = "https://vela.test";
const credentials = { username: "Alice", password: "a".repeat(12) };
const register = "/api/auth/register";
const login = "/api/auth/login";
const logout = "/api/auth/logout";
let ip: string;

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.exec("DELETE FROM users");
  ip = crypto.randomUUID();
});
afterEach(() => { vi.restoreAllMocks(); });

function post(path: string, body: unknown = credentials, cookie = "", from: string | null = origin) {
  return worker.fetch(new Request(origin + path, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip, cookie,
      ...(from ? { origin: from } : {}) },
    body: JSON.stringify(body),
  }), env);
}

function read(cookie = "", metadata: Record<string, string> = {}) {
  return worker.fetch(new Request(origin + "/api/session", { headers: { cookie, ...metadata } }), env);
}

async function error(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.has("set-cookie")).toBe(false);
  const parsed = PublicErrorSchema.parse(await response.json());
  expect(parsed.code).toBe(code);
  return parsed;
}

it.each(["ab", "x".repeat(65), "аlice", "Kelvin", "Ａbc", " alice", "_ab", "a/b", "abc\n"])
  ("rejects invalid and confusable usernames %# before normalizing", async username => {
    await error(await post(register, { ...credentials, username }), 400, "invalid_request");
  });

it.each([["A._", 12], ["9-" + "a".repeat(62), 256]] as const)
  ("accepts username and password boundaries %#", async (username, length) => {
    const response = await post(register, { username, password: "🔐".repeat(length) });
    expect(response.status).toBe(201);
    expect(response.headers.has("set-cookie")).toBe(false);
    expect((await post(login, { username, password: "🔐".repeat(length) })).status).toBe(200);
  });

it.each([11, 257])("rejects a password of %i Unicode code points", async length => {
  await error(await post(register, { ...credentials, password: "🔐".repeat(length) }),
    400, "invalid_request");
});

it("rejects malformed credentials and client-supplied owner fields", async () => {
  for (const body of [null, {}, { ...credentials, userId: "other" }]) {
    await error(await post(register, body), 400, "invalid_request");
  }
});

it("enforces case-insensitive uniqueness under concurrent registration", async () => {
  const replies = await Promise.all([
    post(register), post(register, { ...credentials, username: "ALICE" }),
  ]);
  expect(replies.map(r => r.status).sort()).toEqual([201, 409]);
  await error(replies.find(r => r.status === 409)!, 409, "username_taken");
});

it("makes unknown users and incorrect passwords indistinguishable", async () => {
  expect((await post(register)).status).toBe(201);
  const unknown = await post(login, { ...credentials, username: "Other" });
  const wrong = await post(login, { ...credentials, password: "b".repeat(12) });
  expect(await error(unknown, 401, "invalid_credentials"))
    .toEqual(await error(wrong, 401, "invalid_credentials"));
});

it.each([register, login, logout])("requires a matching Origin for %s", async path => {
  for (const from of [null, "null", origin + ".attack.test", "http://vela.test", origin + ":8080"]) {
    await error(await post(path, credentials, "", from), 403, "forbidden");
  }
});

it.each([[register, 50], [login, 100]] as const)("limits repeated %s attempts", async (path, limit) => {
  for (let i = 0; i < limit; i++) expect((await post(path, {})).status).toBe(400);
  await error(await post(path), 429, "rate_limited");
  ip = crypto.randomUUID();
  await error(await post(path, {}), 400, "invalid_request");
});

it("issues a protected cookie, authenticates only its owner and revokes it on logout", async () => {
  const logs = ["log", "debug", "info", "warn", "error"] as const;
  const spies = logs.map(method => vi.spyOn(console, method).mockImplementation(() => {}));
  await error(await read(), 401, "unauthorized");
  const created = await post(register);
  expect(created.status).toBe(201);
  const identity = { userId: expect.stringMatching(/^[\da-f-]{36}$/), username: "Alice" };
  const user = await created.json();
  expect(user).toEqual(identity);
  const signedIn = await post(login, { ...credentials, username: "aLiCe" });
  expect(signedIn.status).toBe(200);
  expect(signedIn.headers.get("cache-control")).toBe("no-store");
  expect(await signedIn.json()).toEqual(user);
  const setCookie = signedIn.headers.get("set-cookie") ?? "";
  for (const part of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Max-Age=604800"]) {
    expect(setCookie.split("; ").includes(part)).toBe(true);
  }
  const cookie = setCookie.split(";")[0];
  await error(await post(logout, {}, cookie, "https://other.test"), 403, "forbidden");
  const session = await read(cookie);
  expect(session.status).toBe(200);
  expect(await session.json()).toEqual(user);
  const signedOut = await post(logout, {}, cookie);
  expect(signedOut.status).toBe(204);
  expect(signedOut.headers.get("set-cookie")?.includes("Max-Age=0")).toBe(true);
  await error(await read(cookie), 401, "unauthorized");
  expect(spies.every(spy => spy.mock.calls.length === 0)).toBe(true);
});

it("rejects malformed, non-JSON, and excessive credential bodies without leaking details", async () => {
  for (const [type, body] of [
    ["application/json", "{"],
    ["text/plain", JSON.stringify(credentials)],
    ["application/json", " ".repeat(8192) + JSON.stringify(credentials)],
  ]) {
    const response = await worker.fetch(new Request(origin + register, {
      method: "POST", headers: { "content-type": type, origin, "cf-connecting-ip": ip }, body,
    }), env);
    await error(response, 400, "invalid_request");
  }
});

it("returns fixed errors when an auth binding fails", async () => {
  const failing = { ...env, LOGIN_LIMIT: { async limit() { throw new Error("private failure"); } } };
  const response = await worker.fetch(new Request(origin + login, {
    method: "POST", headers: { "content-type": "application/json", origin },
    body: JSON.stringify(credentials),
  }), failing);
  await error(response, 500, "internal_error");
});

it("keeps foreign session reads from renewing before the next same-origin GET", async () => {
  const start = 1_800_000_000_000;
  const day = 86_400_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  expect((await post(register)).status).toBe(201);
  const signedIn = await post(login);
  expect(signedIn.status).toBe(200);
  const cookie = signedIn.headers.get("set-cookie")!.split(";")[0];
  const timestamps = () => env.DB.prepare("SELECT renewed_at, expires_at FROM login_sessions").first();
  const initial = { renewed_at: start, expires_at: start + 7 * day };
  expect(await timestamps()).toEqual(initial);

  clock.mockReturnValue(start + day);
  const foreign: Record<string, string>[] = [
    { origin: "https://other.test" },
    { origin: "null" },
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
    { origin, "sec-fetch-site": "same-site" },
    { referer: "https://sibling.vela.test/page" },
  ];
  for (const metadata of foreign) {
    expect((await read(cookie, metadata)).headers.has("set-cookie")).toBe(false);
    expect(await timestamps()).toEqual(initial);
  }

  const normal = await read(cookie, { "sec-fetch-site": "same-origin" });
  expect(normal.status).toBe(200);
  expect(normal.headers.getSetCookie().length).toBe(1);
  clock.mockReturnValue(start + day + 1);
  expect((await read(cookie, { origin })).headers.has("set-cookie")).toBe(false);
  expect(await timestamps()).toEqual({ renewed_at: start + day, expires_at: start + 8 * day });
});
