export const origin = "https://vela-worker.example.invalid";
function check(ok, step) { if (!ok) throw Error("canary: " + step); }

export async function runCanary(code, send, connect, note) {
  let cookie = "";
  async function request(path, body, status = 200) {
    const form = typeof body === "string";
    const response = await send(origin + path, {
      method: body ? "POST" : "GET", redirect: "manual",
      headers: { origin, cookie, "idempotency-key": crypto.randomUUID(),
        "content-type": form ? "application/x-www-form-urlencoded" : "application/json" },
      body: form ? body : JSON.stringify(body),
    });
    check(response.status === status, path + " " + response.status);
    return response;
  }
  const json = async (...args) => (await request(...args)).json();
  const remember = response => response.headers.get("set-cookie").split(";")[0];
  await request("/api/config", undefined, 403);
  cookie = remember(await request("/internal/unlock", "code=" + code, 303));
  const access = cookie;
  check((await json("/api/config")).model === "gpt-oss-20b", "model");
  async function account() {
    const user = { username: "canary-" + crypto.randomUUID(), password: crypto.randomUUID() };
    cookie = access;
    await json("/api/auth/register", user, 201);
    cookie += "; " + remember(await request("/api/auth/login", user));
    check((await json("/api/session")).username === user.username, "session");
  }
  await account();
  const {threadId} = await json("/api/threads", {}, 201);
  const base = "/api/threads/" + threadId;
  await note({threadId});
  const live = [];
  const socket = await connect(origin + base + "/events", {cookie, origin}, message => live.push(JSON.parse(message)));
  let artifact, expectedHash;
  try {
    async function turn(text, phase) {
      const started = Date.now();
      const {turnId, generation} = await json(base + "/turns", {text}, 201);
      if (phase === "cancel") await json("/api/turns/" + turnId + "/cancel", {generation});
      while (Date.now() - started < 180000) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        const rows = (await json(base + "/messages")).messages.filter(m => m.turnId === turnId);
        const status = rows[0]?.status;
        if (!["failed","succeeded","cancelled"].includes(status)) continue;
        const replay = (await json(base + "/events")).events.filter(r => r.turnId === turnId);
        const events = replay.map(r => r.event.type);
        const files = rows[0].artifacts;
        await note({phase,status,turnId,ms:Date.now()-started,events,live:live.length,files:files.length});
        if (phase === "cancel") return check(status === "cancelled", phase);
        check(status === "succeeded", phase);
        check(events.includes("public_text_delta") && replay.every(r =>
          live.some(l => l.cursor === r.cursor && JSON.stringify(l.event) === JSON.stringify(r.event))), "events");
        check(events.includes("activity_started") === (phase === "write"), "activity");
        if (phase === "write") {
          check(files.length === 1 && files[0].name === "proof.txt", "manifest");
          artifact = "/api/artifacts/" + files[0].artifactId;
          expectedHash = files[0].sha256;
        } else check(files.length === 0, "restore republished an output");
        const bytes = await (await request(artifact)).arrayBuffer();
        const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)), n => n.toString(16).padStart(2,"0")).join("");
        check(new TextDecoder("utf8",{ignoreBOM:true}).decode(bytes) === "VELA42" && hash === expectedHash, "bytes");
        await note({phase,hash});
        return;
      }
      await json("/api/turns/" + turnId + "/cancel", {generation});
      throw Error("canary: timeout");
    }
    await turn('Call write_output once with filename "proof.txt" and text "VELA42" (six ASCII characters, no newline). After the tool returns reply DONE.', "write");
    await turn("Do not call any tools. Reply only READY.", "restore");
    await turn("Reply only OK.", "cancel");
  } finally { socket.close(); }
  await request("/api/auth/logout", {}, 204);
  await account();
  await request(base, undefined, 404);
  await request(artifact, undefined, 404);
  await request("/api/auth/logout", {}, 204);
  await note({ok:true});
}
