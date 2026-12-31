import { migrate } from "./migrations";

export function migrateSandbox(storage: DurableObjectStorage) {
  // Version 1 also adopts existing unversioned tables in place.
  migrate(storage, "Sandbox", [`
      CREATE TABLE IF NOT EXISTS sandbox_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        allocation_key TEXT NOT NULL,
        sandbox_generation INTEGER NOT NULL,
        plan TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('planned','starting','ready','stopped')),
        boot_id TEXT,
        warning TEXT
      );
      CREATE TABLE IF NOT EXISTS pending_snapshots (
        allocation_key TEXT PRIMARY KEY, sandbox_generation INTEGER NOT NULL, receipt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS submissions (
        execution_id TEXT PRIMARY KEY, digest TEXT NOT NULL, confirmed INTEGER DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS snapshot_history (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        allocation_key TEXT NOT NULL,
        sandbox_generation INTEGER NOT NULL,
        receipt TEXT NOT NULL,
        UNIQUE(allocation_key, sandbox_generation)
      );
  `]);
}
