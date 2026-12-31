import { isTask } from "../contracts/task-center";
import type { ThreadView, TurnView } from "../durable-objects/thread-do";
import { publicActivity } from "./execution-segments";

type Workspace = { final_title: string | null; title: string | null; archived: number; revision: number; unread: number; deleted: number };
export function workspace(sql: SqlStorage) {
  return sql.exec<Workspace>("SELECT * FROM workspace").one();
}

export function settled(sql: SqlStorage, retiringChild = false) {
  return !sql.exec(`
    SELECT 1 WHERE EXISTS(SELECT 1 FROM thread_state WHERE active_turn_id IS NOT NULL)
    OR EXISTS(SELECT 1 FROM turns WHERE status IN ('active','running','cancelling','queued') OR pause IS NOT NULL)
    OR EXISTS(SELECT 1 FROM interactions WHERE status IN ('pending','approved'))
    OR EXISTS(SELECT 1 FROM lifecycle WHERE phase NOT IN ('running','stopped')
      AND NOT (? AND phase='paused' AND (SELECT stopped FROM thread_state)=1))
    OR EXISTS(SELECT 1 FROM cleanup_outbox)
    OR EXISTS(SELECT 1 FROM abandoned_admissions)
    OR EXISTS(SELECT 1 FROM terminal_delivery_outbox) LIMIT 1
  `, Number(retiringChild)).toArray().length;
}

export function pendingDecisions(sql: SqlStorage) {
  return sql.exec<{ n: number }>(
    "SELECT count(*) n FROM interactions WHERE status='pending' AND (expires IS NULL OR expires>?)", Date.now(),
  ).one().n;
}

// Prefer active work over queued work and over physical successes still
// waiting on a group. An applied steer has no independent terminal result.
export function localSummary(sql: SqlStorage, thread: ThreadView, uploading: boolean) {
  const state = workspace(sql);
  const task = isTask(thread.threadId);
  const [row] = sql.exec<{
    turnId: string; status: TurnView["status"]; pause: string | null; priority: number;
  }>(`
    SELECT coalesce(root_id,turn_id) turnId,coalesce(retry_outcome,status) status,pause,priority FROM turns t
    WHERE NOT EXISTS(SELECT 1 FROM inbox WHERE id=t.turn_id AND target IS NOT NULL
      AND t.activated_at IS NULL AND status IN ('pending','unknown','applied','failed'))
    ORDER BY status IN ('running','active','cancelling') DESC,pause IS NOT NULL DESC,
      status='queued' DESC,seq DESC LIMIT 1
  `);
  const [first] = sql.exec<{ text: string }>(
    "SELECT m.text FROM messages m JOIN turns t USING(turn_id) WHERE m.role='user' AND t.root_id IS NULL ORDER BY m.seq LIMIT 1",
  );
  const title = Array.from(first?.text.replace(/\s+/gu, " ").trim() ?? "");
  const bound = task ? 80 : 40;
  const fallback = title.length > bound ? title.slice(0, task ? 79 : 40).join("") + "…" : title.join("");
  const phase = String(sql.exec("SELECT phase FROM lifecycle").one().phase);
  const decisions = pendingDecisions(sql);
  const status = phase === "stopping" || row?.status === "cancelling" || ["stopping","stopped"].includes(row?.pause ?? "") ? "cancelling"
    : phase === "stopped" ? "stopped"
    : phase !== "running" ? phase
    : decisions ? "waiting"
    : row?.pause ? "running"
    : row?.status === "active" ? "queued"
    : row?.status === "cancelled" ? "stopped"
    : row?.status ?? (task ? "draft" : "idle");
  const [activity] = sql.exec<{ label: string }>(
    "SELECT json_extract(event_json,'$.label') label FROM runtime_events WHERE json_extract(event_json,'$.type')='activity_started' ORDER BY cursor DESC LIMIT 1",
  );
  const { deliverables } = sql.exec<{ deliverables: number }>(
    "SELECT count(*) deliverables FROM artifacts WHERE expires_at>?", Date.now(),
  ).one();
  return {
    ...thread, kind: task ? "task" : "chat", archived: !!state.archived,
    title: (state.final_title ?? state.title) || fallback || null,
    unread: !!state.unread, version: state.revision, idle: !uploading && settled(sql),
    turnId: row?.turnId ?? null, priority: row?.priority ?? null, status, decisions, deliverables,
    activity: activity ? publicActivity(activity.label) : null,
  };
}

// Only keys in this workspace's three private namespaces and the exact
// upload reservations can be removed. Each retry consumes another bounded page.
export async function eraseFiles(sql: SqlStorage, bucket: R2Bucket, threadId: string) {
  const uploads = sql.exec<{ id: string; multipart: string | null }>(`
    SELECT id,multipart FROM uploads WHERE NOT EXISTS (
      SELECT 1 FROM project_references WHERE file_id=uploads.id
    ) AND status!='erased' LIMIT 8
  `).toArray();
  for (const { id, multipart } of uploads) {
    const key = "uploads/" + id;
    if (multipart && !(await bucket.head(key))) await bucket.resumeMultipartUpload(key, multipart).abort();
    sql.exec("UPDATE uploads SET multipart=NULL WHERE id=?", id);
    await bucket.delete(key);
    sql.exec("UPDATE uploads SET status='erased' WHERE id=?", id);
  }
  if (uploads.length === 8) return false;
  for (const dir of ["files/", "stage/", "projects/"]) {
    const page = await bucket.list({ prefix: dir + threadId + ".", limit: 128 });
    if (page.objects.length) await bucket.delete(page.objects.map(file => file.key));
    if (page.truncated) return false;
  }
  return true;
}

export function eraseContent(sql: SqlStorage) {
  // Preserve only the ownership/deletion fence and schema migrations.
  sql.exec(`
    DELETE FROM participant_decisions; DELETE FROM control_keys; DELETE FROM inbox;
    DELETE FROM interactions; DELETE FROM turn_inputs; DELETE FROM append_uploads;
    DELETE FROM project_references; DELETE FROM project_commands; DELETE FROM project_versions;
    DELETE FROM attachments; DELETE FROM uploads; DELETE FROM artifacts;
    DELETE FROM projection_outbox; DELETE FROM deletion_outbox;
    DELETE FROM execution_bindings; DELETE FROM runtime_events; DELETE FROM workflow_dispatches;
    DELETE FROM idempotency_keys; DELETE FROM messages; DELETE FROM turns;
    UPDATE workspace SET deleted=2, title=NULL, final_title=NULL, unread=0;
  `);
}
