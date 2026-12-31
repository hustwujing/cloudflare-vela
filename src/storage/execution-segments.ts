import { publicFailure } from "../contracts/failures";
import type { Activity, ExecutionNode, Wait } from "../contracts/execution";
import type { InboxStatus } from "../contracts/control";
import type { DagMode } from "../contracts/dag";

type SegmentRow = {
  physical: string;
  mode: DagMode["mode"];
  source: string | null;
  checkpointOf: string | null;
  deliveredSource: "root_user" | "candidates" | null;
  state: NonNullable<ExecutionNode["physicalState"]>;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  delivery: InboxStatus | null;
  liveTarget: string | null;
  acknowledgedAt: number | null;
  error: string | null;
  terminalCursor: number | null;
};
const publicLabels = new Set([
  "Waiting for user", "Writing output", "Reading file", "Listing files", "Editing files",
  "Running command", "Fetching public data", "Installing dependencies", "Installing package",
]);

export function publicActivity(label: string) {
  return publicLabels.has(label) || /^准备文件 (?:[0-9]{1,2}|100)%$/.test(label) ? label : "Tool";
}

// Read only indexed public activities. Old receipts have no timestamps. The
// runtime activity ID is a pairing key only, never a browser identifier.
function activityHistory(sql: SqlStorage, segment: SegmentRow) {
  const records = sql.exec<{ id: string; label: string | null; at: number | null }>(
    `SELECT json_extract(event_json,'$.activityId') id,
       json_extract(event_json,'$.label') label,received_at AS at
     FROM runtime_events WHERE turn_id=?
       AND json_extract(event_json,'$.type') IN ('activity_started','activity_completed')
     ORDER BY cursor DESC LIMIT 129`, segment.physical,
  ).toArray();
  const activities: Activity[] = [];
  const active = new Map<string, Activity>();
  for (const { id, label, at } of records.slice(0, 128).reverse()) {
    if (label !== null) {
      const item: Activity = {
        label: publicActivity(label),
        startedAt: at, endedAt: null,
        status: ["checkpoint", "failed", "cancelled", "succeeded"].includes(segment.state)
          ? "interrupted" : "running",
      };
      activities.push(item);
      active.set(id, item);
    } else {
      const item = active.get(id);
      if (item) {
        item.status = "completed";
        item.endedAt = at;
        active.delete(id);
      }
    }
  }
  return { activities, more: records.length > 128 };
}

function waitHistory(sql: SqlStorage, physical: string) {
  const rows = sql.exec<Omit<Wait, "parked"> & { parked: number }>(
    `SELECT json_extract(i.request,'$.name') AS action,i.status,i.parked,
       i.started_at AS startedAt,i.ended_at AS endedAt,i.expires AS expiresAt
     FROM execution_bindings b JOIN interactions i ON i.execution=b.execution_id
     WHERE b.turn_id=? ORDER BY i.rowid DESC LIMIT 33`, physical,
  ).toArray();
  const waits = rows.slice(0, 32).reverse().map((row): Wait => {
    const expired = ["pending", "approved"].includes(row.status) &&
      row.expiresAt !== null && row.expiresAt <= Date.now();
    return {
      ...row, parked: !!row.parked, status: expired ? "expired" : row.status,
      endedAt: row.endedAt ?? (expired ? row.expiresAt : null),
    };
  });
  return { waits, more: rows.length > 32 };
}

// Use only the bound generation and its terminal cursor. A gateway
// refusal may explain a generic runtime failure, never a specific outcome.
const failureSQL = `coalesce(
  CASE WHEN json_extract(r.event_json,'$.error.code')='internal_error'
    THEN coalesce(b.preflight_error,b.model_error) END,
  json_extract(r.event_json,'$.error.code'), t.failure_code, t.admission_error,
  CASE WHEN t.status='failed' AND b.terminal_cursor IS NULL THEN coalesce(b.preflight_error,b.model_error) END,
  CASE WHEN t.status='failed' THEN 'execution_failed' END)`;
const bindingSQL = `
  LEFT JOIN execution_bindings b ON b.turn_id=t.turn_id AND b.generation=t.generation
  LEFT JOIN runtime_events r ON b.terminal_cursor=r.cursor AND b.execution_id=r.execution_id`;

// A delivered group is not a new physical turn. Resolve the same latest
// segment as message status, including a failed summary after a checkpoint.
export function latestFailure(sql: SqlStorage, root: string) {
  const [row] = sql.exec<{ code: string | null; cursor: number | null }>(`
    SELECT ${failureSQL} code,CASE WHEN json_extract(r.event_json,'$.status')='failed' THEN r.cursor END cursor FROM turns t ${bindingSQL}
    WHERE (t.turn_id=? OR t.root_id=?) AND NOT EXISTS(
      SELECT 1 FROM inbox i WHERE i.id=t.turn_id AND i.kind='group'
        AND i.target IS NOT NULL AND t.activated_at IS NULL AND i.status IN ('pending','unknown','applied','failed'))
    ORDER BY t.seq DESC LIMIT 1`, root, root);
  return publicFailure(row?.code ?? "execution_failed", row?.cursor);
}

// Called only after ThreadDO checks ownership and the participant binding.
// A dedicated child has one root plus any checkpoint successors.
export function readSegments(sql: SqlStorage, root?: string) {
  const limit = root ? 128 : 32;
  const rows = sql.exec<SegmentRow>(`
    SELECT t.turn_id physical,t.mode,coalesce(t.dag_origin,t.source_id) source,
       t.checkpoint_of checkpointOf,t.created_at createdAt,t.started_at startedAt,t.ended_at endedAt,
       CASE WHEN b.checkpoint=1 AND coalesce(t.physical_status,t.status)='succeeded'
         THEN 'checkpoint' ELSE coalesce(t.physical_status,t.status) END state,
       b.delivered_source deliveredSource,
       ${failureSQL} error,
       CASE WHEN json_extract(r.event_json,'$.status')='failed' THEN r.cursor END terminalCursor,
       i.status delivery,i.acknowledged_at acknowledgedAt,
       CASE WHEN t.activated_at IS NULL AND i.status IN ('pending','unknown','applied','failed')
         THEN i.target END liveTarget
    FROM turns t LEFT JOIN inbox i ON i.id=t.turn_id
    ${bindingSQL}
    ${root ? "WHERE (t.turn_id=? OR t.root_id=?) AND t.mode NOT LIKE 'example:%'" : ""}
    ORDER BY t.seq LIMIT ?`, ...(root ? [root, root] : []), limit + 1).toArray();
  let truncated = rows.length > limit;
  const segments = rows.slice(0, limit).map(row => {
    const history = activityHistory(sql, row);
    const interactions = waitHistory(sql, row.physical);
    truncated ||= history.more || interactions.more;
    return { ...row, activities: history.activities, waits: interactions.waits };
  });
  return { segments, truncated };
}
export type Segments = ReturnType<typeof readSegments>;
