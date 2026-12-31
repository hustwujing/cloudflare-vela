import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { budget, MODEL } from "./guards.mjs";
import { check, wait } from "./browser.mjs";

const today = () => new Date().toISOString().slice(0, 10);

// Accounting settles before the adapter records its decision. A remote export
// can show the first write alone. Only reread that specific incomplete state.
export function waitingForObservation(row, round) {
  return (
    row.adapter === null &&
    ["accepted", "rejected"].includes(round.adapter) &&
    ["status", "action", "endedAt"].every((k) => row[k] === round[k])
  );
}

// Read only aggregate occupancy and receipts for the fresh QA turns. Never
// print the CLI response or retain a dump of the shared staging account.
function snapshot(dir, roots) {
  const out = resolve(dir, "capacity.sqlite");
  let db;
  try {
    execFileSync(
      resolve("node_modules/.bin/cf"),
      [
        "durable-objects",
        "export",
        "--worker",
        "vela-staging",
        "--class",
        "CapacityDO",
        "--name",
        "global",
        "-o",
        out,
      ],
      { stdio: "ignore", timeout: 45000 },
    );
    db = new DatabaseSync(out, { readOnly: true });
    const one = (q, ...args) => db.prepare(q).get(...args);
    const day = today();
    const { calls, requests, total } = one(
      "SELECT calls,requests,total FROM trial_days WHERE day=?",
      day,
    ) ?? {
      calls: 0,
      requests: 0,
      total: 0,
    };
    check(
      calls === requests &&
        total === (one("SELECT micro_usd cost FROM budgets WHERE day=? AND owner_id=''", day)?.cost ?? 0),
      "ledger",
    );
    const idle = one(
      `SELECT enabled=1 AND NOT EXISTS(SELECT 1 FROM capacity_queue)
      AND NOT EXISTS(SELECT 1 FROM container_reservations WHERE released=0)
      AND NOT EXISTS(SELECT 1 FROM model_reservations WHERE day=? AND actual IS NULL) ok
      FROM execution_control`,
      day,
    ).ok;
    let verified = 0,
      cost = 0;
    for (const { threadId, turnId, view } of roots) {
      const rows = db
        .prepare(
          `SELECT h.model,h.node_id node,a.status,a.action,a.simulated,a.adapter,
        h.created_at startedAt,a.ended_at endedAt,r.charge weighted,r.micro_usd microUsd,m.actual
        FROM token_holds h JOIN model_reservations m USING(request_id)
        JOIN model_attempts a USING(request_id) LEFT JOIN token_receipts r USING(request_id)
        WHERE h.root_thread=? AND h.root_turn=? ORDER BY h.rowid`,
        )
        .all(threadId, turnId);
      if (rows.length < view.rounds.length || rows.some((r) => r.actual === null)) continue;
      check(rows.length === view.rounds.length, "extra-permit");
      if (rows.some((row, i) => waitingForObservation(row, view.rounds[i]))) continue;
      for (const [i, row] of rows.entries()) {
        const round = view.rounds[i];
        check(
          row.model === MODEL &&
            row.simulated === 0 &&
            row.actual === row.microUsd &&
            (row.node || null) === round.nodeId &&
            ["status", "action", "adapter", "startedAt", "endedAt", "weighted", "microUsd"].every(
              (k) => row[k] === round[k],
            ),
          "receipt-mismatch",
        );
        cost += row.actual;
      }
      verified++;
    }
    return { day, calls, total, idle: !!idle, verified, cost };
  } finally {
    db?.close();
    rmSync(out, { force: true });
  }
}

export function preflight(dir) {
  const before = snapshot(dir, []);
  check(
    before.idle && before.calls + budget <= 320000 && before.total + budget * 2356 <= 219000000,
    "not-idle-or-insufficient-budget",
  );
  return before;
}
export async function reconcile(dir, before, roots) {
  const count = roots.reduce((n, t) => n + t.view.rounds.length, 0);
  for (let i = 0; i < 8; i++) {
    const result = snapshot(dir, roots);
    check(result.day === before.day, "utc-day-changed");
    if (result.idle && result.verified === roots.length) {
      return {
        idle: true,
        matched: result.verified,
        calls: count,
        cost: result.cost,
        isolated: result.calls === before.calls + count && result.total === before.total + result.cost,
      };
    }
    await wait(15000);
  }
  check(false, "ledger-not-current");
}
