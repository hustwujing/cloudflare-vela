import { offlineCi, prepareLock, tarball } from "./workbench-lock.ts";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  readSync,
  renameSync,
  writeFileSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { writeOutput } from "./trial-tool.ts";
import { downloadBytes, projectArgs, resultBytes } from "./workbench-contract.ts";

export const workspaceRoot = "/opt/workbench/workspace";
export type ToolRequest = Readonly<{
  name: "run_shell" | "https_get" | "npm_install" | "npm_ci";
  arguments: Readonly<Record<string, string>>;
}>;
export interface ToolPolicy {
  readOnly?: boolean;
  approve?(request: ToolRequest, signal: AbortSignal): Promise<boolean>;
  download?(url: string, signal: AbortSignal): Promise<Buffer>;
}

export function gatewayDownload(token: string, send = fetch) {
  return async (url: string, signal: AbortSignal) => {
    const response = await send("https://ai.vela.internal/v1/workbench", {
      method: "POST",
      redirect: "error",
      signal,
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({ url }),
    });
    if (response.status !== 200 || !response.body) throw Error();
    const data = Buffer.alloc(downloadBytes);
    let size = 0;
    for await (const chunk of response.body) {
      if (size + chunk.length > data.length) throw Error();
      data.set(chunk, size);
      size += chunk.length;
    }
    return data.subarray(0, size);
  };
}

export function result(success: boolean, text: string, truncated = false) {
  // Budget includes escaping in the next model request.
  let size = 2,
    end = 0;
  for (const c of text) {
    size += Buffer.byteLength(JSON.stringify(c)) - 2;
    if (size > resultBytes - 20) {
      truncated = true;
      break;
    }
    end += c.length;
  }
  return {
    success,
    contentItems: [{ type: "inputText", text: text.slice(0, end) + (truncated ? "… [truncated]" : "") }],
  };
}

function readText(path: string, max: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const data = Buffer.alloc(max);
    const size = readSync(fd, data);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data.subarray(0, size));
  } finally {
    closeSync(fd);
  }
}

// Only one operation is in flight. A launcher does not return until every
// process in the jail is reaped. No concurrent project writer is permitted.
function files(root: string, name: string, args: Readonly<Record<string, string>>) {
  let path = root;
  const parts = args.path.split("/");
  const leaf = parts.pop()!;
  for (const part of parts) {
    path = join(path, part);
    if (name === "write_file" && !lstatSync(path, { throwIfNoEntry: false })) {
      mkdirSync(path);
      chmodSync(path, 0o770);
    }
    if (!lstatSync(path).isDirectory()) throw Error();
  }
  const file = join(path, leaf);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (name === "list_files") {
    if (!stat?.isDirectory()) throw Error();
    const dir = opendirSync(file);
    const names: string[] = [];
    try {
      while (names.length < 128) {
        const entry = dir.readSync();
        if (!entry) break;
        names.push(entry.name + (entry.isDirectory() ? "/" : ""));
      }
    } finally {
      dir.closeSync();
    }
    return result(true, names.join("\n") || "(empty)", names.length === 128);
  }
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error();
  if (name === "read_file") {
    if (!stat || stat.size > 1024 * 1024) throw Error();
    return result(true, readText(file, stat.size));
  }
  let text = args.text;
  if (name === "edit_file") {
    if (!stat || stat.size > 1024 * 1024) throw Error();
    const source = readText(file, stat.size);
    if (Buffer.byteLength(source) !== stat.size) throw Error();
    const at = source.indexOf(args.before);
    if (at < 0 || at !== source.lastIndexOf(args.before)) return result(false, "Expected one literal match");
    text = source.slice(0, at) + args.after + source.slice(at + args.before.length);
  }
  const temp = join(path, "." + randomUUID());
  writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
  chmodSync(temp, stat?.mode && stat.mode & 0o111 ? 0o770 : 0o660);
  renameSync(temp, file);
  return result(true, "Written " + Buffer.byteLength(text) + " bytes");
}

// RLIMIT_AS applies per process and includes the space reserved by V8.
// Watch real aggregate use separately, including forked processes.
function withinResidentLimit() {
  let kib = 0;
  try {
    for (const pid of readdirSync("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        const status = readFileSync("/proc/" + pid + "/status", "utf8");
        if (/^Uid:\s+1001\s/m.test(status)) kib += Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? 0);
      } catch (error) {
        if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
      }
    }
    return kib <= 384 * 1024;
  } catch {
    return false;
  }
}

