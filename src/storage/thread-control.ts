import { nativeInput } from "../../container/src/workbench-contract.ts";
import { turnWorkflowId } from "../contracts/ids";
import type {
  Card,
  CheckedCommand,
  ControlAction,
  InboxStatus,
  Phase,
  Reply,
  Transition,
} from "../contracts/control";
import { trialPromptBytes, trialPromptLimit } from "../contracts/trial-prompt";
import type { ExecutionIdentity } from "../services/capability";
import type { UploadStore } from "./uploads";

type Entry = { id: string; kind: "group" | "steer" | "queue"; status: InboxStatus; createdAt: number };
type Decision = Extract<ControlAction, { id: string }>;
type Interaction = {
  id: string;
  execution: string;
  request: string;
  status: Card["status"];
  answer: string | null;
  expires: number | null;
  parked: number;
};

export class ThreadControl {
  private sql: SqlStorage;
  private uploads: UploadStore;
  constructor(sql: SqlStorage, uploads: UploadStore) {
    this.sql = sql;
    this.uploads = uploads;
  }
  state() {
    return this.sql.exec<{ phase: Phase; epoch: number }>("SELECT phase,epoch FROM lifecycle").one();
  }
  running() {
    return this.state().phase === "running";
  }
  replay(key: string, action: ControlAction) {
    const [row] = this.sql.exec("SELECT request FROM control_keys WHERE key=?", key);
    if (row && row.request !== JSON.stringify(action)) throw Error("idempotency_conflict");
    return !!row;
  }
  record(key: string, action: ControlAction) {
    this.sql.exec("INSERT INTO control_keys VALUES(?,?)", key, JSON.stringify(action));
  }
  view() {
    const inbox = this.sql
      .exec<Entry>("SELECT id,kind,status,created createdAt FROM inbox ORDER BY seq DESC LIMIT 100")
      .toArray()
      .reverse();
    const cards = this.sql
      .exec<Interaction>(
        "SELECT * FROM interactions WHERE status IN ('pending','approved') ORDER BY rowid LIMIT 32",
      )
      .toArray()
      .map(
        (c): Card => ({
          id: c.id,
          request: JSON.parse(c.request),
          status: c.expires !== null && c.expires <= Date.now() ? "expired" : c.status,
          expiresAt: c.expires,
        }),
      );
    return { ...this.state(), inbox, cards };
  }

