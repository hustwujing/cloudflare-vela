import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { EventJournal } from "../src/journal.ts";

test("restart preserves sequence and ACK compacts only committed prefix", (t) => {
  const dir = mkdtempSync("../.data/runtime-");
  t.after(() => rmSync(dir, { recursive: true }));
  let db = new DatabaseSync(dir + "/db");
  let journal = new EventJournal(db, "id");
  const event = { type: "public_text_delta", delta: "hello" } as const;
  journal.append(event);
  journal.append(event);
  journal.acknowledge(1);
  db.close();
  db = new DatabaseSync(dir + "/db");
  journal = new EventJournal(db, "id");
  assert.deepEqual(journal.readUnacknowledged(), [{ sourceSequence: 2, event }]);
  assert.throws(() => journal.acknowledge(3));
  journal.acknowledge(2);
  assert.deepEqual(journal.readUnacknowledged(), []);
  journal.append(event);
  assert.equal(journal.readUnacknowledged()[0].sourceSequence, 3);
  db.close();
});