async function execute(root: string, command: string, signal: AbortSignal, stdin?: Buffer) {
  if (process.platform !== "linux" || process.arch !== "x64" || root !== workspaceRoot) throw Error();
  signal.throwIfAborted();
  const child = spawn("/usr/local/bin/vela-workbench", [command], {
    env: {},
    cwd: "/",
    stdio: ["pipe", "pipe", "pipe", "pipe"],
  });
  const control = child.stdio[3]!;
  const cancel = () => control.destroy();
  signal.addEventListener("abort", cancel, { once: true });
  const memory = setInterval(() => {
    if (!withinResidentLimit()) cancel();
  }, 100);
  const chunks: Buffer[] = [];
  let size = 0;
  function collect(chunk: Buffer) {
    if (size < 4096) chunks.push(chunk.subarray(0, 4096 - size));
    size += chunk.length;
    if (size > 1024 * 1024) cancel();
  }
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  child.stdin.on("error", () => {});
  control.on("error", () => {});
  child.stdin.end(stdin);
  const code = await new Promise<number | null>((resolve) => {
    child.on("error", () => resolve(null));
    child.on("close", resolve);
  });
  clearInterval(memory);
  signal.removeEventListener("abort", cancel);
  signal.throwIfAborted();
  if (code === null || code === 125) return result(false, "Command unavailable or exited 125");
  return result(code === 0, "exit " + code + "\n" + Buffer.concat(chunks).toString(), size > 4096);
}

export class Workbench {
  #root: string;
  #signal: AbortSignal;
  #policy: ToolPolicy;
  #busy = false;
  #written = false;
  constructor(root: string, signal: AbortSignal, policy: ToolPolicy = {}) {
    this.#root = root;
    this.#signal = signal;
    this.#policy = policy;
  }
  async call(name: string, value: unknown) {
    const { readOnly, approve, download } = this.#policy;
    const signal = this.#signal;
    signal.throwIfAborted();
    if (this.#busy || (readOnly && !["read_file", "list_files"].includes(name)))
      return result(false, "Denied");
    this.#busy = true;
    try {
      if (name === "write_output") {
        if (this.#written) throw Error();
        this.#written = true;
        return writeOutput(this.#root, value);
      }
      const args = projectArgs(name, value);
      if (name !== "run_shell" && name !== "https_get" && name !== "npm_install" && name !== "npm_ci")
        return files(this.#root, name, args);
      const locked = name === "npm_ci" ? prepareLock(this.#root, args.path) : undefined;
      if ((await approve?.(Object.freeze({ name, arguments: locked?.approval ?? args }), signal)) !== true)
        return result(false, "Approval denied");
      signal.throwIfAborted();
      if (name === "run_shell") return await execute(this.#root, args.command, signal);
      if (!download) throw Error();
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(locked ? 45000 : 15000)]);
      if (locked) {
        const payload = await locked.fetchLocked(download, timeout);
        return await execute(this.#root, offlineCi(), signal, payload);
      }
      if (name === "https_get") {
        const data = await download(args.url, timeout);
        timeout.throwIfAborted();
        if (data.length > downloadBytes) throw Error();
        return result(true, new TextDecoder("utf-8", { fatal: true }).decode(data));
      }
      const [pkg, version] = args.package.split("@");
      const path = "/" + pkg + "/-/" + pkg + "-" + version + ".tgz";
      const data = await tarball(path, download, timeout);
      // Keep npm away from untrusted project config, lockfiles, caches and
      // scripts. Only the exact package is promoted to the workspace.
      const stage = "/tmp/" + randomUUID();
      return await execute(
        this.#root,
        `set -e
mkdir ${stage}
trap 'rm -rf ${stage}' EXIT
cd ${stage}
export HOME=${stage}
cat > pkg.tgz
npm install --offline --ignore-scripts --no-audit --no-fund --no-save --no-package-lock --prefix . ./pkg.tgz
node -e 'const p=JSON.parse(require("node:fs").readFileSync("node_modules/${pkg}/package.json")); if(p.name!=="${pkg}"||p.version!=="${version}")process.exit(1)'
test ! -L /workspace/node_modules
mkdir -p /workspace/node_modules
mv -T node_modules/${pkg} /workspace/node_modules/${pkg}`,
        signal,
        data,
      );
    } catch {
      signal.throwIfAborted();
      return result(false, "Tool failed or input invalid");
    } finally {
      this.#busy = false;
    }
  }
}