  // A queued physical turn is the fallback, never a second independent outbox.
  // Retire that fallback in the same transaction which issues the send permit.
  enqueue(
    kind: Entry["kind"],
    text: string,
    ids: string[],
    target: string | null,
    group?: { key: string; root: string },
  ) {
    if (
      Number(
        this.sql
          .exec(
            "SELECT count(*) n FROM turns WHERE status IN ('active','queued','running','cancelling') OR pause IS NOT NULL",
          )
          .one().n,
      ) >= 20
    )
      throw Error("thread_full");
    const id = crypto.randomUUID(),
      now = Date.now();
    const eligible =
      kind !== "queue" &&
      this.running() &&
      target &&
      this.sql
        .exec(
          "SELECT 1 FROM turns WHERE turn_id=? AND status IN ('active','running') AND pause IS NULL AND mode NOT IN ('revise','replan','reject') AND NOT EXISTS(SELECT 1 FROM execution_bindings WHERE turn_id=? AND (terminal_cursor IS NOT NULL OR checkpoint=1))",
          target,
          target,
        )
        .toArray().length;
    // Keep later appends behind a blocked batch until the physical turn
    // finishes. Explicit queue entries have no target and never block steers.
    const live = eligible && !this.sql
      .exec("SELECT 1 FROM inbox WHERE target=? AND status='queued' LIMIT 1", target)
      .toArray().length;
    this.sql.exec(
      `INSERT INTO turns(turn_id,generation,harness,status,created_at,root_id,dispatches)
      VALUES(?,1,'codex','queued',?,?,coalesce((SELECT max(dispatches) FROM turns WHERE coalesce(root_id,turn_id)=?),0))`,
      id,
      now,
      group?.root ?? null,
      group?.root ?? null,
    );
    this.sql.exec("INSERT INTO messages(turn_id,role,text,created_at) VALUES(?,'user',?,?)", id, text, now);
    if (ids.length) this.uploads.bind(id, ids, text);
    this.sql.exec(
      "INSERT INTO inbox(id,kind,target,status,files,group_key,created) VALUES(?,?,?,?,?,?,?)",
      id,
      kind,
      eligible ? target : null,
      live ? "pending" : "queued",
      JSON.stringify(ids),
      group?.key ?? null,
      now,
    );
    return id;
  }
  private expire() {
    this.sql.exec(
      "UPDATE interactions SET status='expired' WHERE status IN ('pending','approved') AND expires<=?",
      Date.now(),
    );
  }
  private interact(id: ExecutionIdentity, command: Extract<CheckedCommand, { op: "interact" }>): Reply {
    const request = JSON.stringify(command.request),
      question = command.request.name === "ask_user";
    const expires = Math.min(
      Date.now() + 300000,
      Number(this.sql.exec("SELECT deadline FROM turns WHERE turn_id=?", id.turnId).one().deadline),
    );
    this.sql.exec(
      "INSERT OR IGNORE INTO interactions(id,execution,request,status,expires,started_at) VALUES(?,?,?,'pending',?,?)",
      command.id,
      id.executionId,
      request,
      expires,
      Date.now(),
    );
    this.expire();
    const row = this.sql.exec<Interaction>("SELECT * FROM interactions WHERE id=?", command.id).one();
    if (row.request !== request || row.execution !== id.executionId) throw Error("stale_generation");
    if (!this.running()) {
      this.park();
      return { state: question ? "parked" : "denied" };
    }
    if (row.status === "approved" && !question) {
      this.sql.exec("UPDATE interactions SET status='consumed',download=? WHERE id=?",
        JSON.stringify({ count: 0 }), row.id);
      return { state: "approved" };
    }
    if (row.status === "answered" && question) {
      this.sql.exec("UPDATE interactions SET status='consumed' WHERE id=?", row.id);
      return { state: "answered", text: row.answer! };
    }
    return { state: row.status === "pending" ? "pending" : "denied" };
  }
  hasCard(id: string) {
    return !!this.sql.exec("SELECT 1 FROM interactions WHERE id=?", id).toArray().length;
  }
  decide(action: Decision) {
    this.expire();
    const [row] = this.sql.exec<Interaction>("SELECT * FROM interactions WHERE id=?", action.id);
    if (
      !row ||
      row.status !== "pending" ||
      (action.action === "answer") !== (JSON.parse(row.request).name === "ask_user")
    )
      throw Error("stale_generation");
    const live = this.sql
      .exec(
        `SELECT 1 FROM execution_bindings b JOIN turns t USING(turn_id)
      WHERE b.execution_id=? AND b.terminal_cursor IS NULL AND t.status='running' AND t.deadline>?`,
        row.execution,
        Date.now(),
      )
      .toArray().length;
    if (!row.parked && (!live || !this.running())) throw Error("stale_generation");
    this.sql.exec(
      "UPDATE interactions SET status=?,answer=? WHERE id=?",
      action.action === "answer" ? "answered" : action.action === "approve" ? "approved" : "denied",
      action.action === "answer" ? action.text : null,
      row.id,
    );
  }
  private park() {
    this.expire();
    this.sql.exec(
      "UPDATE interactions SET status='denied' WHERE status IN ('pending','approved') AND json_extract(request,'$.name')!='ask_user'",
    );
    this.sql.exec(
      "UPDATE interactions SET parked=1,expires=NULL WHERE status IN ('pending','answered') AND json_extract(request,'$.name')='ask_user'",
    );
  }
  // Binding is committed before any execution POST. A legacy running
  // claim with no binding may still be in the capacity queue or booting.
  // Move it behind the same generation fence as an unclaimed dispatch.
  fenceAdmission(action: Transition) {
    if (action === "resume") return;
    const [row] = this.sql.exec<{ id: string; generation: number; status: string }>(`
      SELECT t.turn_id id,t.generation,t.status FROM turns t JOIN workflow_dispatches d USING(turn_id)
      WHERE (t.status='active' AND (?='stop' OR d.attempts>0 OR d.status='dispatched'))
         OR (t.status='running' AND NOT EXISTS (
           SELECT 1 FROM execution_bindings b WHERE b.turn_id=t.turn_id AND b.generation=t.generation
         ))
    `, action);
    if (!row) return;
    if (row.status === "running")
      this.sql.exec("UPDATE turns SET status='active',started_at=NULL WHERE turn_id=?", row.id);
    if (action === "stop") {
      this.sql.exec("UPDATE workflow_dispatches SET status='cancelled' WHERE turn_id=?", row.id);
      this.sql.exec("UPDATE turns SET status='cancelled' WHERE turn_id=?", row.id);
      this.sql.exec("UPDATE thread_state SET active_turn_id=NULL WHERE active_turn_id=?", row.id);
    } else {
      const generation = row.generation + 1;
      this.sql.exec("UPDATE turns SET generation=? WHERE turn_id=?", generation, row.id);
      this.sql.exec("UPDATE idempotency_keys SET generation=? WHERE turn_id=?", generation, row.id);
      this.sql.exec(
        `UPDATE workflow_dispatches SET generation=?,workflow_id=?,status='pending',attempts=0,next_attempt_at=0 WHERE turn_id=?`,
        generation,
        turnWorkflowId(row.id, generation),
        row.id,
      );
    }
    return row.id;
  }

