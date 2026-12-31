// Run after npm run build. Production DOs and Workflows drive the browser's fake SandboxDO.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
const origin = "http://127.0.0.1:8976";
const child = spawn(process.execPath, ["tests/browser/server.mjs"], { stdio: ["ignore", "pipe", "inherit"] });
try {
  await Promise.race([
    once(child.stdout, "data"),
    once(child, "exit").then(() => {
      throw Error("server stopped");
    }),
  ]);
  let cookie = "";
  async function call(url, body, status = 200) {
    const response = await fetch(origin + url, {
      method: body ? "POST" : "GET",
      headers: { cookie, origin, "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify(body),
    });
    if (response.headers.has("set-cookie")) cookie = response.headers.get("set-cookie").split(";")[0];
    assert.equal(response.status, status, url);
    return response.json();
  }
  const user = { username: "dag-test", password: "integration-test-only" };
  await call("/api/auth/register", user, 201);
  await call("/api/auth/login", user);
  const { threadId } = await call("/api/threads", {}, 201);
  const base = "/api/threads/" + threadId;
  const { turnId } = await call(base + "/turns", { text: "VELA_CANARY_DAG" }, 201);
  const dags = base + "/dags";
  async function wait(status, version) {
    let previous;
    for (let i = 0; i < 120; i++) {
      const { dags: plans } = await call(dags);
      const latest = plans.at(-1);
      const summary = [latest?.version, latest?.status, ...(latest?.nodes ?? []).map((n) => n.status)].join(
        " ",
      );
      if (summary !== previous) console.log(summary);
      previous = summary;
      if (latest?.version === version && latest.status === status) return latest;
      await sleep(500);
    }
    throw Error("timeout " + status);
  }
  const first = await wait("awaiting_confirmation", 1);
  await call(dags + "/revise", { turnId, version: 1, digest: first.digest, text: "请调整" });
  const second = await wait("awaiting_confirmation", 2);
  await call(dags + "/confirm", { turnId, version: 1, digest: first.digest }, 409);
  await call(dags + "/confirm", { turnId, version: 2, digest: second.digest });
  const final = await wait("completed", 2);
  assert.deepEqual(
    final.nodes.map((n) => n.status),
    ["succeeded", "succeeded", "succeeded"],
  );
  const detail = await call(dags + "/" + turnId + "/2/nodes/join");
  assert.equal(detail.text, "子任务已完成");
  assert.equal(detail.activities[0].completed, true);
  const download = await fetch(origin + detail.artifacts[0].url, { headers: { cookie } });
  assert.equal(await download.text(), "hello");
  const { messages } = await call(base + "/messages");
  assert.equal(messages.filter((m) => m.role === "user").length, 1);
  assert.equal(messages.at(-1).text, "已汇总子任务结果");
  assert.ok(messages.every((m) => m.turnId === turnId && m.status === "succeeded"));
  assert.equal((await call("/api/threads")).threads.length, 1);
  assert.equal((await call(base)).activeTurnId, null);
  // Use two independent proposals and the real Workflow queue. Both versions
  // are 1, so the logical root must participate in every lookup and mutation.
  const roots = [];
  for (let i = 0; i < 2; i++) {
    const root = await call(base + "/turns", { text: "VELA_CANARY_DAG" }, 201);
    roots.push(root.turnId);
  }
  async function both(status) {
    for (let i = 0; i < 120; i++) {
      const groups = (await call(dags)).dags.filter((p) => roots.includes(p.turnId));
      if (groups.length === 2 && groups.every((p) => p.status === status)) return groups;
      await sleep(500);
    }
    throw Error("overlap timeout " + status);
  }
  const plans = await both("awaiting_confirmation");
  await Promise.all(
    plans.map(({ turnId, digest, version }) => call(dags + "/confirm", { turnId, digest, version })),
  );
  const completed = await both("completed");
  assert.ok(completed.every((p) => p.nodes.every((n) => n.status === "succeeded")));
  const transcript = (await call(base + "/messages")).messages;
  for (const id of roots)
    assert.equal(transcript.filter((m) => m.turnId === id && m.text === "已汇总子任务结果").length, 1);
  const inbox = (await call(base + "/control")).inbox;
  assert.equal(inbox.filter((m) => m.kind === "group" && m.status === "delivered").length, 3);
  const audit = await call(base + "/turns", { text: "VELA_RETRY_AUDIT\nbatch,count\nS-16,9" }, 201);
  const proposal = await wait("awaiting_confirmation", 1);
  const command = { turnId: audit.turnId, version: 1, digest: proposal.digest };
  await call(dags + "/confirm", command);
  const failed = await wait("completed", 1);
  assert.deepEqual(failed.nodes.map(n => n.status), ["failed", "succeeded", "skipped"]);
  assert.equal(failed.nodes[0].retryable, true);
  await call(dags + "/retry", { ...command, nodeId: "Bank" }, 400);
  const decision = { ...command, nodeId: "Bank", attempt: 1 };
  const retried = await call(dags + "/retry", decision);
  assert.equal(retried.dags.at(-1).run, 2);
  await call(dags + "/cancel", { ...command, run: failed.run }, 409);
  await call(dags + "/retry", decision, 409);
  const repaired = await wait("completed", 1);
  assert.deepEqual(repaired.nodes.map(n => n.status), ["succeeded", "succeeded", "succeeded"]);
  assert.deepEqual(repaired.nodes.map(n => n.attempt), [2, 1, 2]);
  const graph = await call(base + "/turns/" + audit.turnId + "/execution");
  assert.equal(graph.nodes.filter(n => n.mode === "summary").length, 2);
  assert.equal(graph.nodes.filter(n => n.nodeId === "Checker").length, 1);
  const delivery = await call(base + "/turns", { text: "VELA_DELIVERY" }, 201);
  const request = await wait("awaiting_confirmation", 1);
  assert.equal(request.nodes[0].outputs[0].required, true);
  await call(dags + "/confirm", { turnId: delivery.turnId, version: 1, digest: request.digest });
  const corrected = await wait("completed", 1);
  assert.equal(corrected.run, 1);
  assert.deepEqual(corrected.nodes.map(n => n.attempt), [2, 1, 1]);
  const build = corrected.nodes[0];
  assert.equal(build.validation, "verified");
  assert.equal(build.repair, true);
  assert.equal(build.history[0].error, "delivery_missing");
  assert.ok(corrected.nodes.every(n => n.status === "succeeded"));
  const path = dags + "/" + delivery.turnId + "/1/nodes/build";
  const prior = await call(path + "?attempt=1");
  assert.equal(prior.text, "");
  assert.equal(prior.artifacts.length, 0);
  const latest = await call(path);
  assert.equal(await (await fetch(origin + latest.artifacts[0].url, { headers: { cookie } })).text(), "hello");
  const repairedGraph = await call(base + "/turns/" + delivery.turnId + "/execution");
  assert.deepEqual(repairedGraph.nodes.filter(n => n.nodeId === "build").map(n => n.validation), ["failed", "verified"]);
  assert.equal(repairedGraph.nodes.filter(n => n.role === "join").length, 1);
  // Each decision starts from a fresh root. No candidate can authorize
  // children until its own version and digest receive a separate confirm.
  for (const action of ["reject", "cancel", "direct", "replan"]) {
    const { turnId } = await call(base + "/turns", { text: "VELA_CANARY_DAG" }, 201);
    const { version, digest } = await wait("awaiting_confirmation", 1);
    const target = { turnId, version, digest };
    await call(dags + "/" + action, { ...target, text: "extra" }, 400);
    await call(dags + "/" + action, target);
    await call(dags + "/confirm", target, 409);
    await call(dags + "/replan", target, 409);
    if (action === "replan") {
      const next = await wait("awaiting_confirmation", 2);
      assert.equal(next.turnId, turnId);
      assert.notEqual(next.digest, digest);
      assert.ok(next.nodes.every(n => n.status === "pending"));
      await call(dags + "/confirm", { ...target, version: 2 }, 409);
      await call(dags + "/reject", { ...target, version: 2, digest: next.digest });
      await wait("rejected", 2);
    } else {
      await wait({ reject: "rejected", cancel: "cancelled", direct: "completed" }[action], 1);
    }
    const history = (await call(dags)).dags.filter(p => p.turnId === turnId);
    if (action === "replan") assert.deepEqual(history.map(p => p.status), ["revised", "rejected"]);
    else assert.equal(history.length, 1);
    const execution = await call(base + "/turns/" + turnId + "/execution");
    const primary = execution.nodes.filter(n => n.role === "primary");
    const continuation = action === "direct" || action === "replan";
    assert.deepEqual(primary.map(n => n.mode), continuation ? ["primary", action] : ["primary"]);
    assert.ok(execution.nodes.every(n => !n.nodeId || !n.physicalState));
    assert.equal((await call(base)).activeTurnId, null);
    const messages = (await call(base + "/messages")).messages.filter(m => m.turnId === turnId);
    assert.equal(messages[0].status, action === "cancel" ? "cancelled" : "succeeded");
    if (action === "direct") assert.equal(messages.at(-1).text, "直接回答。");
  }
  console.log("DAG integration passed, including decisions, concurrent roots, failed worker recovery and isolated delivery correction");
} finally {
  child.kill("SIGTERM");
}
