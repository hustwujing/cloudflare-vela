import { z } from "zod";
import { actions, attemptReasons, type Round } from "../contracts/execution";

export const transport = z.enum(["native", "stream"]);
export const continuation = z.enum(["inspect_candidates", "get_dag_results", "read_source", "correction"]);
const observation = z.object({
  responseAt: z.int().optional(),
  status: z.enum(["completed", "failed", "incomplete", "interrupted", "malformed"]).optional(),
  action: z.enum(actions).optional(),
  reason: z.enum(attemptReasons).optional(),
  adapter: z.enum(["accepted", "rejected"]).optional(),
});
export type Observation = z.infer<typeof observation>;
export type Attempt = Omit<Round, "failure" | "id" | "index" | "role" | "segmentId" | "simulated" | "elapsedMs"> & {
  physical: string;
  participant: string;
  simulated: number | null;
};

// Provider and adapter results are independent of the append-only accounting
// receipts. Neither a later reconciliation nor cleanup rewrites a terminal time.
export function observe(sql: SqlStorage, request: string, update: Observation) {
  const event = observation.safeParse(update).data;
  if (!event) return;
  if (event.reason) sql.exec(`INSERT OR IGNORE INTO model_attempt_reasons(request_id, reason)
    SELECT request_id,? FROM model_attempts WHERE request_id=?`, event.reason, request);
  sql.exec(`UPDATE model_attempts SET
      response_at=coalesce(response_at,?),
      action=coalesce(action,?), adapter=coalesce(adapter,?),
      status=coalesce(status,?), ended_at=coalesce(ended_at,?)
    WHERE request_id=?`,
    event.responseAt ?? null, event.action ?? null, event.adapter ?? null,
    event.status ?? null, event.status ? Date.now() : null, request);
}

export function interrupt(sql: SqlStorage, reservation: string) {
  sql.exec(`UPDATE model_attempts SET status='interrupted',ended_at=?
    WHERE status IS NULL AND request_id IN
      (SELECT request_id FROM model_reservations WHERE reservation_id=?)`, Date.now(), reservation);
}

// token_holds is append-only. Its root index orders same-millisecond permits by
// insertion, even for parallel agents. Only the root-local ordinal is public.
export function readAttempts(sql: SqlStorage, owner: string, thread: string, turn: string, offset: number) {
  const rows = sql.exec<Attempt>(`
    SELECT c.turn_id physical,c.thread_id participant,nullif(h.version,0) version,
      nullif(h.node_id,'') nodeId,h.model,h.created_at startedAt,
      a.simulated,a.transport,a.continuation,a.response_at responseAt,a.ended_at endedAt,
      CASE WHEN a.request_id IS NULL THEN 'unknown' ELSE coalesce(a.status,'running') END status,
      a.action,a.adapter,why.reason,
      CASE WHEN r.request_id IS NOT NULL THEN 'verified' WHEN e.request_id IS NOT NULL THEN 'provisional'
        ELSE 'pending' END settlement,
      r.ordinary,r.cached,r.cache_write cacheWrite,r.output,r.charge weighted,r.micro_usd microUsd,
      CASE WHEN r.request_id IS NULL THEN h.estimated_input+h.output_limit ELSE 0 END heldTokens,
      CASE WHEN r.request_id IS NULL THEN m.reserved ELSE 0 END heldMicroUsd
    FROM token_holds h JOIN model_reservations m USING(request_id)
    JOIN container_reservations c ON c.reservation_id=m.reservation_id AND c.owner_id=h.owner_id
    LEFT JOIN model_attempts a ON a.request_id=h.request_id
    LEFT JOIN model_attempt_reasons why ON why.request_id=h.request_id
    LEFT JOIN token_estimates e ON e.request_id=h.request_id
    LEFT JOIN token_receipts r ON r.request_id=h.request_id
    WHERE h.owner_id=? AND h.root_thread=? AND h.root_turn=?
    ORDER BY h.rowid LIMIT 129 OFFSET ?`, owner, thread, turn, offset).toArray();
  const more = rows.length > 128;
  if (more) rows.pop();
  return { rows, nextCursor: more ? String(offset + rows.length) : null };
}
