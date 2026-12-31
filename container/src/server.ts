import { workspaceRoot } from "./workbench.ts";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { pipeline } from "node:stream/promises";
import { health, type RuntimeIdentity } from "./health.ts";
import { Conflict, Executions } from "./executions.ts";
import manifest from "../package.json" with { type: "json" };

function authorized(request: IncomingMessage, hash?: string) {
  const token = /^Bearer ([\w.-]{16,256})$/.exec(request.headers.authorization ?? "")?.[1];
  return (
    token &&
    hash &&
    /^[a-f0-9]{64}$/.test(hash) &&
    timingSafeEqual(createHash("sha256").update(token).digest(), Buffer.from(hash, "hex"))
  );
}

async function body(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 256 * 1024) return;
    chunks.push(chunk);
  }
  const s = JSON.parse(Buffer.concat(chunks).toString());
  const safe = (v: unknown) => typeof v === "string" && /^[\w-]{1,128}$/.test(v);
  if (
    !safe(s?.turnId) ||
    !safe(s.threadId) ||
    (s.readOnly !== undefined &&
      (s.readOnly !== true ||
        !s.threadId.startsWith("node-") ||
        s.model !== "gpt-oss-20b" ||
        s.workbenchToken !== undefined)) ||
    !Number.isSafeInteger(s.generation) ||
    s.generation < 1 ||
    s.executionId !== `turn-${s.turnId}-g${s.generation}` ||
    typeof s.text !== "string" ||
    !s.text.trim() ||
    !["gpt-6.2-sol", "gpt-6.3-astra", "gpt-oss-20b"].includes(s.model) ||
    ![s.eventToken, s.modelToken].every((v) => typeof v === "string" && /^[\w.-]{16,512}$/.test(v)) ||
    (s.controlToken !== undefined &&
      (typeof s.controlToken !== "string" ||
        !/^[\w.-]{16,512}$/.test(s.controlToken) ||
        [s.modelToken, s.eventToken, s.workbenchToken, s.inputToken].includes(s.controlToken))) ||
    (s.inputToken !== undefined &&
      (typeof s.inputToken !== "string" ||
        !/^[\w.-]{16,512}$/.test(s.inputToken) ||
        [s.modelToken, s.eventToken, s.workbenchToken].includes(s.inputToken))) ||
    (s.workbenchToken !== undefined &&
      (typeof s.workbenchToken !== "string" ||
        !/^[\w.-]{16,512}$/.test(s.workbenchToken) ||
        [s.modelToken, s.eventToken].includes(s.workbenchToken))) ||
    s.eventToken === s.modelToken
  )
    return;
  return s;
}

export function createRuntimeServer(
  identity: () => Partial<RuntimeIdentity>,
  executions?: Executions,
  controlHash = process.env.RUNTIME_CONTROL_SHA256,
) {
  return createServer(async (request, response) => {
    function json(status: number, data?: unknown) {
      response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify(data));
    }
    const result = health(identity());
    const { method, url = "" } = request;
    if (method === "GET" && url === "/health") return json(result.ready ? 200 : 503, result);
    if (!executions || !url.startsWith("/executions")) return json(404);
    if (!authorized(request, controlHash)) return json(401);
    if (!result.ready) return json(503);
    try {
      if (method === "POST" && url === "/executions") {
        const s = await body(request).catch(() => null);
        if (!s) return json(400);
        if (
          s.bootId !== result.bootId ||
          s.sandboxGeneration !== result.sandboxGeneration ||
          "primary:" + s.threadId !== result.sandboxName
        )
          return json(409);
        return json(202, executions.submit(s));
      }
      const match = /^\/executions\/(turn-[\w-]+-g\d+)(?:\/(cancel|(?:outputs|project)\/(\d+)))?$/.exec(url);
      if (!match) return json(404);
      const [, id, action, index] = match;
      if (method === "GET" && index) {
        const file = executions.output(id, Number(index), action.startsWith("project/"));
        if (!file) return json(404);
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": file.meta.size,
        });
        await pipeline(createReadStream(file.path), response);
        return;
      }
      const state =
        method === "GET" && !action
          ? executions.get(id)
          : method === "POST" && action === "cancel"
            ? executions.cancel(id)
            : undefined;
      return json(state ? 200 : 404, state);
    } catch (error) {
      if (!response.headersSent) json(error instanceof Conflict ? 409 : 500);
      else response.destroy();
    }
  });
}

if (import.meta.main) {
  const identity = {
    harness: "codex",
    sandboxName: process.env.SANDBOX_NAME,
    sandboxGeneration: Number(process.env.SANDBOX_GENERATION || 0),
    runtimeVersion: manifest.version,
    bootId: randomUUID(),
  };
  createRuntimeServer(() => identity, new Executions("/home/node/.vela", workspaceRoot)).listen(
    8080,
    "0.0.0.0",
  );
}
