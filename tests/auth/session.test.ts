/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env as bindings } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { createSession, requireIdentity, type Env } from "../../src/auth/session";

const env = bindings as Env & { TEST_MIGRATIONS: D1Migration[] };
const day = 86_400_000;
const start = 1_800_000_000_000;
const userId = crypto.randomUUID();
const clock = () => vi.spyOn(Date, "now").mockReturnValue(start);

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.exec("DELETE FROM users");
  await env.DB.prepare(`INSERT INTO users
    (user_id, username, normalized_name, version, iterations, salt, hash)
    VALUES (?, 'Alice', 'alice', 'fixture', 0, '', '')`).bind(userId).run();
});
afterEach(() => { vi.restoreAllMocks(); });

function request(cookie: string) {
  return new Request("https://vela.test/api/session?userId=other", {
    headers: { cookie, "x-user-id": "other" },
  });
}

it("stores only a SHA-256 digest of each random 32-byte cookie token", async () => {
  clock();
  const cookie = await createSession(userId, env);
  const pair = cookie.split(";")[0];
  const token = pair.split("=")[1];
  expect(/^[a-f0-9]{64}$/.test(token)).toBe(true);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const hash = [...new Uint8Array(digest)].map(n => n.toString(16).padStart(2, "0")).join("");
  const row = await env.DB.prepare("SELECT * FROM login_sessions").first();
  expect(row?.token_hash === hash).toBe(true);
  expect(JSON.stringify(row).includes(token)).toBe(false);
  expect(row?.expires_at).toBe(start + 7 * day);
  expect((await createSession(userId, env)).startsWith(pair)).toBe(false);
  expect(await requireIdentity(request("other=value; " + pair), env))
    .toEqual({ userId, username: "Alice" });
});

it("renews both the browser and D1 expiry at most once a day even for parallel reads", async () => {
  const now = clock();
  const cookie = (await createSession(userId, env)).split(";")[0];
  const read = () => worker.fetch(request(cookie), env);
  now.mockReturnValue(start + day - 1);
  expect((await read()).headers.has("set-cookie")).toBe(false);
  now.mockReturnValue(start + day);
  const responses = await Promise.all([read(), read()]);
  expect(responses.map(response => response.status)).toEqual([200, 200]);
  const renewed = responses.flatMap(response => response.headers.getSetCookie());
  expect(renewed.length).toBe(1);
  expect(renewed[0].startsWith(cookie + ";")).toBe(true);
  expect(renewed[0].includes("Max-Age=604800")).toBe(true);
  now.mockReturnValue(start + 2 * day - 1);
  expect((await read()).headers.has("set-cookie")).toBe(false);
  const expiry = await env.DB.prepare("SELECT expires_at FROM login_sessions").first("expires_at");
  expect(expiry).toBe(start + 8 * day);
  now.mockReturnValue(start + 7 * day);
  expect((await read()).status).toBe(200);
});

it("rejects expiry at the boundary before cleanup and deletes only expired rows on schedule", async () => {
  const now = clock();
  const cookie = (await createSession(userId, env)).split(";")[0];
  now.mockReturnValue(start + 7 * day);
  const active = (await createSession(userId, env)).split(";")[0];
  const count = () => env.DB.prepare("SELECT count(*) AS n FROM login_sessions").first("n");
  expect((await worker.fetch(request(cookie), env)).status).toBe(401);
  expect(await count()).toBe(2);
  await worker.scheduled({ scheduledTime: Date.now() } as ScheduledController, env);
  expect(await count()).toBe(1);
  expect((await worker.fetch(request(active), env)).status).toBe(200);
});

it("rejects malformed or ambiguous cookies and revokes only the signed-out browser", async () => {
  const first = (await createSession(userId, env)).split(";")[0];
  const second = (await createSession(userId, env)).split(";")[0];
  for (const cookie of [first + "!", first + "; " + second, "prefix" + first]) {
    expect((await worker.fetch(request(cookie), env)).status).toBe(401);
  }
  const signOut = new Request("https://vela.test/api/auth/logout", {
    method: "POST", headers: { cookie: first, origin: "https://vela.test" },
  });
  expect((await worker.fetch(signOut, env)).status).toBe(204);
  expect((await worker.fetch(request(first), env)).status).toBe(401);
  expect((await worker.fetch(request(second), env)).status).toBe(200);
});
