import { Steering, type Materialize } from "./steering.ts";
import { interact, type Control } from "./control.ts";
import { Workbench, result as toolResult, type ToolPolicy } from "./workbench.ts";
import { nativeInput, projectTools, questionArgs, questionTool } from "./workbench-contract.ts";
import { writeTool } from "./trial-tool.ts";
import { randomUUID } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { request as secureRequest } from "node:https";
import { once } from "node:events";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import type { NativeCodexEvent } from "./events.ts";

export interface CodexExecutionRequest {
  model: "gpt-6.2-sol" | "gpt-6.3-astra" | "gpt-oss-20b";
  modelToken: string;
  tools?: ToolPolicy;
  control?: Control;
  inputId?: string;
  materialize?: Materialize;
  text: string;
  thread?: string;
  signal: AbortSignal;
  onThread(id: string): void;
  onSpawn(pid: number, start: string): void;
}

export function processIdentity(pid: number) {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[19] || null;
    }
    return execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

// Keep the capability in the supervisor. No child receives it in argv, config or env.
function modelProxy(base: string, token: string, signal: AbortSignal, boundary: () => Promise<boolean>) {
  const url = new URL(base + "/responses");
  return createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/responses") return res.writeHead(404).end();
    if (!(await boundary().catch(() => false))) return res.writeHead(409).end();
    const send = url.protocol === "https:" ? secureRequest : request;
    const upstream = send(
      url,
      {
        method: "POST",
        signal,
        headers: {
          authorization: "Bearer " + token,
          "x-vela-request-id": randomUUID(),
          "content-type": "application/json",
          accept: "text/event-stream",
          ...(req.headers["content-encoding"] ? { "content-encoding": req.headers["content-encoding"] } : {}),
        },
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          res.writeHead(502).end();
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        response.on("error", () => res.destroy()).pipe(res);
      },
    );
    res.on("close", () => upstream.destroy());
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
}

export class CodexBridge {
  #cwd: string;
  #home: string;
  #base: string;
  constructor(workspace: string, home: string, base = "https://ai.vela.internal/v1") {
    this.#cwd = resolve(workspace);
    this.#home = resolve(home);
    this.#base = base;
  }