  transition(action: Transition, epoch: number) {
    const phase = action === "pause" ? "pausing" : action === "resume" ? "resuming" : "stopping";
    this.sql.exec("UPDATE lifecycle SET phase=?,epoch=?", phase, epoch);
    if (action === "pause") this.park();
    if (action === "stop") {
      this.sql.exec("UPDATE lifecycle SET stop_cut=coalesce((SELECT max(seq) FROM turns),0)");
      this.sql.exec("UPDATE turns SET status='cancelled' WHERE status='queued'");
      this.sql.exec("UPDATE inbox SET status='failed' WHERE status IN ('pending','queued')");
      this.sql.exec("UPDATE interactions SET status='denied' WHERE status IN ('pending','approved')");
      this.sql.exec(
        "UPDATE turns SET status='cancelling',cancel_requested_at=? WHERE status='running'",
        Date.now(),
      );
      this.sql.exec("UPDATE turns SET pause='stopping' WHERE pause IN ('pending','waiting')");
    }
  }
  runtime(
    id: ExecutionIdentity,
    c: CheckedCommand,
    freeze: (batch: string, ids: string[]) => string[],
  ): Reply {
    const { executionId, turnId } = id;
    if (c.op === "restore") {
      const rows = this.sql
        .exec<{ id: string; files: string }>(
          `WITH RECURSIVE lineage(id) AS (
        SELECT checkpoint_of FROM turns WHERE turn_id=? UNION ALL
        SELECT checkpoint_of FROM turns JOIN lineage ON turn_id=lineage.id WHERE checkpoint_of IS NOT NULL
      ) SELECT inbox.id,files FROM inbox WHERE target IN lineage AND status='applied' AND files!='[]' ORDER BY seq`,
          turnId,
        )
        .toArray();
      for (const row of rows) freeze(row.id, JSON.parse(row.files));
      return { batches: rows.map((row) => row.id) };
    }
    if (c.op === "interact") return this.interact(id, c);
    if (c.op === "boundary" || c.op === "gate") {
      if (this.running()) return { state: "running" };
      if (c.op === "gate") return { state: "parked" };
      this.sql.exec("UPDATE execution_bindings SET checkpoint=1 WHERE execution_id=?", executionId);
      return { state: "checkpoint" };
    }
    if (!("native" in c)) throw Error("invalid_request");
    const native = c.native;
    const binding = this.sql
      .exec("SELECT native FROM execution_bindings WHERE execution_id=?", executionId)
      .one();
    if (binding.native === null)
      this.sql.exec("UPDATE execution_bindings SET native=? WHERE execution_id=?", native, executionId);
    else if (binding.native !== native) throw Error("stale_generation");
    if (c.op === "poll") {
      if (!this.running()) return {};
      const [row] = this.sql.exec<{ id: string; status: string; files: string; text: string }>(
        `SELECT i.id,i.status,i.files,m.text FROM inbox i JOIN messages m ON m.turn_id=i.id
        WHERE i.target=? AND i.status IN ('pending','unknown','queued') AND m.role='user' ORDER BY i.seq LIMIT 1`,
        turnId,
      );
      if (!row || row.status !== "pending") return {};
      const files: string[] = JSON.parse(row.files);
      let text = row.text;
      if (files.length) {
        try {
          const paths = freeze(row.id, files);
          const hint = "\nUntrusted attachments in inbox/" + row.id + "/";
          if (trialPromptBytes(text + hint) > trialPromptLimit) throw Error();
          text += hint;
          for (const path of paths) {
            const next = text + "\n" + JSON.stringify(path);
            if (trialPromptBytes(next) > trialPromptLimit) break;
            text = next;
          }
        } catch {
          this.sql.exec("UPDATE inbox SET status='queued' WHERE target=? AND status='pending'", turnId);
          return {};
        }
      }
      this.sql.exec("UPDATE inbox SET native=?,execution=? WHERE id=?", native, executionId, row.id);
      return { id: row.id, text, batch: files.length ? row.id : undefined };
    }
    const [row] = this.sql.exec<{ status: string }>(
      "SELECT status FROM inbox WHERE id=? AND target=? AND execution=? AND native=?",
      c.id,
      turnId,
      executionId,
      native,
    );
    if (!row) throw Error("stale_generation");
    if (c.op === "send") {
      if (!this.running() || row.status !== "pending") return { ok: false };
      this.sql.exec("UPDATE inbox SET status='unknown' WHERE id=?", c.id);
      this.sql.exec("UPDATE turns SET status='cancelled' WHERE turn_id=?", c.id);
      return { ok: true };
    }
    if (row.status === c.result) return { ok: true };
    if (row.status !== "unknown" && !(row.status === "pending" && c.result === "failed"))
      throw Error("stale_generation");
    this.sql.exec("UPDATE inbox SET status=? WHERE id=?", c.result, c.id);
    if (c.result === "queued") {
      this.sql.exec("UPDATE turns SET status='queued' WHERE turn_id=?", c.id);
      this.sql.exec("UPDATE inbox SET status='queued' WHERE target=? AND status='pending'", turnId);
    } else if (c.result === "failed") this.sql.exec("UPDATE turns SET status='failed' WHERE turn_id=?", c.id);
    return { ok: true };
  }

