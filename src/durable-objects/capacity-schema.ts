import { migrate } from "./migrations";

export function migrateCapacity(storage: DurableObjectStorage) {
  // Version 1 also adopts existing unversioned tables in place.
  migrate(storage, "Capacity", [`
      CREATE TABLE IF NOT EXISTS execution_control (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
      );
      INSERT OR IGNORE INTO execution_control VALUES (1, 1);

      CREATE TABLE IF NOT EXISTS container_reservations (
        reservation_id TEXT PRIMARY KEY NOT NULL,
        owner_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation > 0),
        released INTEGER NOT NULL DEFAULT 0 CHECK (released IN (0, 1)),
        UNIQUE (turn_id, generation)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS active_owner ON container_reservations(owner_id)
        WHERE released = 0;

      CREATE TABLE IF NOT EXISTS model_reservations (
        request_id TEXT PRIMARY KEY NOT NULL,
        reservation_id TEXT NOT NULL REFERENCES container_reservations(reservation_id),
        day TEXT NOT NULL,
        reserved INTEGER NOT NULL CHECK (reserved > 0),
        actual INTEGER CHECK (actual BETWEEN 0 AND reserved)
      );

      CREATE INDEX IF NOT EXISTS model_day ON model_reservations(day);
      CREATE TABLE IF NOT EXISTS trial_calls (day TEXT NOT NULL, turn_id TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS trial_day ON trial_calls(day);
      CREATE INDEX IF NOT EXISTS trial_turn ON trial_calls(turn_id);

      -- Empty owner is the global counter. Other rows are per user.
      CREATE TABLE IF NOT EXISTS budgets (
        day TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        micro_usd INTEGER NOT NULL CHECK (micro_usd >= 0),
        PRIMARY KEY (day, owner_id)
      );
  `,`
    DROP INDEX IF EXISTS active_owner;
    CREATE UNIQUE INDEX IF NOT EXISTS active_primary ON container_reservations(owner_id)
      WHERE released = 0 AND thread_id NOT GLOB 'node-*';
  `,`
    -- Holds, provisional charges and verified receipts are append-only. Older
    -- money-only reservations stay intact and retain their UTC-day limits.
    CREATE TABLE IF NOT EXISTS token_holds (
      request_id TEXT PRIMARY KEY REFERENCES model_reservations(request_id),
      owner_id TEXT NOT NULL, root_thread TEXT NOT NULL, root_turn TEXT NOT NULL,
      version INTEGER NOT NULL, node_id TEXT NOT NULL, model TEXT NOT NULL,
      estimated_input INTEGER NOT NULL, output_limit INTEGER NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS token_root ON token_holds(owner_id, root_thread, root_turn);
    CREATE INDEX IF NOT EXISTS model_container ON model_reservations(reservation_id);
    CREATE TABLE IF NOT EXISTS token_estimates (
      request_id TEXT PRIMARY KEY REFERENCES token_holds(request_id), created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS token_receipts (
      request_id TEXT PRIMARY KEY REFERENCES token_holds(request_id), created_at INTEGER NOT NULL,
      ordinary INTEGER NOT NULL, cached INTEGER NOT NULL, cache_write INTEGER NOT NULL,
      output INTEGER NOT NULL, charge INTEGER NOT NULL, micro_usd INTEGER NOT NULL
    );
  `,`
    CREATE TABLE IF NOT EXISTS model_attempts (
      request_id TEXT PRIMARY KEY REFERENCES token_holds(request_id),
      transport TEXT NOT NULL, simulated INTEGER NOT NULL, continuation TEXT,
      response_at INTEGER, ended_at INTEGER, status TEXT, action TEXT, adapter TEXT
    );
  `,`
    DROP INDEX IF EXISTS active_primary;
    CREATE UNIQUE INDEX IF NOT EXISTS active_primary_thread ON container_reservations(thread_id)
      WHERE released = 0 AND thread_id NOT GLOB 'node-*';
    CREATE INDEX IF NOT EXISTS active_containers ON container_reservations(owner_id, thread_id)
      WHERE released = 0;
    CREATE TABLE IF NOT EXISTS account_priority (
      owner_id TEXT PRIMARY KEY, priority INTEGER NOT NULL CHECK(priority BETWEEN 1 AND 3)
    );
    CREATE TABLE IF NOT EXISTS capacity_queue (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT UNIQUE NOT NULL,
      generation INTEGER NOT NULL, priority INTEGER NOT NULL CHECK(priority BETWEEN 1 AND 3),
      queued_at INTEGER NOT NULL, deadline INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS waiting_owner ON capacity_queue(owner_id);
  `,`
    -- Reconcile historical rows once. Transactions subsequently maintain
    -- counts and costs independently of the authoritative money counters.
    CREATE TABLE IF NOT EXISTS trial_days(
      day TEXT PRIMARY KEY, calls INTEGER NOT NULL DEFAULT 0, requests INTEGER NOT NULL DEFAULT 0,
      total INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS trial_segments(turn_id TEXT PRIMARY KEY, calls INTEGER NOT NULL);
    INSERT OR REPLACE INTO trial_days(day,calls)
      SELECT day,count(*) FROM trial_calls GROUP BY day;
    INSERT INTO trial_days(day,requests,total)
      SELECT day,count(*),sum(coalesce(actual,reserved)) FROM model_reservations GROUP BY day
      ON CONFLICT(day) DO UPDATE SET requests=excluded.requests,total=excluded.total;
    INSERT OR REPLACE INTO trial_segments SELECT turn_id,count(*) FROM trial_calls GROUP BY turn_id;
    CREATE TRIGGER IF NOT EXISTS trial_add AFTER INSERT ON trial_calls BEGIN
      INSERT INTO trial_days(day,calls) VALUES(new.day,1)
        ON CONFLICT(day) DO UPDATE SET calls=calls+1;
      INSERT INTO trial_segments VALUES(new.turn_id,1)
        ON CONFLICT(turn_id) DO UPDATE SET calls=calls+1;
    END;
    CREATE TRIGGER IF NOT EXISTS trial_remove AFTER DELETE ON trial_calls BEGIN
      UPDATE trial_days SET calls=calls-1 WHERE day=old.day;
      UPDATE trial_segments SET calls=calls-1 WHERE turn_id=old.turn_id;
    END;
    CREATE TRIGGER IF NOT EXISTS trial_immutable BEFORE UPDATE ON trial_calls BEGIN
      SELECT RAISE(ABORT,'immutable_trial_call');
    END;
    CREATE TRIGGER IF NOT EXISTS model_hold AFTER INSERT ON model_reservations BEGIN
      INSERT INTO trial_days(day,requests,total) VALUES(new.day,1,coalesce(new.actual,new.reserved))
        ON CONFLICT(day) DO UPDATE SET requests=requests+1,total=total+excluded.total;
    END;
    CREATE TRIGGER IF NOT EXISTS model_charge AFTER UPDATE ON model_reservations BEGIN
      SELECT RAISE(ABORT,'immutable_model_day') WHERE old.day!=new.day;
      UPDATE trial_days SET total=total-coalesce(old.actual,old.reserved)+coalesce(new.actual,new.reserved)
        WHERE day=old.day;
    END;
    CREATE TRIGGER IF NOT EXISTS model_remove AFTER DELETE ON model_reservations BEGIN
      UPDATE trial_days SET requests=requests-1,total=total-coalesce(old.actual,old.reserved)
        WHERE day=old.day;
    END;
  `,`
    CREATE TABLE IF NOT EXISTS model_attempt_reasons (
      request_id TEXT PRIMARY KEY REFERENCES model_attempts(request_id),
      reason TEXT NOT NULL
    );
  `]);
}
