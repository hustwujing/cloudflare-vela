// Explicit staging-only invocation. The private verifier supplies the same
// fetch signature through a Service Binding and holds its own one-shot lock.
import { origin } from "./canary-flow.mjs";

function check(ok, stage) {
  if (!ok) throw Error("canary: " + stage);
}

const pause = () => new Promise(resolve => setTimeout(resolve, 2500));
const decision = ({turnId, version, digest}) => ({turnId, version, digest});
const prompt = [
  "Delegate once. First use prepare_dag to propose exactly three agents with these IDs and tasks:",
  "a (no dependencies): Call write_output once with filename proof.txt and text LIME7 (no newline).",
  "b (no dependencies): Reply only BLUE4.",
  "join (dependsOn a and b): Reply with the two codes in the dependency file and reply. Do not use tools.",
  "When all agents finish, summarize by repeating both final codes without tools. Do not delegate again.",
].join("\n");

export async function runDagCanary(code, send = fetch, note = console.log) {
  let cookie = "";
  async function request(path, body, expected = 200, key = crypto.randomUUID()) {
    const form = typeof body === "string";
    const response = await send(origin + path, {
      method: body ? "POST" : "GET", redirect: "manual", signal: AbortSignal.timeout(20000),
      headers: { origin, cookie, "idempotency-key": key,
        "content-type": form ? "application/x-www-form-urlencoded" : "application/json" },
      body: form ? body : JSON.stringify(body),
    });
    check(response.status === expected, path + " HTTP " + response.status);
    return response;
  }
  const json = async (...args) => (await request(...args)).json();
  const remember = response => response.headers.get("set-cookie").split(";")[0];
  const access = remember(await request("/internal/unlock", "code=" + code, 303));
  cookie = access;
  check((await json("/api/config")).model === "gpt-oss-20b", "model");
  async function login() {
    const account = { username: "canary-" + crypto.randomUUID(), password: crypto.randomUUID() };
    cookie = access;
    await json("/api/auth/register", account, 201);
    cookie += "; " + remember(await request("/api/auth/login", account));
  }
  await login();
  const requestKey = crypto.randomUUID();
  let base, dags, turnId, generation;
  let submitted = false;
  const deadline = Date.now() + 300000;
  let previous, parallel = false, finished = false;
  const messages = async () => (await json(base + "/messages")).messages;
  async function wait(version, expected) {
    while (Date.now() < deadline) {
      const plans = (await json(dags)).dags;
      const plan = plans.at(-1);
      if (plan) {
        const {status, nodes} = plan;
        check(plan.turnId === turnId && plan.version <= version, "unexpected proposal");
        const states = nodes.map(n => n.status);
        const progress = [plan.version, status, ...states].join(" ");
        if (previous !== progress) await note({progress});
        previous = progress;
        check(!["failed","cancelled","expired"].includes(status), "terminal " + status);
        if (status === "awaiting_confirmation")
          check(nodes.length === 3 && states.every(s => s === "pending"), "approval gate");
        if (status === "running") {
          const roots = nodes.filter(n => !n.dependsOn.length);
          const join = nodes.find(n => n.dependsOn.length);
          if (roots.every(n => n.status === "running")) parallel = true;
          if (join.status === "running") check(roots.every(n => n.status === "succeeded"), "dependency");
        }
        if (plan.version === version && status === expected) return plans;
      } else {
        check(!(await messages()).some(m => ["failed","cancelled","succeeded"].includes(m.status)), "no plan");
      }
      await pause();
    }
    throw Error("canary: timeout");
  }
  async function stop() {
    // A timed-out POST can still commit. Never replay a create request on an
    // empty thread, even with the original key, as that could start new work.
    for (let i = 0; (!turnId || !generation) && i < 3; i++) {
      if (i) await new Promise(resolve => setTimeout(resolve, 250));
      const row = (await messages()).find(m => m.role === "user" && m.text === prompt);
      if (row) ({turnId, generation} = row);
    }
    check(turnId && generation, "unable to locate turn");
    await json("/api/turns/" + turnId + "/cancel", {generation});
  }
  async function cleanup(action, operation) {
    try {
      await operation();
    } catch {
      // Keep diagnostics safe even if the reporting transport is also down.
      try { await note({cleanupFailed:action}); } catch {}
    }
  }
  const logout = () => request("/api/auth/logout", {}, 204);
  try {
    const {threadId} = await json("/api/threads", {}, 201);
    base = "/api/threads/" + threadId;
    dags = base + "/dags";
    await note({threadId, requestKey});
    submitted = true;
    ({turnId, generation} = await json(base + "/turns", {text: prompt}, 201, requestKey));
    check(turnId && generation, "missing turn receipt");
    await note({threadId, turnId});
    const [first] = await wait(1, "awaiting_confirmation");
    await pause();
    await wait(1, "awaiting_confirmation");
    await json(dags + "/revise", {...decision(first), text:"Change only b's code from BLUE4 to GOLD9. Keep all IDs, tasks and dependencies otherwise unchanged."});
    const [old, revised] = await wait(2, "awaiting_confirmation");
    check(old.status === "revised" && old.digest === first.digest && revised.digest !== old.digest, "revision");
    const a = revised.nodes.find(n => n.id === "a");
    const b = revised.nodes.find(n => n.id === "b");
    const join = revised.nodes.find(n => n.id === "join");
    check(a?.dependsOn.length === 0 && b?.dependsOn.length === 0 &&
      join?.dependsOn.slice().sort().join(",") === "a,b", "shape");
    check(a.task.includes("proof.txt") && a.task.includes("LIME7") && b.task.includes("GOLD9") &&
      !/LIME7|GOLD9/.test(join.task), "tasks");
    await request(dags + "/confirm", decision(first), 409);
    const detail = id => dags + "/" + turnId + "/2/nodes/" + id;
    const pending = await json(detail("a"));
    check(!pending.text && !pending.activities.length && !pending.artifacts.length, "premature work");
    await note({stale:409, empty:true});
    await json(dags + "/confirm", decision(revised));
    const [, final] = await wait(2, "completed");
    finished = true;
    check(parallel && final.nodes.every(n => n.status === "succeeded"), "node execution");
    const fileNode = await json(detail("a"));
    const file = fileNode.artifacts[0];
    check(fileNode.activities.some(a => a.completed) && fileNode.artifacts.length === 1 &&
      file.name === "proof.txt" && file.url.startsWith(detail("a") + "/artifacts/"), "artifact");
    const bytes = await (await request(file.url)).arrayBuffer();
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      n => n.toString(16).padStart(2, "0")).join("");
    check(bytes.byteLength === file.size && new TextDecoder().decode(bytes) === "LIME7" &&
      hash === file.sha256, "download");
    const both = text => text.includes("LIME7") && text.includes("GOLD9");
    check((await json(detail("b"))).text.includes("GOLD9") && both((await json(detail("join"))).text), "join");
    const rows = await messages();
    check(rows.filter(m => m.role === "user").length === 1 &&
      rows.every(m => m.turnId === turnId && m.status === "succeeded") &&
      rows.at(-1).role === "assistant" && both(rows.at(-1).text), "summary");
    check((await json(base)).activeTurnId === null && (await json("/api/threads")).threads.length === 1, "thread");
    await note({parallel, hash, size:file.size, summary:true});
    await logout();
    await login();
    await request(dags, undefined, 404);
    await request(file.url, undefined, 404);
    await logout();
    await note({crossOwner:404, ok:true});
  } catch (error) {
    if (submitted && !finished) await cleanup("cancel", stop);
    await cleanup("logout", logout);
    throw error;
  }
}