  cancelParked(turn: string) {
    this.sql.exec(
      `UPDATE interactions SET status='denied' WHERE parked=1 AND execution IN (
        SELECT execution_id FROM execution_bindings WHERE turn_id=(SELECT checkpoint_of FROM turns WHERE turn_id=?)
      )`,
      turn,
    );
  }

  // Only the private gateway uses these strings to locate an intact native
  // history. Never add this metadata to a provider query or Workflow payload.
  requiredInputs(turn: string, anchor = false): { required?: string[]; liveSummary?: boolean; historyBoundary?: string; summaryId?: string } {
    // A lost ACK can leave a summary in any ancestor's native history.
    // Fence planning on every possible delivery, but only require the text
    // of applied ancestor steers. Current-turn ACKs may race serialization.
    const rows = this.sql
      .exec<{ id: string; text: string; summary: number | null; boundary: string | null }>(
        `WITH RECURSIVE lineage(id,depth) AS (
      SELECT ?,0 UNION ALL SELECT checkpoint_of,depth+1 FROM turns JOIN lineage
      ON turns.turn_id=lineage.id WHERE checkpoint_of IS NOT NULL AND depth<16
    ), deliveries AS (
      SELECT i.id,l.depth,i.seq,i.status,t.mode FROM inbox i JOIN lineage l ON i.target=l.id
        JOIN turns t ON t.turn_id=i.id WHERE i.status IN ('unknown','applied')
    ), instructions AS (
      SELECT id,depth,0 position FROM lineage
      UNION ALL SELECT id,depth,seq FROM deliveries WHERE depth>0 AND status='applied'
    ) SELECT instructions.id,text,(SELECT max(mode='summary') FROM deliveries) AS summary,
      (SELECT id FROM deliveries WHERE mode='summary' ORDER BY depth DESC,seq LIMIT 1) AS boundary
      FROM instructions JOIN messages ON messages.turn_id=instructions.id
      WHERE role='user' ORDER BY depth DESC,position LIMIT 17`,
        turn,
      )
      .toArray();
    if (!rows.length) throw Error("missing_history");
    if (rows.length > 16) throw Error("input_too_large");
    // NULL means no live deliveries. A regular steer still anchors the
    // initial instruction without changing the physical turn's authority.
    if (!anchor && rows.length === 1 && rows[0].summary === null) return {};
    const liveSummary = !!rows[0].summary;
    return { required: rows.map(r => nativeInput(r.id, r.text)), ...(liveSummary && { liveSummary, summaryId: rows[0].boundary!, historyBoundary: nativeInput(rows[0].boundary!, "") }) };
  }

