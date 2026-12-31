import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, writeSync } from "node:fs";
import { extname, join } from "node:path";

export interface OutputLimits {
  count: number;
  fileBytes: number;
  totalBytes: number;
}
export const limits: OutputLimits = { count: 20, fileBytes: 100_000_000, totalBytes: 500_000_000 };
export type OutputManifest = Array<{ name: string; size: number; mime: string; sha256: string }>;
const types = new Map(
  Object.entries({
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".pdf": "application/pdf",
    ".csv": "text/csv",
    ".zip": "application/zip",
    ".json": "application/json",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
  }),
);

type OutputSnapshot = Map<string, string>;
type FileVisitor = (name: string, fd: number, size: number, stamp: string) => boolean;

// Both scans pin directory descriptors during the Linux walk. Only selected
// files keep their descriptors open for hashing after supervisor teardown.
function walkOutputs(root: string, onFile: FileVisitor, baseline = false, project = false) {
  if (root.split("/").includes("..")) throw Error("invalid root");
  let entries = 0;
  function visit(path: string, name: string) {
    const stat = lstatSync(path, { bigint: true });
    if (project && stat.isDirectory() && name.split("/").at(-1) === "node_modules") return;
    // Preserve bad entries in place for a corrective turn. Never follow them
    // or relax the independent, strict publication scan.
    if (baseline && !stat.isDirectory() && (!name || !stat.isFile() || stat.nlink !== 1n)) return;
    if (!stat.isFile() && !stat.isDirectory()) throw Error("unsafe output");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let keep = false;
    try {
      const actual = fstatSync(fd, { bigint: true });
      if (stat.ino !== actual.ino || stat.dev !== actual.dev) throw Error("changed output");
      if (actual.isDirectory()) {
        // Every tracked path must remain removable after snapshot restore.
        // A command may create readable, non-writable or sticky directories
        // as uid 1001. Never promote those permissions for uid 1000.
        if (project && !baseline) {
          if (actual.mode & 0o1000n) throw Error("unsafe project directory");
          accessSync(path, constants.W_OK | constants.X_OK);
        }
        const base = process.platform === "linux" ? "/proc/self/fd/" + fd : path;
        for (const part of readdirSync(base)) {
          const child = name ? name + "/" + part : part;
          if (++entries > 2048) throw Error("too many outputs");
          if (Buffer.byteLength(child) > 512 || /[\\\x00-\x1f\x7f\ufffd]/u.test(part)) {
            if (baseline) continue;
            throw Error("invalid output path");
          }
          visit(join(base, part), child);
        }
      } else {
        if (!name || !actual.isFile() || actual.nlink !== 1n) throw Error("invalid output");
        const { dev, ino, size, mtimeNs, ctimeNs } = actual;
        keep = onFile(name, fd, Number(size), [dev, ino, size, mtimeNs, ctimeNs].join(":"));
      }
    } finally {
      if (!keep) closeSync(fd);
    }
  }
  try {
    lstatSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  visit(root, "");
}

// Capture metadata after restore and before starting the agent. Reads do not
// change this stamp. Replacements count even when the bytes are identical.
export function snapshotOutputs(root: string, project = false): OutputSnapshot {
  const before: OutputSnapshot = new Map();
  walkOutputs(
    root,
    (name, _fd, _size, stamp) => {
      before.set(name, stamp);
      return false;
    },
    true,
    project,
  );
  return before;
}

// An optional private directory receives the exact bytes hashed, keyed only by index.
export function discoverOutputs(
  root: string,
  cap = limits,
  stage?: string,
  before?: OutputSnapshot,
  project = false,
): OutputManifest {
  const files: Array<{ name: string; size: number; fd: number }> = [];
  let bytes = 0;
  try {
    walkOutputs(
      root,
      (name, fd, size, stamp) => {
        if (size > cap.fileBytes) throw Error("invalid output");
        if (before?.get(name) === stamp) return false;
        bytes += size;
        if (files.length >= cap.count || bytes > cap.totalBytes) throw Error("invalid output");
        files.push({ name, fd, size });
        return true;
      },
      false,
      project,
    );
    const buffer = Buffer.alloc(65536);
    return files
      .sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)))
      .map(({ fd, size, name }, i) => {
        const hash = createHash("sha256");
        const out = stage ? openSync(join(stage, String(i)), "wx", 0o600) : undefined;
        try {
          let read = 0;
          for (;;) {
            const n = readSync(fd, buffer);
            if (!n) break;
            read += n;
            if (read > size) throw Error("output grew");
            hash.update(buffer.subarray(0, n));
            if (out !== undefined && writeSync(out, buffer, 0, n) !== n) throw Error("incomplete copy");
          }
          if (read !== size) throw Error("output shrank");
          return {
            name,
            size,
            sha256: hash.digest("hex"),
            mime: types.get(extname(name).toLowerCase()) ?? "application/octet-stream",
          };
        } finally {
          if (out !== undefined) closeSync(out);
        }
      });
  } finally {
    for (const { fd } of files) closeSync(fd);
  }
}

// The supervisor must stay responsive to cancellation and health probes while hashing.
export async function stageOutputs(
  root: string,
  stage: string,
  signal: AbortSignal,
  before: OutputSnapshot,
  project = false,
): Promise<OutputManifest> {
  signal.throwIfAborted();
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { root, stage, before, project },
    env: {},
    trackUnmanagedFds: true,
  });
  const abort = () => {
    void worker.terminate();
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await new Promise<OutputManifest>((resolve, reject) => {
      let manifest: OutputManifest | undefined;
      worker.once("message", (value) => {
        manifest = value;
      });
      worker.once("error", reject);
      worker.once("exit", (code) => {
        if (signal.aborted || code !== 0 || !manifest) reject(Error("staging interrupted"));
        else resolve(manifest);
      });
    });
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

if (!isMainThread && parentPort && workerData?.stage) {
  const cap = workerData.project
    ? { count: 128, fileBytes: 512 * 1024 ** 2, totalBytes: 2 * 1024 ** 3 }
    : limits;
  parentPort.postMessage(
    discoverOutputs(workerData.root, cap, workerData.stage, workerData.before, workerData.project),
  );
}
