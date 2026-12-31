import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { Failure, check, session } from "./browser.mjs";
import { budget, scenarios, standard } from "./guards.mjs";
import { journey } from "./journeys.mjs";
import { preflight, reconcile } from "./ledger.mjs";

const [batch, ...selection] = process.argv.slice(2);
const target = selection.length ? selection : standard;
if (
  process.env.VELA_LIVE !== "explicit" ||
  process.env.VELA_TARGET !== "staging" ||
  !process.env.VELA_GATE_FILE ||
  !/^[a-z0-9][a-z0-9-]{2,47}$/.test(batch ?? "") ||
  new Set(target).size !== target.length ||
  target.some((n) => !Object.hasOwn(scenarios, n)) ||
  process.env.DEBUG ||
  process.env.PWDEBUG ||
  process.env.NODE_DEBUG
) {
  console.error("Opt in to staging only, supply a private gate file and a new run label. See README.md.");
  process.exit(2);
}
process.umask(0o077);
const dir = resolve(".data/live/dag", batch);
const events = [],
  roots = [];
let browser,
  owner,
  other,
  before,
  active,
  completed = 0;
function note(data) {
  const row = { at: new Date().toISOString(), ...data };
  events.push(row);
  writeFileSync(resolve(dir, "results.json"), JSON.stringify(events, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(row));
}
function failure(error) {
  process.exitCode = 1;
  note({ case: active, failure: error instanceof Failure ? error.message : "transport-or-runtime" });
}

async function run() {
  const path = process.env.VELA_GATE_FILE;
  check((statSync(path).mode & 0o077) === 0, "gate-permissions");
  const gate = readFileSync(path, "utf8").trim();
  check(/^[a-f0-9]{48}$/.test(gate), "gate-format");
  before = preflight(dir);
  note({ preflight: true, day: before.day, calls: before.calls, cost: before.total });
  browser = await chromium.launch({ headless: true });
  owner = await session(browser, gate);
  other = await session(browser, gate);
  for (const name of target) {
    active = name;
    check(roots.reduce((n, x) => n + x.view.rounds.length, 0) + scenarios[name] <= budget, "budget");
    note({ case: name, stage: "start" });
    await journey(name, owner, other, note, (entry) => roots.push(entry));
    completed++;
  }
}

mkdirSync(resolve(".data/live/dag"), { recursive: true, mode: 0o700 });
try {
  mkdirSync(dir, { mode: 0o700 });
} catch {
  console.error("The run directory cannot be created. Never replay a claimed run.");
  process.exit(2);
}
try {
  await run();
} catch (error) {
  failure(error);
} finally {
  let revoked = 0;
  for (const client of [owner, other])
    if (client) {
      try {
        await client.close();
        revoked++;
      } catch {
        failure(new Failure("logout"));
      }
    }
  await browser?.close().catch(() => {
    process.exitCode = 1;
  });
  note({ revoked });
  if (before) {
    try {
      const status = await reconcile(dir, before, roots);
      note({ ledger: status });
      check(status.isolated, "unattributed-usage");
    } catch (error) {
      failure(error);
    }
  }
  note({ completed, ok: !process.exitCode });
}