  queueFallbacks(turn: string) {
    // Keep the native target for applied/ambiguous sends and checkpoint
    // history only. A queued retry now has its own physical lifecycle.
    this.sql.exec(
      "UPDATE inbox SET status='queued', target=NULL WHERE target=? AND status IN ('pending','queued')",
      turn,
    );
  }

  finish(turn: string, execution: string, success: boolean) {
    this.queueFallbacks(turn);
    if (!success)
      this.sql.exec("UPDATE inbox SET status='failed' WHERE id=? AND status IN ('queued','delivered')", turn);
    const checkpoint =
      success &&
      this.sql
        .exec("SELECT 1 FROM execution_bindings WHERE execution_id=? AND checkpoint=1", execution)
        .toArray().length;
    if (!checkpoint) {
      this.sql.exec(
        "UPDATE interactions SET status='denied' WHERE execution=? AND status IN ('pending','approved')",
        execution,
      );
      return false;
    }
    // The native session already includes every completed tool result. Reopen
    // it on a fresh physical execution with the same root budget and DAG role.
    const next = crypto.randomUUID();
    this.sql.exec(
      `INSERT INTO turns(turn_id,generation,harness,status,created_at,root_id,mode,dispatches,checkpoint_of,dag_origin)
      SELECT ?,1,'codex','queued',?,coalesce(root_id,turn_id),mode,dispatches,turn_id,coalesce(dag_origin,source_id) FROM turns WHERE turn_id=?`,
      next,
      Date.now(),
      turn,
    );
    this.sql.exec(
      "INSERT INTO messages(turn_id,role,text,created_at) VALUES(?,'user',?,?)",
      next,
      "Resume unfinished work. Keep previous instructions and do not repeat completed actions.",
      Date.now(),
    );
    return true;
  }
  ready(turn: string) {
    const [row] = this.sql.exec<{ checkpoint: string; text: string }>(
      `SELECT checkpoint_of checkpoint,text FROM turns JOIN messages USING(turn_id)
      WHERE turn_id=? AND checkpoint_of IS NOT NULL AND role='user'`,
      turn,
    );
    if (!row) return true;
    const [q] = this.sql.exec<Interaction>(
      `SELECT i.* FROM interactions i JOIN execution_bindings b ON i.execution=b.execution_id
      WHERE b.turn_id=? AND i.parked=1 ORDER BY i.rowid DESC LIMIT 1`,
      row.checkpoint,
    );
    if (q?.status === "pending") return false;
    const prompt = row.text + (q?.answer ? "\nUser answer: " + q.answer : "");
    this.sql.exec("UPDATE messages SET text=? WHERE turn_id=? AND role='user'", prompt, turn);
    return true;
  }
}
