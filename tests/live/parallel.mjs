export const origin = "https://vela-trial.example.invalid";
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const id = () => crypto.randomUUID();
const validId = (value) =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[48][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const check = (ok, why) => {
  if (!ok) throw Error("verify:" + why);
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const digest = async (bytes) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
const textBytes = (s) => new TextEncoder().encode(s);
const pick = (obj, names) =>
  Object.fromEntries(
    names
      .split(" ")
      .filter((k) => obj[k] !== undefined)
      .map((k) => [k, obj[k]]),
  );
const units = "requests consumed pending estimated ordinary cached cacheWrite output microUsd heldMicroUsd";
const compact = (view) => ({
  ...pick(view, "phase"),
  usage: pick(view.usage, units),
  nodes: view.nodes.map((n) => ({
    ...pick(n, "id role mode state physicalState continuation startedAt endedAt"),
    waits: n.waits.map((w) => pick(w, "action status parked startedAt endedAt")),
    activities: n.activities.map((a) => pick(a, "label status startedAt endedAt")),
  })),
  edges: view.edges.map((e) => pick(e, "kind from to")),
  rounds: view.rounds.map((r) =>
    pick(
      r,
      "id index nodeId segmentId action status adapter transport simulated settlement startedAt responseAt endedAt ordinary cached cacheWrite output weighted microUsd heldTokens heldMicroUsd",
    ),
  ),
});
const normalized = (s) =>
  s
    .trim()
    .replace(/^\x60|\x60$/g, "")
    .trim();
export function allow(card, type, question, parked = false) {
  if (!(card && validId(card.id) && !card.node && card.status === "pending")) return false;
  if (parked ? card.expiresAt !== null : !(card.expiresAt > Date.now() + 1000)) return false;
  const r = card.request,
    a = r?.arguments;
  if (!a) return false;
  if (type === "A")
    return (
      r.name === "ask_user" &&
      a.question === question &&
      Array.isArray(a.choices) &&
      a.choices.length === 0 &&
      Object.keys(a).length === 2
    );
  return type === "B" && r.name === "run_shell" && a.command === "pwd" && Object.keys(a).length === 1;
}
// Keep the live fixture to three real primaries regardless of the account ceiling.
// A and B are still waiting for separate owner decisions when C actually starts.
export function thirdAdmission(rows, ticket, view, both) {
  const granted = (t) =>
    ["running", "idle"].includes(t.status) && t.position === null && t.priority === 1 && !t.error;
  return (
    rows.length === 3 &&
    rows
      .slice(0, 2)
      .every(
        (s) => !s.idle && s.decisions === 1 && s.status === "waiting" && s.admission.status === "running",
      ) &&
    granted(rows[2].admission) &&
    granted(ticket) &&
    Number.isSafeInteger(view.nodes[0]?.startedAt) &&
    Number.isSafeInteger(both) &&
    view.nodes[0].startedAt >= both
  );
}
export function overlapMs(segments) {
  check(
    segments.length === 3 &&
      segments.every(
        (s) => Number.isSafeInteger(s.startedAt) && s.startedAt > 0 && Number.isSafeInteger(s.endedAt),
      ),
    "interval overlap",
  );
  const start = Math.max(...segments.map((s) => s.startedAt));
  const end = Math.min(...segments.map((s) => s.endedAt));
  check(end > start, "interval overlap");
  return end - start;
}

export async function verify(code, send, note, save) {
  const deadline = Date.now() + 440000;
  const marker = id().slice(0, 8).toUpperCase(),
    question = "Which code for A-" + marker + "?";
  const answer = "PAUSE" + id().slice(0, 8).toUpperCase();
  const oldValue = "PIN" + id().slice(0, 8).toUpperCase();
  const newValue = "NEW" + id().slice(0, 8).toUpperCase();
  const A = {
    tag: "A",
    title: "Question " + marker,
    text:
      "A required value is missing. Use ask_user exactly once with these exact arguments: " +
      JSON.stringify({ question, choices: [] }) +
      ". After receiving my answer, return only the exact value I provided. Do not ask again after resume. No other tools, files or delegation.",
  };
  const B = {
    tag: "B",
    title: "Directory " + marker,
    text: 'Use run_shell exactly once with the exact arguments {"command":"pwd"}. After approval, reply with only the absolute directory printed by pwd. No other tools, writes or delegation.',
  };
  const C = {
    tag: "C",
    title: "Pinned file " + marker,
    text: "Read only the attached immutable version. Use read_file exactly once with path inbox/current/01/probe.txt. Return only its exact text. Do not list files, read the project copy, write or delegate.",
  };
  const tasks = [A, B, C],
    owned = new Set(),
    pending = new Set(),
    attempted = new Set(),
    stopped = new Set();
  const snapshots = {};
  let access,
    owner,
    other,
    chat,
    approved = false,
    answered = false;
  const begin = (stage) => note({ stage });
  const json = async (...args) => await (await request(...args)).json();
  const api = (...args) => json(owner, ...args);
  async function request(c, path, body, status = 200, key = id(), sha) {
    check(path.startsWith("/api/") || path === "/internal/unlock", "route");
    const binary = body instanceof Uint8Array,
      form = typeof body === "string";
    const method = binary ? "PUT" : body === undefined ? "GET" : "POST";
    const headers = {
      origin,
      cookie: c,
      "content-type": form
        ? "application/x-www-form-urlencoded"
        : binary
          ? "application/octet-stream"
          : "application/json",
      "idempotency-key": key,
    };
    if (sha) headers["x-content-sha256"] = sha;
    const res = await send(origin + path, {
      method,
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(14500),
      body: binary || form ? body : JSON.stringify(body),
    });
    check(res.status === status, "HTTP " + method + " " + res.status + " expected " + status);
    return res;
  }
  const discard = async (...args) => await (await request(...args)).arrayBuffer();
  const cookie = async (...args) => {
    const res = await request(...args);
    await res.arrayBuffer();
    return res.headers.get("set-cookie").split(";")[0];
  };
  async function fresh() {
    const pair = { username: "tasks-" + id(), password: id() };
    await discard(access, "/api/auth/register", pair, 201);
    return access + "; " + (await cookie(access, "/api/auth/login", pair));
  }
  const deny = (path, body) => discard(other, path, body, 404);
  const own = (t) => {
    check(owned.has(t) && validId(t.threadId), "scope");
    return "/api/threads/" + t.threadId;
  };
  const task = (t) => {
    own(t);
    check(tasks.includes(t), "kind");
    return "/api/tasks/" + t.threadId;
  };
  const turn = (t) => {
    check(validId(t.turnId), "turn");
    return own(t) + "/turns/" + t.turnId;
  };
  const ctrl = (t, action) => api(own(t) + "/control", action);
  const life = (t, action, version, extra = {}) => api(own(t) + "/lifecycle", { action, version, ...extra });
  const messages = async (t) => (await api(own(t) + "/messages")).messages;
  const checkpoint = async () => {
    const refs = tasks.filter((t) => t.turnId).map((t) => pick(t, "tag threadId turnId"));
    await save({ refs, snapshots, approved, answered });
  };
  const until = async (fn, limit, why) => {
    const end = Math.min(deadline, Date.now() + limit);
    while (Date.now() < end) {
      const value = await fn();
      if (value) return value;
      await wait(1250);
    }
    throw Error("verify:timeout " + why);
  };
  const claim = (t, row, kind) => {
    check(validId(row.threadId) && !Array.from(owned).some((x) => x.threadId === row.threadId), "new ID");
    check(
      kind === "task"
        ? row.threadId[14] === "8" && row.kind === "task" && row.status === "draft"
        : row.threadId[14] === "4",
      "new workspace",
    );
    t.threadId = row.threadId;
    owned.add(t);
  };
  async function stop(t) {
    if (stopped.has(t)) return;
    stopped.add(t);
    await ctrl(t, { action: "stop" });
  }
  async function lifecycleChat() {
    begin("chat lifecycle");
    chat = { tag: "chat" };
    claim(chat, await api("/api/threads", {}, 201), "chat");
    const base = own(chat),
      item = await api(base);
    check(item.kind === "chat" && !item.turnId && item.idle && !(await messages(chat)).length, "new chat");
    pending.add(chat);
    check((await ctrl(chat, { action: "pause" })).phase === "paused", "chat paused");
    const token = "Local queue marker " + marker;
    const parked = await ctrl(chat, { action: "queue", text: token });
    check(
      parked.phase === "paused" && parked.inbox.length === 1 && parked.inbox[0].status === "queued",
      "parked only",
    );
    await stop(chat);
    const end = await until(
      async () => {
        const d = await api(base);
        return d.status === "stopped" && d.idle && d;
      },
      25000,
      "chat stopped",
    );
    pending.delete(chat);
    const rows = await messages(chat);
    check(
      rows.length === 1 &&
        rows[0].role === "user" &&
        rows[0].text === token &&
        rows[0].turnId === end.turnId &&
        rows[0].status === "cancelled",
      "synthetic chat marker",
    );
    chat.turnId = end.turnId;
    check((await api(turn(chat) + "/execution")).rounds.length === 0, "chat no execution");
    await deny(base + "/lifecycle", { action: "read", version: end.version });
    const seen = await life(chat, "read", end.version);
    check(!seen.unread, "read");
    const archive = await life(chat, "archive", seen.version);
    check(archive.archived && archive.idle && archive.version > seen.version, "archive");
    check((await messages(chat)).length === 1, "archived history");
    const list = (await api("/api/threads?archived=1")).threads;
    check(
      list.length === 1 && list[0].threadId === chat.threadId && !(await api("/api/threads")).threads.length,
      "archived list",
    );
    await discard(owner, base + "/lifecycle", { action: "restore", version: seen.version }, 409);
    const restored = await life(chat, "restore", archive.version);
    check(!restored.archived && restored.version > archive.version && restored.idle, "restore");
    await discard(owner, base + "/lifecycle", { action: "delete", version: restored.version }, 400);
    const current = await api(base),
      history = await messages(chat);
    check(
      current.kind === "chat" &&
        current.threadId === chat.threadId &&
        current.turnId === chat.turnId &&
        current.status === "stopped" &&
        current.idle &&
        !current.archived &&
        current.version === restored.version &&
        history.length === 1 &&
        history[0].text === token,
      "confirmed own marker",
    );
    check((await life(chat, "delete", current.version, { confirm: true })).deleted === true, "deleted");
    await discard(owner, base, undefined, 404);
    await discard(owner, base + "/messages", undefined, 404);
    check(!(await api("/api/threads")).threads.length, "retired");
    note({
      chatLifecycle: true,
      archive: true,
      restore: true,
      stale: 409,
      missingConfirmation: 400,
      deleted: 1,
      retired: 404,
      chatCalls: 0,
    });
  }
  async function prepareFile() {
    begin("project versions");
    const base = own(C),
      project = base + "/project",
      files = base + "/files",
      path = "probe.txt";
    async function put(text, revision) {
      const bytes = textBytes(text),
        sha = await digest(bytes);
      const file = await api(files, { name: path, mime: "text/plain", size: bytes.byteLength }, 201);
      check(validId(file.id) && file.status === "pending", "upload");
      const url = files + "/" + file.id;
      await discard(owner, url + "/parts/1", bytes, 200, id(), sha);
      const ready = await api(url + "/complete", {});
      check(ready.id === file.id && ready.status === "ready", "completed upload");
      const view = await api(project, {
        op: "put",
        base: revision,
        path,
        fileId: file.id,
      });
      check(
        view.revision === revision + 1 && view.files.length === 1 && view.files[0].path === path,
        "project put",
      );
      return view.files[0].version;
    }
    const original = await put(oldValue, 0),
      input = { version: original, path };
    await deny(project + "/reference", input);
    const selected = await api(project + "/reference", input, 201);
    check(
      validId(selected.id) &&
        selected.status === "ready" &&
        selected.name === path &&
        selected.project?.version === original &&
        selected.project.path === path,
      "selected",
    );
    const current = await put(newValue, 1);
    check(current !== original, "replaced version");
    const url = files + "/" + selected.id + "/content";
    await deny(url);
    check((await (await request(owner, url)).text()) === oldValue, "pinned bytes");
    check(
      (await (await request(owner, project + "/versions/" + current + "/content")).text()) === newValue,
      "current bytes",
    );
    C.attachment = selected.id;
    C.version = original;
    note({ sourceReplaced: true, oldFilePinned: true, foreign: 404 });
  }
  async function submit(t) {
    check(!attempted.has(t), "duplicate submit");
    attempted.add(t);
    pending.add(t);
    const body = {
      text: t.text,
      ...(t === C ? { attachmentIds: [C.attachment], title: C.title } : {}),
    };
    const receipt = await api(task(t) + "/submit", body, 201);
    check(validId(receipt.turnId) && !tasks.some((w) => w.turnId === receipt.turnId), "turn identity");
    t.turnId = receipt.turnId;
    if (t === C)
      check(
        receipt.attachments?.length === 1 && receipt.attachments[0].id === C.attachment,
        "attachment receipt",
      );
  }
  async function read(t) {
    const response = await request(owner, turn(t) + "/execution");
    check(response.headers.get("cache-control") === "no-store", "cache");
    const v = await response.json();
    check(
      v.turnId === t.turnId &&
        v.threadId === t.threadId &&
        !v.truncated &&
        !v.nextCursor &&
        !v.versions.length &&
        v.nodes.every((n) => n.role === "primary"),
      "view",
    );
    check(v.rounds.length === v.usage.requests && v.rounds.length < 4, "permit bound");
    t.requests = v.rounds.length;
    check(tasks.reduce((n, x) => n + (x.requests ?? 0), 0) <= 9, "total bound");
    const allowed =
      t === A
        ? ["ask_user", "message"]
        : t === B
          ? ["run_shell", "message"]
          : ["read_file", "list_files", "message"];
    for (const [i, r] of v.rounds.entries()) {
      check(
        r.index === i + 1 &&
          r.id === "round." + (i + 1) &&
          r.model === "gpt-oss-20b" &&
          r.transport === "native" &&
          r.simulated === false &&
          (!r.action || allowed.includes(r.action)),
        "unexpected model request",
      );
      check(r.adapter !== "rejected" && ["running", "completed"].includes(r.status), "provider failure");
    }
    check(!v.nodes.some((n) => ["failed", "cancelled"].includes(n.state)), "terminal failure");
    return v;
  }
  async function batch(group) {
    const result = await api("/api/threads/status", {
      threadIds: group.map((t) => t.threadId),
    });
    check(result.threads.length === group.length, "batch");
    for (const [i, s] of result.threads.entries()) {
      const t = group[i];
      check(
        s.kind === "task" &&
          s.threadId === t.threadId &&
          s.turnId === t.turnId &&
          s.title === t.title &&
          s.priority === 1 &&
          s.admission.priority === 1,
        "task metadata",
      );
      check(s.usage.requests < 4, "workspace permits");
    }
    return result.threads;
  }
  async function gate(t, parked = false) {
    const c = await ctrl(t);
    if (!c.cards.length) {
      check(!t.card, "card lost");
      return null;
    }
    check(c.cards.length === 1 && allow(c.cards[0], t.tag, question, parked), "nonmatching card " + t.tag);
    const card = c.cards[0];
    check(!t.card || t.card === card.id, "different decision");
    t.card = card.id;
    return card;
  }
  async function prove(t, view) {
    const s = await api(task(t)),
      history = await messages(t);
    const u = await api(turn(t) + "/usage");
    const repeat = await read(t);
    check(
      history.length >= 2 &&
        history.filter((m) => m.role === "user").length === 1 &&
        history.every((m) => m.status === "succeeded" && m.turnId === t.turnId) &&
        history[0].text === t.text,
      "history " + t.tag,
    );
    check(history.at(-1).role === "assistant" && !history.some((m) => m.artifacts?.length), "result");
    check(
      s.idle &&
        s.status === "succeeded" &&
        s.unread &&
        !s.decisions &&
        s.admission.status === "idle" &&
        !s.activeTurnId,
      "unread completion",
    );
    check(
      same(compact(view), compact(repeat)) &&
        same(view.usage, u) &&
        same(pick(u, units), pick(s.usage, units)),
      "refresh and usage",
    );
    check(
      view.rounds.every(
        (r) =>
          r.status === "completed" &&
          r.adapter === "accepted" &&
          r.settlement === "verified" &&
          r.heldTokens === 0 &&
          r.heldMicroUsd === 0 &&
          view.nodes.some((n) => n.id === r.segmentId),
      ),
      "settled",
    );
    const result = normalized(history.at(-1).text),
      actions = view.rounds.map((r) => r.action),
      allWaits = view.nodes.flatMap((n) => n.waits);
    check(actions.at(-1) === "message" && view.nodes.at(-1).state === "succeeded", "reply");
    if (t === A) {
      check(
        same(actions, ["ask_user", "message"]) &&
          view.nodes.length === 2 &&
          view.nodes[0].state === "checkpoint" &&
          view.nodes[1].continuation &&
          view.edges.length === 1 &&
          view.edges[0].kind === "checkpoint",
        "checkpoint history",
      );
      check(
        allWaits.length === 1 &&
          allWaits[0].action === "ask_user" &&
          allWaits[0].parked &&
          ["answered", "consumed"].includes(allWaits[0].status),
        "question settled",
      );
      check(result === answer && history.filter((m) => m.text.includes(answer)).length === 1, "exact answer");
    }
    if (t === B) {
      check(
        same(actions, ["run_shell", "message"]) &&
          allWaits.length === 1 &&
          allWaits[0].action === "run_shell" &&
          allWaits[0].status === "consumed",
        "shell approved once",
      );
      check(
        result.includes("/workspace") &&
          view.nodes[0].activities.some(
            (a) => ["Running command", "Command request"].includes(a.label) && a.status === "completed",
          ),
        "pwd result",
      );
    }
    if (t === C) {
      const file = history[0].attachments?.[0];
      check(
        file?.id === C.attachment && file.project?.version === C.version && file.project.path === "probe.txt",
        "file history",
      );
      check(
        result === oldValue &&
          !result.includes(newValue) &&
          actions.includes("read_file") &&
          view.nodes[0].activities.some((a) => a.label === "Reading file" && a.status === "completed"),
        "pinned result",
      );
    }
    await deny(turn(t) + "/execution");
    await deny(turn(t) + "/usage");
    await deny(turn(t) + "/admission");
    await deny(own(t) + "/lifecycle", { action: "read", version: s.version });
    check((await api(task(t))).unread, "foreign read gate");
    const seen = await life(t, "read", s.version);
    check(!seen.unread && !(await api(task(t))).unread, "owner read");
    note({
      task: t.tag,
      requests: u.requests,
      weighted: u.consumed,
      microUsd: u.microUsd,
      unreadCleared: true,
      foreign: 404,
      history: true,
    });
  }
  try {
    access = await cookie("", "/internal/unlock", "code=" + code, 303);
    const config = await json(access, "/api/config");
    check(config.model === "gpt-oss-20b" && !config.demo, "model");
    begin("new accounts");
    owner = await fresh();
    other = await fresh();
    for (const c of [owner, other]) {
      check((await json(c, "/api/account/priority")).defaultPriority === 1, "default");
      check(
        !(await json(c, "/api/tasks")).tasks.length && !(await json(c, "/api/threads")).threads.length,
        "fresh account",
      );
    }
    await lifecycleChat();
    begin("drafts");
    for (const t of tasks) {
      const title = t === C ? "Draft " + marker : t.title;
      const d = await api("/api/tasks", { title }, 201);
      claim(t, d, "task");
      check(d.title === title, "draft title");
      await deny(task(t));
      await deny(own(t) + "/messages");
    }
    check(!(await api("/api/tasks")).tasks.length, "hidden drafts");
    await prepareFile();
    begin("submit A and B");
    const pair = await Promise.allSettled([submit(A), submit(B)]);
    for (const p of pair) if (p.status === "rejected") throw p.reason;
    await checkpoint();
    let both;
    await until(
      async () => {
        const cards = await Promise.all([gate(A), gate(B)]);
        const [x, y] = await Promise.all([read(A), read(B)]);
        if (x.nodes[0].state === "succeeded" || y.nodes[0].state === "succeeded")
          throw Error("verify:missing decision");
        if (!cards.every(Boolean)) return false;
        const pair = await batch([A, B]);
        if (
          !pair.every(
            (s) => s.status === "waiting" && s.decisions === 1 && s.admission.status === "running" && !s.idle,
          )
        )
          return false;
        check(
          x.rounds.length === 1 &&
            y.rounds.length === 1 &&
            x.nodes[0].state === "running" &&
            y.nodes[0].state === "running",
          "simultaneous",
        );
        snapshots.blocked = [compact(x), compact(y)];
        both = Math.max(x.nodes[0].startedAt, y.nodes[0].startedAt);
        return true;
      },
      75000,
      "decision cards",
    );
    check(A.card !== B.card, "distinct decisions");
    await deny(own(B) + "/control", { action: "deny", id: B.card });
    await discard(owner, own(B) + "/control", { action: "deny", id: A.card }, 409);
    check((await gate(A)) && (await gate(B)), "decisions unchanged");
    note({
      twoPrimaries: true,
      priority: 1,
      decisions: 2,
      crossTask: 409,
      foreign: 404,
    });
    begin("third task");
    await submit(C);
    await checkpoint();
    await deny("/api/threads/status", {
      threadIds: tasks.map((t) => t.threadId),
    });
    const third = await until(
      async () => {
        const [rows, ticket, view] = await Promise.all([batch(tasks), api(turn(C) + "/admission"), read(C)]);
        return thirdAdmission(rows, ticket, view, both) && view;
      },
      45000,
      "concurrent third grant",
    );
    snapshots.third = compact(third);
    await checkpoint();
    note({ thirdConcurrent: true, editedTitle: true, callsAtObservation: third.rounds.length });
    begin("pause A");
    check((await gate(A)) && (await gate(B)), "pending decisions");
    await ctrl(A, { action: "pause" });
    const paused = await until(
      async () => {
        const ca = await ctrl(A);
        if (ca.phase !== "paused") return false;
        const p = await read(A);
        check(await gate(A, true), "parked question");
        check(
          p.phase === "paused" &&
            p.nodes.length === 2 &&
            p.nodes[0].state === "checkpoint" &&
            p.nodes[1].state === "queued" &&
            p.nodes[1].continuation &&
            p.edges[0]?.kind === "checkpoint",
          "paused graph",
        );
        check(
          p.rounds.length === 1 &&
            p.nodes[0].waits.some((w) => w.parked && w.status === "pending" && w.expiresAt === null),
          "parked receipt",
        );
        return p;
      },
      65000,
      "pause drain",
    );
    snapshots.paused = compact(paused);
    check(paused.nodes[0].endedAt > third.nodes[0].startedAt, "interval overlap");
    note({
      checkpoint: true,
      parked: true,
    });
    const rows = await batch(tasks);
    check(
      rows[0].admission.status === "queued" &&
        rows[0].admission.position === null &&
        rows[0].usage.requests === 1,
      "paused successor inactive",
    );
    check(rows[1].decisions === 1 && rows[1].admission.status === "running", "B still blocked");
    begin("approve exact pwd");
    check(!approved && (await gate(B)), "approval stale");
    approved = true;
    await ctrl(B, { action: "approve", id: B.card });
    begin("resume A");
    await ctrl(A, { action: "resume" });
    await until(async () => (await ctrl(A)).phase === "running", 25000, "resumed");
    check(await gate(A, true), "pending after resume");
    const held = await read(A);
    check(
      held.rounds.length === 1 && held.nodes[1].state === "queued" && !held.nodes[1].startedAt,
      "premature dispatch",
    );
    check(!answered && (await gate(A, true)), "answer stale");
    answered = true;
    await ctrl(A, { action: "answer", id: A.card, text: answer });
    note({ approved: 1, answered: 1, resumed: true, thirdAdmitted: true });
    begin("terminal");
    const completed = await until(
      async () => {
        const rows = await batch(tasks);
        const views = await Promise.all(tasks.map(read));
        for (const [i, t] of tasks.entries()) {
          const s = rows[i];
          check(!["failed", "stopped", "cancelling"].includes(s.status), "failed task " + t.tag);
          if (s.decisions) throw Error("verify:repeated decision");
          if (s.idle && s.status === "succeeded") pending.delete(t);
        }
        if (rows.every((s) => s.status === "succeeded" && s.idle)) return views;
      },
      100000,
      "terminal cleanup",
    );
    // Use A's initial segment ending at checkpoint, never its resumed successor.
    note({ overlapMs: overlapMs(completed.map((view) => view.nodes[0])) });
    snapshots.final = completed.map(compact);
    await checkpoint();
    check(!(await api("/api/tasks?active=1")).tasks.length, "no active tasks");
    check(
      !(await api("/api/threads")).threads.length && (await api("/api/tasks")).tasks.length === 3,
      "separate lists",
    );
    for (const [i, t] of tasks.entries()) await prove(t, completed[i]);
    const released = await batch(tasks);
    check(
      released.every((v) => v.idle && !v.unread),
      "read batch",
    );
    note({
      allIdle: true,
      sum: released.reduce((sum, v) => sum + v.usage.requests, 0),
    });
  } finally {
    await Promise.allSettled(
      [...pending].map(async (t) => {
        try {
          if (!stopped.has(t)) await stop(t);
          for (let n = 0; n < 8; n++) {
            if ((await ctrl(t)).phase === "stopped") {
              note({ cancelled: t.tag });
              return;
            }
            await wait(900);
          }
          note({ cleanupPending: t.tag });
        } catch {
          note({ stopUnconfirmed: t.tag });
        }
      }),
    );
    if (owner)
      try {
        if (!snapshots.final && tasks.some((t) => t.turnId)) {
          snapshots.observe = [];
          for (const t of tasks.filter((t) => t.turnId)) {
            try {
              snapshots.observe.push(compact(await api(turn(t) + "/execution")));
            } catch {}
          }
        }
        await checkpoint();
      } catch {
        note({ receiptSaveFailed: true });
      }
    let revoked = 0;
    for (const c of [owner, other])
      if (c)
        try {
          await discard(c, "/api/auth/logout", {}, 204);
          await discard(c, "/api/session", undefined, 401);
          revoked++;
        } catch {
          note({ logoutFailed: true });
        }
    note({ revoked });
    check(revoked === 2, "logout");
  }
  note({ ok: true });
}
