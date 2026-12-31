import assert from "node:assert/strict";
import { test } from "node:test";
import { runCanary } from "../../scripts/canary-flow.mjs";
import { runDagCanary } from "../../scripts/dag-canary.mjs";

// Only the remote HTTP boundary is simulated. No Workers AI or real credentials.
function fixture(mode) {
  const notes = [];
  const calls = [];
  const turn = {turnId: crypto.randomUUID(), generation: 1};
  const threadId = crypto.randomUUID();
  const base = "/api/threads/" + threadId;
  const cancel = "/api/turns/" + turn.turnId + "/cancel";
  const logout = "/api/auth/logout";
  const submit = base + "/turns";
  const lost = new Error("response lost");
  let userMessage;
  async function send(url, init) {
    const path = new URL(url).pathname;
    calls.push({path, headers: init.headers, body: init.body, notes: notes.slice()});
    if (path === "/internal/unlock")
      return new Response(null, {status:303, headers:{"set-cookie":"access=test"}});
    if (path === "/api/config") return Response.json({model:"gpt-oss-20b"});
    if (path === "/api/auth/register") return Response.json({}, {status:201});
    if (path === "/api/auth/login")
      return Response.json({}, {headers:{"set-cookie":"session=test"}});
    if (path === "/api/threads") return Response.json({threadId}, {status:201});
    if (path === submit) {
      if (mode === "uncommitted") throw lost;
      userMessage = {...turn, role:"user", text:JSON.parse(init.body).text};
      if (mode === "committed") throw lost;
      if (mode === "partial") return Response.json({turnId:turn.turnId}, {status:201});
      return Response.json(turn, {status:201});
    }
    if (path === base + "/messages") return Response.json({messages:userMessage ? [userMessage] : []});
    if (path === base + "/dags") throw lost;
    if (path === cancel) return Response.json({}, {status:mode === "cleanup-error" ? 503 : 200});
    if (path === logout) return new Response(null, {status:mode === "cleanup-error" ? 503 : 204});
    throw Error("unexpected request");
  }
  const run = () => runDagCanary("test", send, note => notes.push(note));
  return {run, calls, notes, threadId, turn, lost, submit, cancel, logout};
}

test("lost create response recovers the committed owner turn and cancels without a second submission", async () => {
  const f = fixture("committed");
  await assert.rejects(f.run(), error => error === f.lost);
  const submissions = f.calls.filter(c => c.path === f.submit);
  assert.equal(submissions.length, 1);
  const [request] = submissions;
  assert.ok(request.notes.some(n => n.threadId === f.threadId && n.requestKey &&
    n.requestKey === request.headers["idempotency-key"]));
  assert.deepEqual(f.calls.slice(-2).map(c => c.path), [f.cancel, f.logout]);
  assert.deepEqual(JSON.parse(f.calls.at(-2).body), {generation:f.turn.generation});
});

test("an uncommitted timeout never triggers a new paid turn", async () => {
  const f = fixture("uncommitted");
  await assert.rejects(f.run(), error => error === f.lost);
  assert.equal(f.calls.filter(c => c.path === f.submit).length, 1);
  assert.ok(!f.calls.some(c => c.path === f.cancel));
  assert.equal(f.calls.at(-1).path, f.logout);
});

test("failed cancellation and logout cannot replace the original error", async () => {
  const f = fixture("cleanup-error");
  await assert.rejects(f.run(), error => error === f.lost);
  assert.deepEqual(f.calls.slice(-2).map(c => c.path), [f.cancel, f.logout]);
  assert.deepEqual(f.notes.filter(n => n.cleanupFailed).map(n => n.cleanupFailed), ["cancel", "logout"]);
});

test("a partial receipt recovers the missing generation before cancellation", async () => {
  const f = fixture("partial");
  await assert.rejects(f.run(), /missing turn receipt/);
  assert.deepEqual(f.calls.slice(-2).map(c => c.path), [f.cancel, f.logout]);
  assert.deepEqual(JSON.parse(f.calls.at(-2).body), {generation:f.turn.generation});
});

test("a no-write restore keeps the first artifact private and downloadable without republishing", async t => {
  t.mock.method(globalThis, "setTimeout", callback => queueMicrotask(callback));
  const artifact = { name: "proof.txt", artifactId: "original",
    sha256: Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("VELA42"))).toString("hex") };
  let username, notify, turnId = 0, events, owner = 0;
  const downloads = [];
  async function send(url, { headers, body }) {
    const path = new URL(url).pathname;
    const json = (value, status = 200) => Response.json(value, { status });
    if (path === "/api/config") return json({ model: "gpt-oss-20b" }, headers.cookie ? 200 : 403);
    if (path === "/internal/unlock") return new Response(null, { status: 303, headers: { "set-cookie": "gate=t" } });
    if (path === "/api/auth/register") return json({}, 201);
    if (path === "/api/auth/login") {
      username = JSON.parse(body).username;
      return new Response(null, { headers: { "set-cookie": "session=" + ++owner } });
    }
    if (path === "/api/session") return json({ username });
    if (path === "/api/threads") return json({ threadId: "test" }, 201);
    if (path.endsWith("/turns")) {
      ++turnId;
      events = [{ turnId, cursor: turnId * 2, event: { type: "public_text_delta" } }];
      if (turnId === 1) events.push({ turnId, cursor: 3, event: { type: "activity_started" } });
      events.forEach(event => notify(JSON.stringify(event)));
      return json({ turnId, generation: 1 }, 201);
    }
    if (path.endsWith("/events")) return json({ events });
    if (path.endsWith("/messages")) return json({ messages: [{
      turnId, status: turnId === 3 ? "cancelled" : "succeeded", artifacts: turnId === 1 ? [artifact] : [],
    }] });
    if (path === "/api/artifacts/original") {
      downloads.push([turnId, owner]);
      return owner === 1 ? new Response("VELA42") : json({}, 404);
    }
    if (path.endsWith("/cancel")) return json({});
    if (path === "/api/threads/test" && owner === 2) return json({}, 404);
    if (path.endsWith("/logout")) return new Response(null, { status: 204 });
    throw Error("unexpected request");
  }
  await runCanary("test", send, (_, __, receive) => {
    notify = receive;
    return { close() {} };
  }, () => {});
  assert.deepEqual(downloads, [[1, 1], [2, 1], [3, 2]]);
});
