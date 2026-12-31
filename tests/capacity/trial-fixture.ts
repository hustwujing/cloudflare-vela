import { runInDurableObject } from "cloudflare:test";
import type { CapacityDO } from "../../src/index";

// A reconciled prior balance without issuing a large number of model calls.
// Exercise real triggers on the first hold, then advance the aggregate counts.
export async function trialBalance(
  capacity: DurableObjectStub<CapacityDO>,
  ref: { ownerId: string; turnId: string; generation: number; threadId: string },
  calls: number, amount: number, segment = 0,
) {
  const day = new Date().toISOString().slice(0, 10);
  await runInDurableObject(capacity, (_, { storage: { sql } }) => {
    const id = "turn-" + ref.turnId + "-g" + ref.generation;
    sql.exec("INSERT OR IGNORE INTO container_reservations VALUES(?,?,?,?,?,1)",
      id, ref.ownerId, ref.threadId, ref.turnId, ref.generation);
    sql.exec("INSERT INTO trial_calls VALUES(?,?)", day, segment ? ref.turnId : "earlier");
    sql.exec("INSERT INTO model_reservations VALUES(?,?,?,?,?)", "history", id, day, Math.max(1, amount), amount);
    for (const owner of ["", ref.ownerId]) sql.exec("INSERT INTO budgets VALUES(?,?,?)", day, owner, amount);
    sql.exec("UPDATE trial_days SET calls=?,requests=? WHERE day=?", calls, calls, day);
    if (segment) sql.exec("UPDATE trial_segments SET calls=? WHERE turn_id=?", segment, ref.turnId);
  });
}
