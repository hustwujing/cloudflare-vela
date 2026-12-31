// This runner never participates in npm test/check. It requires an explicit staging opt-in.
import { statSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { origin } from "./parallel.mjs";

import { preflight, reconcile } from "./dag/ledger.mjs";
import { names } from "./lifecycle.mjs";
const [suite, batch, ...selection] = process.argv.slice(2);
if (
  !["parallel", "lifecycle"].includes(suite) ||
  process.env.VELA_TARGET !== "staging" ||
  process.env.VELA_LIVE !== "explicit" ||
  !process.env.VELA_GATE_FILE ||
  !/^[a-z0-9][a-z0-9-]{2,48}$/.test(batch ?? "") ||
  selection.some((name) => suite !== "lifecycle" || !names.includes(name)) ||
  new Set(selection).size !== selection.length ||
  process.env.DEBUG ||
  process.env.NODE_DEBUG ||
  process.env.PWDEBUG
) {
  console.error(
    "Choose parallel or lifecycle and a fresh run label, set VELA_TARGET=staging VELA_LIVE=explicit VELA_GATE_FILE to your staging gate file.",
  );
  process.exit(2);
}
process.umask(0o077);
if (statSync(process.env.VELA_GATE_FILE).mode & 0o077) throw Error("gate file must be private");
const code = readFileSync(process.env.VELA_GATE_FILE, "utf8").trim();
if (!/^[a-f0-9]{48}$/.test(code)) throw Error("gate configuration missing");
const dir = resolve(".data/live", suite + "-" + batch);
mkdirSync(resolve(".data/live"), { recursive: true, mode: 0o700 });
mkdirSync(dir, { mode: 0o700 });
const started = Date.now(),
  events = [];
const save = (name, data) =>
  writeFileSync(resolve(dir, name + ".json"), JSON.stringify(data), {
    mode: 0o600,
  });
function note(event) {
  const row = { at: new Date().toISOString(), ...event };
  events.push(row);
  save("steps", events);
  console.log(JSON.stringify(row));
}
console.log(dir);
const send = async (url, init = {}) => {
  const u = new URL(url);
  if (
    u.origin !== origin ||
    u.username ||
    u.password ||
    (!u.pathname.startsWith("/api/") && u.pathname !== "/internal/unlock")
  )
    throw Error("verify:untrusted route");
  return fetch(u, {
    ...init,
    redirect: "manual",
    signal: init.signal ?? AbortSignal.timeout(15000),
  });
};
let before,
  data,
  passed = false;
try {
  before = preflight(dir);
  note({ preflight: true, day: before.day, calls: before.calls, estimatedMicroUsd: before.total });
  const health = await fetch(origin + "/health", {
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (!health.ok || (await health.json()).status !== "ok") throw Error("verify:health");
  const { verify } = await import("./" + suite + ".mjs");
  await verify(
    code,
    send,
    note,
    (s) => {
      data = s;
      save("private", s);
    },
    selection.length ? selection : undefined,
  );
  if (
    !events.at(-1)?.ok ||
    events.some((e) => e.cleanupPending || e.stopUnconfirmed || e.receiptSaveFailed || e.logoutFailed)
  )
    throw Error("verify:incomplete cleanup");
  passed = true;
} catch (e) {
  const reason = /^verify:[\w .:/-]{1,96}$/.test(e?.message) ? e.message : "transport or unexpected failure";
  note({ failure: reason });

  process.exitCode = 1;
} finally {
  if (before) {
    const observed = data?.snapshots?.final ?? data?.snapshots?.observe ?? [];
    const roots =
      data?.captures ??
      (data?.refs ?? []).flatMap((r, i) => (observed[i] ? [{ ...r, view: observed[i] }] : []));
    try {
      const ledger = await reconcile(dir, before, roots);
      save("ledger", ledger);
      note({ ledger });
      const fileOnly = suite === "lifecycle" && selection.length === 1 && selection[0] === "file-validation";
      if (!ledger.isolated || !ledger.idle || (!fileOnly && (!data || !roots.length))) {
        note({ failure: "missing evidence or unrelated activity" });
        passed = false;
      }
    } catch {
      note({ failure: "ledger could not be reconciled" });
      passed = false;
    }
  }
  save("result", { ok: passed, elapsedMs: Date.now() - started });
  if (!passed) process.exitCode = 1;
}