  async *start(r: CodexExecutionRequest): AsyncIterable<NativeCodexEvent> {
    r.signal.throwIfAborted();
    // Codex issues the next request after recording the preceding tool result.
    // A checkpoint at this boundary spends no provider permit.
    let checkpoint = false;
    const control = r.control;
    const boundary = async () => {
      if (!control) return true;
      if (!checkpoint) checkpoint = (await control({ op: "boundary" })).state === "checkpoint";
      return !checkpoint;
    };
    const proxy = modelProxy(this.#base, r.modelToken, r.signal, boundary).listen(0, "127.0.0.1");
    await once(proxy, "listening");
    try {
      const address = proxy.address();
      if (!address || typeof address === "string") throw Error("proxy unavailable");
      const home = this.#home;
      mkdirSync(home, { recursive: true, mode: 0o700 });
      writeFileSync(
        resolve(home, "config.toml"),
        `model = "${r.model}"
model_provider = "vela"
${r.model === "gpt-oss-20b" ? 'web_search = "disabled"' : ""}
check_for_update_on_startup = false
approval_policy = "never"
sandbox_mode = "${r.tools?.readOnly ? "read-only" : "workspace-write"}"
[projects.${JSON.stringify(this.#cwd)}]
trust_level = "untrusted"
[sandbox_workspace_write]
network_access = false
exclude_tmpdir_env_var = true
exclude_slash_tmp = true
[shell_environment_policy]
inherit = "none"
set = { PATH = "/usr/local/bin:/usr/bin:/bin" }
[analytics]
enabled = false
[model_providers.vela]
name = "Vela"
base_url = "http://127.0.0.1:${address.port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
`,
      );
      r.signal.throwIfAborted();
      // Never let Codex auto-load project config, hooks or instructions in
      // the supervisor namespace. Project access goes through dynamic tools.
      const trial = r.model === "gpt-oss-20b";
      const cwd = trial ? resolve(home, "session-cwd") : this.#cwd;
      mkdirSync(cwd, { recursive: true });
      const tools = new Workbench(
        this.#cwd,
        r.signal,
        control
          ? {
              ...r.tools,
              approve: async (request, signal) =>
                (await interact(control, request, signal)).state === "approved",
            }
          : r.tools,
      );
      const steering = control ? new Steering(control, r.materialize) : undefined;
      const child = spawn(resolve(import.meta.dirname, "../node_modules/.bin/codex"), ["app-server"], {
        cwd,
        detached: true,
        env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, TMPDIR: home },
      });
      const closed = once(child, "close").catch(() => {});
      child.stderr.resume();
      child.stdin.on("error", () => {});
      const stop = () => {
        if (child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            /* already gone */
          }
        }
      };
      r.signal.addEventListener("abort", stop, { once: true });
      try {
        const start = child.pid && processIdentity(child.pid);
        if (!child.pid || !start) throw Error("missing process identity");
        r.onSpawn(child.pid, start);
        const send = (method: string, params: object, id?: number) =>
          child.stdin.write(JSON.stringify({ method, params, id }) + "\n");
        let activeThread: string | undefined;

        send(
          "initialize",
          {
            clientInfo: { name: "vela", version: "0.1.0" },
            capabilities: trial ? { experimentalApi: true } : null,
          },
          1,
        );
        const reader = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
        let next = reader.next();
        let native: string | undefined;
        while (true) {
          const delay = native && steering?.delay();
          let timer: NodeJS.Timeout | undefined;
          const item =
            typeof delay === "number"
              ? await Promise.race([
                  next,
                  new Promise<null>((resolve) => {
                    timer = setTimeout(() => resolve(null), delay);
                  }),
                ])
              : await next;
          clearTimeout(timer);
          if (!item) {
            // A failed attachment cleanup must stop the turn before another tool runs.
            await steering!.poll(activeThread!, native!, send);
            continue;
          }
          if (item.done) break;
          const line = item.value;
          next = reader.next();
          r.signal.throwIfAborted();
          const msg = JSON.parse(line);
          if (checkpoint && (msg.error || msg.method === "turn/completed")) {
            yield { method: "vela/checkpoint" };
            return;
          }
          if (steering && msg.id > 3 && !msg.method && (await steering.accept(msg))) continue;
          if (msg.error) throw Error("app-server RPC failed");
          if (trial && msg.method === "item/tool/call" && msg.id != null) {
            const p = msg.params;
            if (
              !activeThread ||
              p.threadId !== activeThread ||
              (native && p.turnId !== native) ||
              p.namespace != null
            )
              throw Error("unsupported tool");
            const call = async () => {
              if (p.tool === "ask_user") {
                if (!control || r.tools?.readOnly) return toolResult(false, "Denied");
                const response = await interact(
                  control,
                  { name: "ask_user", arguments: questionArgs(p.arguments) },
                  r.signal,
                );
                return response.state === "answered" && response.text
                  ? toolResult(true, response.text)
                  : toolResult(false, "Question deferred");
              }
              if (control && (await control({ op: "gate" })).state === "parked")
                return toolResult(false, "Paused before tool execution");
              return tools.call(p.tool, p.arguments);
            };
            const result = await call();
            child.stdin.write(JSON.stringify({ id: msg.id, result }) + "\n");
            continue;
          }
          if (msg.id === 3 && !msg.method && typeof msg.result?.turn?.id === "string")
            native = msg.result.turn.id;
          if (msg.method) {
            yield msg;
            if (msg.method === "turn/completed" || msg.id != null) return;
          } else if (msg.id === 1) {
            send("initialized", {});
            send(
              r.thread ? "thread/resume" : "thread/start",
              {
                ...(r.thread
                  ? { threadId: r.thread }
                  : trial
                    ? {
                        dynamicTools: r.tools?.readOnly
                          ? projectTools.filter((tool) => ["list_files", "read_file"].includes(tool.name))
                          : [writeTool, ...projectTools, questionTool],
                      }
                    : {}),
                cwd,
                model: r.model,
                modelProvider: "vela",
                approvalPolicy: "never",
                sandbox: r.tools?.readOnly ? "read-only" : "workspace-write",
              },
              2,
            );
          } else if (msg.id === 2) {
            const threadId = msg.result.thread.id;
            if (!threadId || (r.thread && r.thread !== threadId)) throw Error("wrong thread");
            activeThread = threadId;
            r.onThread(threadId);
            const text = r.inputId ? nativeInput(r.inputId, r.text) : r.text;
            send("turn/start", { threadId, input: [{ type: "text", text }] }, 3);
          }
        }
        throw Error("app-server stopped");
      } finally {
        r.signal.removeEventListener("abort", stop);
        stop();
        await closed;
      }
    } finally {
      proxy.closeAllConnections();
      proxy.close();
    }
  }
}
