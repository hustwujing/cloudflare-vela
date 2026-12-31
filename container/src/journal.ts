import type { DatabaseSync } from "node:sqlite";
import type { PublicRuntimeEvent } from "./events.ts";

export function atomic<T>(db: DatabaseSync, fn: () => T) {
  db.exec("SAVEPOINT change");
  try {
    const value = fn();
    db.exec("RELEASE change");
    return value;
  } catch (error) {
    db.exec("ROLLBACK TO change; RELEASE change");
    throw error;
  }
}

export class EventJournal {
  #db: DatabaseSync;
  #id: string;
  constructor(db: DatabaseSync, id: string) {
    this.#db = db;
    this.#id = id;
    db.exec(`CREATE TABLE IF NOT EXISTS cursors(id TEXT PRIMARY KEY, seq INTEGER, pending INTEGER);
      CREATE TABLE IF NOT EXISTS journal(id TEXT, seq INTEGER, body TEXT, PRIMARY KEY(id,seq))`);
    db.prepare("INSERT OR IGNORE INTO cursors VALUES(?,0,0)").run(id);
  }
  append(event: PublicRuntimeEvent) {
    const body = JSON.stringify(event);
    const size = Buffer.byteLength(body);
    // Keep room for the failure terminal when a disconnected receiver exhausts the buffer.
    const limit = 4 * 1024 * 1024 + (event.type === "execution_terminal" ? 1024 : 0);
    atomic(this.#db, () => {
      const row = this.#db
        .prepare(
          `UPDATE cursors SET seq=seq+1,pending=pending+?
        WHERE id=? AND pending+?<=? RETURNING seq`,
        )
        .get(size, this.#id, size, limit);
      if (!row || size > 65536) throw Error("event buffer exhausted");
      this.#db.prepare("INSERT INTO journal VALUES(?,?,?)").run(this.#id, row.seq, body);
    });
  }
  readUnacknowledged() {
    return this.#db
      .prepare("SELECT seq,body FROM journal WHERE id=? ORDER BY seq LIMIT 32")
      .all(this.#id)
      .map((row) => ({
        sourceSequence: Number(row.seq),
        event: JSON.parse(String(row.body)) as PublicRuntimeEvent,
      }));
  }
  acknowledge(seq: number) {
    if (!Number.isSafeInteger(seq) || seq < 0) throw Error("invalid ACK");
    atomic(this.#db, () => {
      const updated = this.#db
        .prepare(
          `UPDATE cursors SET pending=pending-
        (SELECT coalesce(sum(length(CAST(body AS BLOB))),0) FROM journal WHERE id=? AND seq<=?)
        WHERE id=? AND seq>=?`,
        )
        .run(this.#id, seq, this.#id, seq);
      if (!updated.changes) throw Error("invalid ACK");
      this.#db.prepare("DELETE FROM journal WHERE id=? AND seq<=?").run(this.#id, seq);
    });
  }
}
