import { createHash, randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { downloadBytes } from "./workbench-contract.ts";

type Download = (url: string, signal: AbortSignal) => Promise<Buffer>;
const registries = ["https://registry.npmmirror.com", "https://registry.npmjs.org"];
const version = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const packageName = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,95}$/;

export async function tarball(path: string, download: Download, signal: AbortSignal) {
  const bytes = await download(registries[0] + path, signal).catch(() => {
    signal.throwIfAborted();
    return download(registries[1] + path, signal);
  });
  signal.throwIfAborted();
  if (!bytes.length || bytes.length > downloadBytes) throw Error();
  return bytes;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error();
  return value as Record<string, unknown>;
}

function dependencies(value: unknown) {
  const entries = Object.entries(object(value === undefined ? {} : value)).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  for (const [name, range] of entries) {
    if (
      !packageName.test(name) ||
      typeof range !== "string" ||
      !(range === "*" || version.test(range.replace(/^[~^]/, "")))
    )
      throw Error();
  }
  return Object.fromEntries(entries);
}

function manifest(record: Record<string, unknown>) {
  if (
    [
      "workspaces",
      "peerDependencies",
      "optionalDependencies",
      "overrides",
      "bundledDependencies",
      "bundleDependencies",
      "link",
      "inBundle",
    ].some((k) => Object.hasOwn(record, k))
  )
    throw Error();
  return {
    dependencies: dependencies(record.dependencies),
    devDependencies: dependencies(record.devDependencies),
  };
}

// The caller has validated a relative project path. Never resolve a symlink,
// even when it occurs above one of the two manifests.
function snapshot(root: string, path: string) {
  const parts = path.split("/");
  if (parts.pop() !== "package-lock.json") throw Error();
  let dir = root;
  for (const part of parts) {
    dir = join(dir, part);
    if (!lstatSync(dir).isDirectory()) throw Error();
  }
  if (lstatSync(join(dir, "node_modules"), { throwIfNoEntry: false })) throw Error();
  function read(file: string) {
    const fd = openSync(join(dir, file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024) throw Error();
      const data = readFileSync(fd);
      if (data.length !== stat.size) throw Error();
      return new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(data);
    } finally {
      closeSync(fd);
    }
  }
  return {
    lock: read("package-lock.json"),
    project: read("package.json"),
    directory: join("/workspace", ...parts),
  };
}

// Accept a small npm v3 subset. Regenerate only npm fields needed for offline
// installation. Never give npm the original lockfile, config or project manifest.
export function prepareLock(root: string, path: string) {
  const original = snapshot(root, path);
  const data = object(JSON.parse(original.lock));
  const packages = object(data.packages);
  const project = manifest(object(JSON.parse(original.project)));
  if (
    data.lockfileVersion !== 3 ||
    JSON.stringify(project) !== JSON.stringify(manifest(object(packages[""])))
  )
    throw Error();
  const entries = Object.entries(packages).filter(([key]) => key !== "");
  if (!entries.length || entries.length > 16) throw Error();
  const plan = entries.map(([key, raw], i) => {
    const pkg = object(raw);
    const segments = key.replace(/^node_modules\//, "").split("/node_modules/");
    const name = segments.at(-1)!;
    if (
      !key.startsWith("node_modules/") ||
      segments.length > 8 ||
      segments.some((s) => !packageName.test(s)) ||
      (pkg.name !== undefined && pkg.name !== name) ||
      typeof pkg.version !== "string" ||
      !version.test(pkg.version) ||
      typeof pkg.integrity !== "string" ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(pkg.integrity)
    )
      throw Error();
    const source = "/" + name + "/-/" + name.split("/").at(-1) + "-" + pkg.version + ".tgz";
    if (!registries.some((host) => pkg.resolved === host + source)) throw Error();
    const meta = {
      version: pkg.version,
      integrity: pkg.integrity,
      resolved: "file:pkg-" + i + ".tgz",
      ...manifest(pkg),
    };
    return { key, name, source, meta };
  });
  const approval = Object.freeze({
    path,
    sha256: createHash("sha256").update(original.lock).digest("hex"),
    packageCount: String(plan.length),
  });
  function unchanged() {
    const current = snapshot(root, path);
    if (current.lock !== original.lock || current.project !== original.project) throw Error();
  }
  async function fetchLocked(download: Download, signal: AbortSignal) {
    unchanged();
    const blobs: string[] = [];
    let total = 0;
    for (const { source, meta } of plan) {
      signal.throwIfAborted();
      const bytes = await tarball(source, download, signal);
      total += bytes.length;
      if (
        total > 8 * 1024 * 1024 ||
        "sha512-" + createHash("sha512").update(bytes).digest("base64") !== meta.integrity
      )
        throw Error();
      blobs.push(bytes.toString("base64"));
    }
    unchanged();
    const lock = {
      lockfileVersion: 3,
      packages: { "": project, ...Object.fromEntries(plan.map((p) => [p.key, p.meta])) },
    };
    const payload = {
      project,
      lock,
      blobs,
      directory: original.directory,
      expected: plan.map((p) => [p.key, p.name, p.meta.version]),
    };
    return Buffer.from(JSON.stringify(payload));
  }
  return { approval, fetchLocked };
}

// Data, including every user-selected path, travels on stdin. The only
// interpolated command component is a supervisor-generated scratch directory.
export function offlineCi() {
  const stage = "/tmp/" + randomUUID();
  return `set -e
mkdir ${stage}
trap 'rm -rf ${stage}' EXIT
cd ${stage}
export HOME=${stage}
cat > input.json
node -e '
const fs=require("node:fs");
const {project,lock,blobs}=JSON.parse(fs.readFileSync("input.json"));
fs.writeFileSync("package.json", JSON.stringify(project));
fs.writeFileSync("package-lock.json",JSON.stringify(lock));
blobs.forEach((data,i)=>fs.writeFileSync("pkg-"+i+".tgz",Buffer.from(data,"base64")))'
npm ci --offline --ignore-scripts --no-audit --no-fund --no-bin-links --prefix .
node -e '
const fs=require("node:fs");
const {expected,directory}=JSON.parse(fs.readFileSync("input.json"));
for(const [key,name,version] of expected){
  const p=JSON.parse(fs.readFileSync(key+"/package.json"));
  if(p.name!==name||p.version!==version)process.exit(1);
}
fs.renameSync("node_modules",directory+"/node_modules")'`;
}
