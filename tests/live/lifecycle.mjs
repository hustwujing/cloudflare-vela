import { chromium, expect } from "@playwright/test";
import { origin } from "./parallel.mjs";
import { randomUUID as id, randomBytes, createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const check = (ok, msg) => {
  if (!ok) throw Error("verify:" + msg);
};
const sha = (b) => createHash("sha256").update(b).digest("hex");
const uuid = (v) =>
  typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][0-9a-f]{3}-[a-f0-9]{12}$/.test(v);
const marker = () => randomBytes(4).toString("hex").toUpperCase();

const wait = async (name, fn, timeout = 85000) => {
  const end = Date.now() + timeout;
  do {
    const result = await fn();
    if (result) return result;
    await sleep(1300);
  } while (Date.now() < end);
  throw Error("verify:timeout " + name);
};

// Artifacts belong to a logical turn. Every message row in that turn can repeat the same list.
export function userArtifacts(rows) {
  return rows.filter((m) => m.role === "user").flatMap((m) => m.artifacts);
}
export const names = [
  "file-validation",
  "paused-queue",
  "active-cancel",
  "bulk-stop",
  "approval-denied",
  "snapshot-write",
  "steering",
];
export async function verify(code, unused, note, save, selected = names) {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  page.setDefaultTimeout(25000);
  const owned = new Set(),
    open = new Set(),
    refs = [],
    usage = {},
    captures = [];
  let calls = 0,
    logged = false,
    stage = "access",
    socketOpened = false;
  const start = (s) => {
    stage = s;
    note({ stage });
  };
  const button = (name) => page.getByRole("button", { name, exact: true });
  // Fail closed on cross-origin redirects and never send the gate or test data off site.
  await page.route("**/*", (route) => {
    const u = new URL(route.request().url());
    if (u.origin !== origin || u.username || u.password) return route.abort();
    return route.continue();
  });
  page.on("websocket", (socket) => {
    if (socket.url().startsWith("wss://vela-trial.example.invalid/api/threads/")) socketOpened = true;
  });
  const api = async (path, body, expect = 200, key = id(), options = {}) => {
    check(
      page.url().startsWith(origin + "/") && path.startsWith("/api/") && !path.includes(".."),
      "request scope",
    );
    const reply = await page.evaluate(
      async ({ url, body, key, options }) => {
        const headers = {
          "Idempotency-Key": key,
          "content-type": "application/json",
          ...options.headers,
        };
        const res = await fetch(url, {
          method: options.method || (body === undefined ? "GET" : "POST"),
          headers,
          redirect: "error",
          body: options.raw ? body : JSON.stringify(body),
          signal: AbortSignal.timeout(15000),
        });
        const value = await res.text();
        return { status: res.status, value };
      },
      { url: path, body, key, options },
    );
    check(
      reply.status === expect,
      stage +
        " " +
        path.split("/").at(-1).replace(/.*-.*/, "resource") +
        " HTTP " +
        reply.status +
        " expected " +
        expect,
    );
    return expect >= 400 || !reply.value ? null : options.text ? reply.value : JSON.parse(reply.value);
  };
  const workspace = async (tag) => {
    check(calls < 18, "case budget");
    const t = await api("/api/threads", {}, 201);
    check(uuid(t.threadId) && !t.activeTurnId && !owned.has(t.threadId), "new thread");
    owned.add(t.threadId);
    const base = "/api/threads/" + t.threadId;
    const info = () => api(base);
    const history = async () => (await api(base + "/messages")).messages;
    const control = (action, expect = 200, key) => api(base + "/control", action, expect, key);
    const execution = async (turnId) => {
      check(uuid(turnId), "invalid turn");
      const v = await api(base + "/turns/" + turnId + "/execution");
      check(
        v.turnId === turnId && v.threadId === t.threadId && !v.truncated && !v.nextCursor,
        "execution scope",
      );
      check(
        v.rounds.length < 6 && v.rounds.length === v.usage.requests && !v.versions.length,
        "execution count",
      );
      check(
        v.rounds.every(
          (r, i) =>
            r.index === i + 1 &&
            r.model === "gpt-oss-20b" &&
            r.simulated === false &&
            r.transport === "native",
        ),
        "live rounds",
      );
      return v;
    };
    const submit = async (text, key = id()) => {
      check(calls < 18, "case budget");
      open.add(base);
      const v = await api(base + "/turns", { text }, 201, key);
      check(uuid(v.turnId) && v.generation === 1, "turn receipt");
      refs.push({ tag, threadId: t.threadId, turnId: v.turnId });
      await save({ refs, usage, captures });
      return v;
    };
    const gate = (name) =>
      wait("owner-decision", async () => {
        const state = await control();
        if (!state.cards.length) {
          check(!(await info()).idle, "expected a pending decision");
          return;
        }
        const card = state.cards[0];
        check(
          state.cards.length === 1 &&
            !card.node &&
            card.status === "pending" &&
            uuid(card.id) &&
            card.request.name === name &&
            card.expiresAt > Date.now() + 5000,
          "decision",
        );
        return card;
      });
    const idle = async (status) => {
      const t = await wait("idle", async () => {
        const s = await info();
        const c = await control();
        check(!c.cards.length, "unexpected card");
        return s.idle && !s.activeTurnId && s;
      });
      open.delete(base);
      if (status) check(t.status === status, "end status");
      return t;
    };
    const account = async (turnId, status, expected) => {
      const v = await execution(turnId);
      const u = await api(base + "/turns/" + turnId + "/usage");
      check(JSON.stringify(u) === JSON.stringify(v.usage), "usage drift");
      check(
        v.rounds.every(
          (r) => r.settlement === "verified" && r.status === "completed" && r.adapter === "accepted",
        ),
        "provider settlement",
      );
      const totals = { requests: v.rounds.length, consumed: 0, microUsd: 0 };
      for (const r of v.rounds) {
        const tokens = r.ordinary + Math.ceil(r.cached / 10) + Math.ceil((r.cacheWrite * 5) / 4) + r.output;
        check(tokens === r.weighted, "weighted");
        totals.consumed += tokens;
        totals.microUsd += r.microUsd;
      }
      check(
        !u.pending && !u.estimated && !u.heldMicroUsd && Object.keys(totals).every((k) => totals[k] === u[k]),
        "reconciled",
      );
      const user = (await history()).find((m) => m.turnId === turnId && m.role === "user");
      check(user?.status === status, "message state");
      if (expected)
        check(JSON.stringify(expected) === JSON.stringify(v.rounds.map((r) => r.action)), "action sequence");
      if (!usage[turnId]) calls += u.requests;
      usage[turnId] = totals;
      captures.push({ threadId: t.threadId, turnId, view: { rounds: v.rounds } });
      await save({ refs, usage, captures });
      note({ tag, status, ...totals, actions: v.rounds.map((r) => r.action) });
      return v;
    };
    check((await history()).length === 0, "scope");
    return {
      base,
      info,
      history,
      control,
      execution,
      submit,
      gate,
      idle,
      account,
    };
  };
  const cancel = (turn, g = turn.generation, status = 200) =>
    api("/api/turns/" + turn.turnId + "/cancel", { generation: g }, status);
  const answerPrompt = (s) =>
    "Use ask_user once with these exact arguments: " +
    JSON.stringify({ question: s, choices: [] }) +
    ". A required answer is missing. After the answer repeat it without tools, delegation or files.";
  const ask = async (t, question) => {
    const turn = await t.submit(answerPrompt(question));
    const card = await t.gate("ask_user");
    check(
      card.request.arguments.question === question && !card.request.arguments.choices.length,
      "question mismatch",
    );
    return { turn, card };
  };
  try {
    await page.goto(origin + "/tasks", { waitUntil: "domcontentloaded" });
    check(page.url() === origin + "/tasks", "gate origin");
    await page.getByLabel("测试访问码").fill(code);
    await button("进入").click();
    await button("注册").click();
    const username = "qa-" + id();
    await page.getByLabel("用户名").fill(username);
    await page.getByLabel("密码").fill(id());
    await button("注册").click();
    logged = true;
    await button("提交任务").waitFor();
    check(
      (await api("/api/session")).username === username &&
        !(await api("/api/threads")).threads.length &&
        !(await api("/api/tasks")).tasks.length,
      "fresh account",
    );
    const config = await api("/api/config");
    check(config.model === "gpt-oss-20b" && !config.demo, "model");
    note({ registered: true, hosted: true });
    if (selected.includes("file-validation")) {
      start("file-validation");
      const t = await workspace("files"),
        path = t.base + "/files";
      await api(path, { name: "../bad", size: 4 }, 400);
      const file = await api(path, { name: "tiny.csv", size: 4 }, 201);
      check(uuid(file.id), "upload identity");
      const f = path + "/" + file.id;
      const part = (data, digest, status) =>
        api(f + "/parts/1", data, status, id(), {
          raw: true,
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream", "X-Content-SHA256": digest },
        });
      await part("test", sha("fail"), 400);
      await api(f + "/complete", {}, 400);
      await part("test", sha("test"), 200);
      await part("test", sha("test"), 200);
      await part("fail", sha("fail"), 409);
      const completed = await api(f + "/complete", {});
      check(completed.status === "ready" && completed.id === file.id, "complete");
      const range = (r, s) => api(f + "/content", undefined, s, id(), { headers: { range: r }, text: true });
      check((await range("bytes=1-2", 206)) === "es", "partial bytes");
      await range("bytes=9-12", 416);
      await api(f, undefined, 204, id(), { method: "DELETE" });
      await api(f + "/content", undefined, 404);
      note({ stage, invalidDigest: 400, conflict: 409, validRange: 206, invalidRange: 416, deleted: 404 });
    }
    if (selected.includes("paused-queue")) {
      start("paused-queue");
      const t = await workspace("held");
      const k = id(),
        body = { action: "pause" };
      const first = await t.control(body, 200, k);
      check(
        first.phase === "paused" && (await t.control(body, 200, k)).epoch === first.epoch,
        "pause replay",
      );
      await t.control({ action: "resume" }, 409, k);
      await t.control({ action: "steer", targetTurnId: id(), text: "stale" }, 409);
      const qk = id(),
        q = { action: "queue", text: "Queued " + marker() };
      const {
        inbox: [queued],
      } = await t.control(q, 200, qk);
      check(queued.status === "queued" && uuid(queued.id), "queue only");
      await wait("projection", () => api(t.base + "/turns/" + queued.id + "/usage"), 15000);
      check((await t.control(q, 200, qk)).inbox.length === 1, "queue replay");
      await t.control({ ...q, text: "different" }, 409, qk);
      const m = (await t.history()).find((x) => x.turnId === queued.id);
      check(m?.status === "queued", "pending history");
      await cancel(m, 2, 409);
      check((await cancel(m)).status === "cancelled", "cancel before start");
      check((await cancel(m)).status === "cancelled", "cancel replay");
      await t.account(m.turnId, "cancelled", []);
      await t.control({ action: "resume" });
      await t.idle();
      note({
        stage,
        replayed: true,
        cancelled: true,
        wrongTarget: 409,
        wrongGeneration: 409,
      });
    }
    if (selected.includes("active-cancel")) {
      start("active-cancel");
      const t = await workspace("cancel");
      const { turn, card } = await ask(t, "What is the value of " + marker() + "?");
      const body = { action: "answer", id: card.id, text: "unused" };
      await t.control({ action: "steer", targetTurnId: id(), text: "stale" }, 409);
      await t.control({ action: "approve", id: card.id }, 409);
      check(["cancelling", "cancelled"].includes((await cancel(turn)).status), "cancel while waiting");
      await wait("cancel completion", async () => (await t.info()).idle);
      await t.control(body, 409);
      const v = await t.account(turn.turnId, "cancelled", ["ask_user"]);
      check(
        !v.nodes.some((node) => node.waits.some((w) => w.status === "answered" || w.status === "consumed")),
        "late reply",
      );
      open.delete(t.base);
      note({ stage, staleAnswer: 409, revoked: true });
    }
    if (selected.includes("bulk-stop")) {
      start("bulk-stop");
      const t = await workspace("stop");
      const { turn, card } = await ask(t, "What is the value of " + marker() + "?");
      const ids = [];
      for (let i = 0; i < 2; i++) {
        const state = await t.control({
          action: "queue",
          text: "Queued " + marker(),
        });
        const entry = state.inbox.at(-1);
        check(uuid(entry.id) && entry.status === "queued", "queue behind primary");
        ids.push(entry.id);
      }
      const k = id();
      await t.control({ action: "stop" }, 200, k);
      const stopped = await wait("stop all", async () => {
        const c = await t.control();
        return c.phase === "stopped" && c;
      });
      await t.control({ action: "queue", text: "rejected" }, 409);
      await t.control({ action: "answer", id: card.id, text: "late" }, 409);
      check((await t.control({ action: "stop" }, 200, k)).epoch === stopped.epoch, "stop replay");
      await t.control({ action: "resume" });
      await t.idle();
      await t.account(turn.turnId, "cancelled", ["ask_user"]);
      for (const child of ids) await t.account(child, "cancelled", []);
      check((await t.history()).filter((m) => m.role === "user").length === 3, "no restart");
      note({ stage, stopped: 3, noAutomaticResume: true });
    }
    if (selected.includes("approval-denied")) {
      start("approval-denied");
      const t = await workspace("deny");
      const turn = await t.submit(
        'Use run_shell once with exact arguments {"command":"pwd"}. If approval is denied, reply only DENIED. Do not use other tools or try again.',
      );
      const card = await t.gate("run_shell");
      check(card.request.arguments.command === "pwd", "unexpected command");
      const decision = { action: "deny", id: card.id };
      const key = id();
      await t.control(decision, 200, key);
      await t.control(decision, 200, key);
      await t.control({ action: "answer", id: card.id, text: "unused" }, 409, key);
      await t.idle("succeeded");
      const v = await t.account(turn.turnId, "succeeded", ["run_shell", "message"]);
      const waits = v.nodes.flatMap((n) => n.waits);
      check(waits.length === 1 && waits[0].status === "denied", "denied");
      check((await t.history()).at(-1).text.includes("DENIED"), "denial evidence");
      note({ stage, denied: true, duplicateKeyConflict: 409 });
    }
    if (selected.includes("steering")) {
      start("steering");
      const t = await workspace("steer");
      const { turn, card } = await ask(t, "Which code is missing for " + marker() + "?");
      const markers = ["ONE" + marker(), "TWO" + marker()];
      const ids = [];
      for (const value of markers) {
        const key = id(),
          body = {
            action: "steer",
            targetTurnId: turn.turnId,
            text:
              "Additional instruction. Include the token " +
              value +
              " in your reply, exactly once. Do not use any tools.",
          };
        const sent = await t.control(body, 200, key);
        const receipt = sent.inbox.at(-1);
        check(receipt?.kind === "steer" && uuid(receipt.id) && !ids.includes(receipt.id), "steer receipt");
        ids.push(receipt.id);
        const repeat = await t.control(body, 200, key);
        check(repeat.inbox.length === ids.length && repeat.inbox.at(-1)?.id === receipt.id, "steer replay");
      }
      await t.control({ action: "answer", id: card.id, text: "ANSWER" + marker() });
      await t.idle("succeeded");
      const end = await t.control();
      const rows = await t.history();
      check(end.inbox.length === 2 && ids.every((v, i) => end.inbox[i].id === v), "steer order");
      const statuses = end.inbox.map((i) => i.status);
      check(
        statuses.every((s) => ["applied", "delivered"].includes(s)),
        "delivery unknown",
      );
      check(rows.filter((m) => m.role === "user").length === 3, "steer count");
      const root = await t.account(turn.turnId, "succeeded");
      check(root.rounds.filter((r) => r.action === "ask_user").length === 1, "one question");
      for (const [i, key] of ids.entries()) {
        const receipt = rows.find((m) => m.role === "user" && m.turnId === key);
        check(receipt?.text.includes(markers[i]), "wrong steer");
        if (statuses[i] === "applied") {
          const v = await t.execution(key);
          check(
            v.rounds.length === 0 && v.nodes.some((n) => n.live && n.delivery === "applied"),
            "retired fallback",
          );
        } else {
          await t.account(key, "succeeded");
        }
      }
      const replyIncludes = markers.map((s) =>
        rows.some((m) => m.role === "assistant" && m.text.includes(s)),
      );
      note({ stage, statuses, replyIncludes });
      check(replyIncludes.every(Boolean), "missing appended instruction in reply");
    }
    if (selected.includes("snapshot-write")) {
      start("snapshot-write");
      const t = await workspace("restore");
      const value = "LIVE" + marker();
      const name = "proof.txt";
      const text =
        "Call write_output exactly once with these JSON arguments " +
        JSON.stringify({ filename: name, text: value }) +
        ". No other tools or delegation.";
      const key = id(),
        turn = await t.submit(text, key);
      const replay = await api(t.base + "/turns", { text }, 201, key);
      check(turn.turnId === replay.turnId, "turn replay");
      await api(t.base + "/turns", { text: "different" }, 409, key);
      await t.idle("succeeded");
      await t.account(turn.turnId, "succeeded", ["write_output"]);
      const files = userArtifacts(await t.history());
      check(files.length === 1 && files[0].name === name && files[0].sha256 === sha(value), "manifest");
      check(/^[\w.-]+$/.test(files[0].artifactId), "artifact path");
      const path = "/api/artifacts/" + files[0].artifactId;
      check((await api(path, undefined, 200, id(), { text: true })) === value, "first bytes");
      await page.goto(origin + t.base.slice(4), {
        waitUntil: "domcontentloaded",
      });
      await page.getByText("已连接", { exact: true }).waitFor();
      check(socketOpened, "websocket");
      start("snapshot-read");
      const restore = await t.submit(
        "Use read_file exactly once with path outputs/proof.txt. Reply only with the entire contents without modifying the file. No other tools or delegation.",
      );
      await t.idle("succeeded");
      await t.account(restore.turnId, "succeeded", ["read_file", "message"]);
      const history = await t.history();
      check(history.at(-1).text.trim() === value && userArtifacts(history).length === 1, "snapshot proof");
      check((await api(path, undefined, 200, id(), { text: true })) === value, "restored bytes");
      start("snapshot-reload");
      await page.reload();
      await page.getByText("已连接", { exact: true }).waitFor();
      await button("查看任务 2 的运行图").click();
      const modal = page.getByRole("dialog", { name: "运行图" });
      await modal.getByRole("button", { name: /全部调用.*2 轮/ }).click();
      await expect(modal.getByRole("region", { name: "全部调用" }).locator(".run-call")).toHaveCount(2);
      await page.keyboard.press("Escape");
      note({
        stage,
        restored: true,
        replay: true,
        exactDownload: true,
        websocket: true,
        reload: true,
      });
    }
  } catch (error) {
    note({ failedStep: stage });
    throw error;
  } finally {
    try {
      for (const base of open) {
        try {
          check(owned.has(base.split("/").at(-1)), "cleanup scope");
          const c = await api(base + "/control");
          if (!["stopped", "stopping"].includes(c.phase)) await api(base + "/control", { action: "stop" });
          await wait("cleanup", async () => (await api(base + "/control")).phase === "stopped", 40000);
          note({ cancelledDuringCleanup: true });
        } catch {
          note({ cleanupPending: true });
        }
      }
      if (logged) {
        await api("/api/auth/logout", {}, 204);
        await api("/api/session", undefined, 401);
        note({ revoked: 1 });
      }
    } finally {
      await browser.close();
    }
  }
  note({ ok: true, calls });
}
