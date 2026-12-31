import { randomUUID } from "node:crypto";
import { ORIGIN, MODEL, gateHop, uuid, oneShot, sameOrigin } from "./guards.mjs";

// Only constant labels and HTTP statuses are safe to send to the reporter.
export class Failure extends Error {}
export function check(ok, label) {
  if (!ok) throw new Failure(label);
}

export const button = (scope, name) => scope.getByRole("button", { name, exact: true });
export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// CDP intercepts every hop, including redirects. Only continue real browser
// requests. No route fulfillment, network substitution, saved cookies or traces.
export async function session(browser, gate) {
  const context = await browser.newContext({
    viewport: { width: 1512, height: 950 },
    serviceWorkers: "block",
    acceptDownloads: false,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const cdp = await context.newCDPSession(page);
  const owned = new Set();
  let launch,
    ticket,
    unlockId,
    gateOpen = false,
    blocked = false;
  cdp.on("Fetch.requestPaused", async ({ requestId, request, redirectedRequestId }) => {
    let allow = false;
    try {
      const { method, url, headers, postData } = request;
      const target = new URL(url);
      const path = target.pathname;
      if (gateHop(request, redirectedRequestId, unlockId)) {
        unlockId = undefined;
        allow = true;
      } else if (sameOrigin(url, !!redirectedRequestId)) {
        if (
          gateOpen &&
          method === "POST" &&
          url === ORIGIN + "/internal/unlock?task=" &&
          postData === "code=" + gate
        ) {
          gateOpen = false;
          unlockId = requestId;
          allow = true;
        }
        if (method === "GET" || method === "HEAD") allow = true;
        if (method === "POST" && !target.search) {
          const key = Object.entries(headers).find(([k]) => k.toLowerCase() === "idempotency-key")?.[1];
          const body = JSON.parse(postData);
          const read = /^\/api\/threads\/([\w-]+)\/lifecycle$/.exec(path);
          const background =
            path === "/api/threads/status" &&
            Array.isArray(body.threadIds) &&
            body.threadIds.every((id) => owned.has(id));
          allow =
            background ||
            (read && owned.has(read[1]) && body.action === "read") ||
            ticket?.consume(path, body, key);
        }
        if (!allow && launch && !blocked && !target.search && ["POST", "PUT"].includes(method))
          allow = await launch.consume(request, owned);
      }
    } catch {
      /* Unexpected request shapes stay blocked. */
    }
    if (!allow) blocked = true;
    await cdp
      .send(
        allow ? "Fetch.continueRequest" : "Fetch.failRequest",
        allow ? { requestId } : { requestId, errorReason: "BlockedByClient" },
      )
      .catch(() => {});
  });
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });

  async function read(path, status = 200) {
    check(path.startsWith("/api/") && !path.includes(".."), "read-path");
    const result = await page.evaluate(async (path) => {
      const r = await fetch(path, {
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(18000),
      });
      return {
        status: r.status,
        noStore: r.headers.get("cache-control") === "no-store",
        body: r.ok ? await r.json() : null,
      };
    }, path);
    check(result.status === status, "read-http-" + result.status);
    if (path.endsWith("/execution")) check(result.noStore, "execution-cache");
    return result.body;
  }

  // An armed ticket is consumed before transmission and never replayed,
  // including when the response is missing. Cleanup uses a separate stop.
  async function mutation(path, body, operation) {
    check(!ticket && (!blocked || body.action === "stop" || path === "/api/auth/logout"), "write-scope");
    const pending = oneShot(path, body);
    ticket = pending;
    try {
      const response = await operation();
      check(pending.consumed, "missing-write");
      return response;
    } finally {
      ticket = undefined;
    }
  }
  async function post(path, body, expected = 200) {
    return mutation(path, body, async () => {
      const result = await page.evaluate(
        async ({ path, body }) => {
          const r = await fetch(path, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(18000),
            headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
            body: JSON.stringify(body),
          });
          return {
            status: r.status,
            data:
              r.ok && (path === "/api/threads" || path === "/api/tasks" || path.endsWith("/submit"))
                ? await r.json()
                : null,
          };
        },
        { path, body },
      );
      check(result.status === expected, "post-http-" + result.status);
      return result.data;
    });
  }
  async function click(path, body, trigger, expected = 200) {
    return mutation(path, body, async () => {
      const [res] = await Promise.all([
        page.waitForResponse((r) => r.url() === ORIGIN + path && r.request().method() === "POST"),
        trigger(),
      ]);
      check(res.status() === expected, "ui-http-" + res.status());
      return path.endsWith("/turns") ? await res.json() : undefined;
    });
  }
  async function close() {
    try {
      await post("/api/auth/logout", {}, 204);
      await read("/api/session", 401);
    } finally {
      await context.close();
    }
  }
  try {
    const entry = await page.goto(ORIGIN + "/tasks", { waitUntil: "domcontentloaded" });
    check(entry?.status() === 200 && page.url() === ORIGIN + "/tasks", "wrong-host");
    await page.getByLabel("测试访问码").waitFor();
    gateOpen = true;
    await page.getByLabel("测试访问码").fill(gate);
    await button(page, "进入").click();
    await button(page, "注册").waitFor();
    check(!gateOpen && !unlockId && !blocked && page.url() === ORIGIN + "/tasks", "gate-return");
    const config = await read("/api/config");
    check(config.model === MODEL && config.demo === false, "wrong-model");
    const creds = { username: "dag-" + randomUUID(), password: randomUUID() };
    await post("/api/auth/register", creds, 201);
    await post("/api/auth/login", creds);
    check((await read("/api/session")).username === creds.username, "fresh-login");
    check(
      !(await read("/api/threads")).threads.length && !(await read("/api/tasks")).tasks.length,
      "fresh-account",
    );
  } catch (e) {
    await close().catch(() => {});
    throw e;
  }

  async function create() {
    const { threadId } = await post("/api/threads", {}, 201);
    check(uuid(threadId) && threadId[14] === "4" && !owned.has(threadId), "new-chat");
    const base = "/api/threads/" + threadId;
    const meta = await read(base);
    check(
      meta.threadId === threadId &&
        meta.kind === "chat" &&
        meta.idle &&
        !meta.turnId &&
        !(await read(base + "/messages")).messages.length,
      "empty-chat",
    );
    owned.add(threadId);
    const connected = page
      .waitForEvent("websocket", {
        predicate: (s) => s.url() === ORIGIN.replace("https:", "wss:") + base + "/events",
      })
      .then(
        () => true,
        () => false,
      );
    await page.goto(ORIGIN + "/threads/" + threadId, { waitUntil: "domcontentloaded" });
    await page.getByText("已连接", { exact: true }).first().waitFor();
    check(await connected, "scoped-websocket");
    return { threadId, base };
  }
  return {
    page,
    create,
    async newTask(title) {
      const t = await post("/api/tasks", { title }, 201);
      check(
        uuid(t.threadId) &&
          t.threadId[14] === "8" &&
          !owned.has(t.threadId) &&
          t.title === title &&
          t.status === "draft",
        "task-draft",
      );
      owned.add(t.threadId);
      return { threadId: t.threadId, base: "/api/threads/" + t.threadId };
    },
    async launchHome(guard, trigger) {
      check(!ticket && !blocked && !launch, "home-scope");
      launch = guard;
      try {
        await trigger();
        await page.waitForURL((url) => url.origin === ORIGIN && url.pathname === "/threads/" + guard.thread, {
          timeout: 65000,
        });
        const receipt = await guard.receipt();
        check(!blocked && uuid(receipt?.turnId), "one-click-receipt");
        return receipt.turnId;
      } finally {
        launch = undefined;
      }
    },
    read,
    post,
    click,
    close,
    assertSafe: () => check(!blocked, "unexpected-request"),
    async stop(threadId) {
      check(owned.has(threadId), "not-created-here");
      const base = "/api/threads/" + threadId;
      const meta = await read(base);
      // A timed-out create can still arrive after an empty metadata read.
      // In that case fence the new chat even if it has no visible turn yet.
      if (meta.idle && meta.turnId) return;
      const c = await read(base + "/control");
      if (!["stopping", "stopped"].includes(c.phase)) await post(base + "/control", { action: "stop" });
      for (let i = 0; i < 30; i++) {
        const current = await read(base);
        if (current.idle) return;
        await wait(1000);
      }
      throw new Failure("stop-not-confirmed");
    },
  };
}
