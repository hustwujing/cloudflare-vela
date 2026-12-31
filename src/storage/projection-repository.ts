import type { ThreadView } from "../durable-objects/thread-do";

// An irreversible high-water mark survives delayed snapshots and
// out-of-order locator writes. No titles or messages enter D1.
const tombstone = Number.MAX_SAFE_INTEGER;
export type PageKey = { threadId: string; updatedAt: number };
export class ProjectionRepository {
  constructor(private readonly db: D1Database) {}

  async list(ownerId: string, tasks: boolean, after: PageKey | undefined, limit: number) {
    const result = await this.db.prepare(`
      SELECT thread_id AS threadId, updated_at AS updatedAt
      FROM thread_projection WHERE owner_id=? AND event_id < ? AND thread_id NOT GLOB 'node-*'
        AND (length(thread_id)=36 AND substr(thread_id,15,1)='8')=?
        AND (updated_at < ? OR (updated_at=? AND thread_id>?))
      ORDER BY updated_at DESC,thread_id LIMIT ?
    `).bind(ownerId, tombstone, Number(tasks), after?.updatedAt ?? tombstone,
      after?.updatedAt ?? tombstone, after?.threadId ?? "", limit).all<PageKey>();
    return result.results;
  }

  async retire(ownerId: string, threadId: string) {
    await this.db.batch([
      this.db.prepare(`
        INSERT INTO thread_projection(thread_id,owner_id,created_at,updated_at,active_turn_id,event_id)
        SELECT ?,user_id,0,0,NULL,? FROM users WHERE user_id=?
        ON CONFLICT(thread_id) DO UPDATE SET
          active_turn_id=NULL, created_at=0, updated_at=0, event_id=excluded.event_id
        WHERE owner_id=excluded.owner_id
      `).bind(threadId, tombstone, ownerId),
      this.db.prepare(`DELETE FROM turn_locator WHERE thread_id=? AND EXISTS (
        SELECT 1 FROM thread_projection WHERE owner_id=? AND thread_id=? AND event_id=?
      )`).bind(threadId, ownerId, threadId, tombstone),
    ]);
  }

  async ownsAll(ownerId: string, ids: string[]) {
    const rows = await this.db.prepare(`
      SELECT count(*) n FROM thread_projection WHERE owner_id=? AND event_id < ?
        AND thread_id IN (${ids.map(() => "?").join(",")})
    `).bind(ownerId, tombstone, ...ids).first<number>("n");
    return rows === ids.length;
  }

  resolveThread(ownerId: string, threadId: string) {
    return this.db.prepare(`
      SELECT thread_id FROM thread_projection WHERE owner_id = ? AND thread_id = ? AND event_id < ?
    `).bind(ownerId, threadId, tombstone).first<string>("thread_id");
  }

  resolveTurn(ownerId: string, turnId: string) {
    return this.db.prepare(`
      SELECT t.thread_id FROM turn_locator t JOIN thread_projection p ON p.thread_id = t.thread_id
      WHERE p.owner_id = ? AND t.turn_id = ? AND p.event_id < ?
    `).bind(ownerId, turnId, tombstone).first<string>("thread_id");
  }

  // Concurrent API calls and eventual outbox retries may deliver snapshots out of order.
  async project(ownerId: string, view: ThreadView, turnId?: string) {
    const statements = [this.db.prepare(`
      INSERT INTO thread_projection
        (thread_id, owner_id, created_at, updated_at, active_turn_id, event_id)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET
        updated_at = excluded.updated_at, active_turn_id = excluded.active_turn_id, event_id = excluded.event_id
      WHERE owner_id = excluded.owner_id AND event_id < excluded.event_id
    `).bind(view.threadId, ownerId, view.createdAt, view.updatedAt, view.activeTurnId, view.eventId)];
    if (turnId) {
      statements.push(this.db.prepare(`
        INSERT INTO turn_locator (turn_id, thread_id)
        SELECT ?, thread_id FROM thread_projection WHERE thread_id = ? AND owner_id = ? AND event_id < ?
        ON CONFLICT(turn_id) DO NOTHING
      `).bind(turnId, view.threadId, ownerId, tombstone));
    }
    await this.db.batch(statements);
  }
}
