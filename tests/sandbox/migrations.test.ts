import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { migrateCapacity } from "../../src/durable-objects/capacity-schema";
import { migrateSandbox } from "../../src/durable-objects/sandbox-schema";
import { fixture } from "./fixture";

it.each(["capacity", "sandbox"])("adopts unversioned %s state and rejects future versions", async kind => {
  const f = await fixture();
  await f.stub.ensureRunning(f.input);
  await f.capacity.setExecutionEnabled(false);
  const capacity = kind === "capacity";
  const migrate = capacity ? migrateCapacity : migrateSandbox;
  const check = (_: unknown, { storage }: DurableObjectState) => {
    const sql = storage.sql;
    const state = () => sql.exec(capacity ? "SELECT * FROM execution_control" : "SELECT * FROM sandbox_state").one();
    const before = state();
    sql.exec("DROP TABLE IF EXISTS _schema_migrations");
    migrate(storage);
    migrate(storage);
    expect(state()).toEqual(before);
    expect(sql.exec("SELECT version FROM _schema_migrations").toArray()).toEqual(capacity ? [{version:1},{version:2},{version:3},{version:4},{version:5},{version:6},{version:7}] : [{version:1}]);
    sql.exec("INSERT INTO _schema_migrations VALUES(8)");
    expect(() => migrate(storage)).toThrow(/Unsupported/);
  };
  if (capacity) await runInDurableObject(f.capacity, check);
  else await runInDurableObject(f.stub, check);
});
