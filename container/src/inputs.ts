import { createHash, randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, renameSync, rmSync, rmdirSync, unlinkSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";

const chunkSize = 8 * 1024 * 1024;
const checksum = /^[a-f0-9]{64}$/;
type Input = { path: string; size: number; parts?: string[]; sha256?: string };
function valid(file: Input, batch: string) {
  const { path, size, sha256, parts } = file;
  const [root, group, index, ...rest] = path.split("/");
  if (root === "inbox") {
    if (group !== batch || !/^(0[1-9]|10)$/.test(index) || rest.length !== 1) return false;
  } else if (
    batch !== "current" ||
    (root !== "project" && (root !== "upstream" || !index || !/^[a-zA-Z0-9_-]{1,32}$/.test(group)))
  )
    return false;
  if (
    !group ||
    !path.isWellFormed() ||
    Buffer.byteLength(path) > 600 ||
    /[\\:\x00-\x1f\x7f\ufffd]/u.test(path) ||
    path.split("/").some((p) => !p || p === "." || p === ".." || Buffer.byteLength(p) > 255)
  )
    return false;
  return (
    Number.isSafeInteger(size) &&
    size >= 0 &&
    size <= 64 * chunkSize &&
    (parts
      ? Array.isArray(parts) &&
        parts.length === Math.ceil(size / chunkSize) &&
        parts.every((p) => checksum.test(p))
      : !!sha256 && checksum.test(sha256))
  );
}

// Called only while the jail is idle. No other writer can replace an ancestor.
function parent(root: string, name: string, create = true) {
  let dir = root;
  for (const part of name.split("/").slice(0, -1)) {
    if (!part || part === "." || part === "..") throw Error("invalid_input");
    dir = join(dir, part);
    if (create && !lstatSync(dir, { throwIfNoEntry: false })) {
      mkdirSync(dir);
      chmodSync(dir, 0o770);
    }
    if (!lstatSync(dir).isDirectory()) throw Error("unsafe_input");
  }
  return dir;
}
function prune(dir: string, root: string) {
  while (dir !== root) {
    try {
      rmdirSync(dir);
    } catch {
      break;
    }
    dir = dirname(dir);
  }
}
// Only files tracked by the successful snapshot may be replaced. Keep
// node_modules, unrelated directories and the rest of the workspace intact.
export function clearTracked(root: string, paths: string[]) {
  for (const path of paths) {
    if (!valid({ path: "project/" + path, size: 0, parts: [] }, "current")) throw Error("invalid_project");
    const dir = parent(root, "project/" + path, false);
    const target = join(root, "project", path);
    const stat = lstatSync(target);
    if (!stat.isFile() || stat.nlink !== 1) throw Error("unsafe_project");
    unlinkSync(target);
    prune(dir, join(root, "project"));
  }
}
function temporary(paths: string[]) {
  return new Set(
    paths
      .filter((p) => p.startsWith("inbox/") || p.startsWith("upstream/"))
      .map((p) => p.split("/").slice(0, 2).join("/")),
  );
}
// Batch and node directories are exclusively reserved before the first write.
export function clearTemporary(root: string, paths: string[]) {
  for (const dir of temporary(paths)) {
    const top = join(root, dir.split("/")[0]);
    if (lstatSync(top, { throwIfNoEntry: false })?.isDirectory()) {
      rmSync(join(root, dir), { recursive: true, force: true });
      prune(top, root);
    }
  }
}
async function receive(response: Response, length: number, exact = true) {
  if (!response.body) throw Error("invalid_input");
  const buffer = Buffer.alloc(length);
  let offset = 0;
  for await (const chunk of response.body) {
    if (offset + chunk.length > length) throw Error("invalid_input");
    buffer.set(chunk, offset);
    offset += chunk.length;
  }
  if (exact && offset !== length) throw Error("short_input");
  return buffer.subarray(0, offset);
}

export async function materializeInputs(
  root: string,
  batch: string,
  token: string,
  signal: AbortSignal,
  send = fetch,
  progress: (bytes: number, total: number) => void = () => {},
) {
  if (!/^(current|[a-f0-9-]{36})$/.test(batch)) throw Error("invalid_input");
  const read = async (length: number, index?: number, part?: number) => {
    for (let i = 0; ; i++) {
      signal.throwIfAborted();
      let status = 0;
      try {
        const response = await send("https://ai.vela.internal/v1/inputs", {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
          headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify({ batch, index, part }),
        });
        status = response.status;
        if (status === 200) return await receive(response, length, index !== undefined);
        await response.body?.cancel();
      } catch {}
      if (i >= 2 || (status >= 400 && status < 500)) throw Error("input_unavailable");
    }
  };
  const files: Input[] = JSON.parse((await read(512 * 1024)).toString("utf8"));
  if (!Array.isArray(files) || files.length > 298 || files.some((f) => !valid(f, batch)))
    throw Error("invalid_input");
  const total = files.reduce((n, f) => n + f.size, 0);
  if (total > 12 * 1024 ** 3) throw Error("invalid_input");
  let bytes = 0;
  const installed: string[] = [];
  const paths = files.map((f) => f.path);
  for (const dir of temporary(paths)) {
    parent(root, dir);
    if (lstatSync(join(root, dir), { throwIfNoEntry: false })) throw Error("input_conflict");
  }
  try {
    for (const [index, file] of files.entries()) {
      signal.throwIfAborted();
      const dir = parent(root, file.path);
      const dest = join(root, file.path);
      if (lstatSync(dest, { throwIfNoEntry: false })) throw Error("input_conflict");
      const temp = join(dir, "." + randomUUID());
      const handle = await open(temp, "wx", 0o600);
      try {
        const hash = createHash("sha256");
        for (let part = 0; part * chunkSize < file.size; part++) {
          const chunk = await read(Math.min(chunkSize, file.size - part * chunkSize), index, part);
          signal.throwIfAborted();
          if (file.parts && createHash("sha256").update(chunk).digest("hex") !== file.parts[part])
            throw Error("input_checksum");
          hash.update(chunk);
          await handle.writeFile(chunk);
          bytes += chunk.length;
          progress(bytes, total);
        }
        if (file.sha256 && file.sha256 !== hash.digest("hex")) throw Error("input_checksum");
        if ((await handle.stat()).size !== file.size) throw Error("short_input");
        await handle.chmod(0o660);
        await handle.close();
        renameSync(temp, dest);
        installed.push(dest);
      } finally {
        await handle.close();
        rmSync(temp, { force: true });
      }
    }
    signal.throwIfAborted();
    return paths;
  } catch (error) {
    for (const path of installed) rmSync(path, { force: true });
    clearTemporary(root, paths);
    throw error;
  }
}
