import { migrate } from "./migrations";

// Append migrations only. Existing objects keep the exact versions they committed.
const migrations = [
  `
  CREATE TABLE turns (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    turn_id TEXT NOT NULL UNIQUE,
    generation INTEGER NOT NULL CHECK (generation > 0),
    harness TEXT NOT NULL CHECK (harness = 'codex'),
    status TEXT NOT NULL CHECK (status IN
      ('queued','active','running','cancelling','cancelled','failed','succeeded')),
    created_at INTEGER NOT NULL,
    cancel_requested_at INTEGER
  );
  CREATE UNIQUE INDEX one_active_turn ON turns ((1))
    WHERE status IN ('active','running','cancelling');
  CREATE INDEX turn_queue ON turns(status, seq);

  CREATE TABLE thread_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    thread_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    runtime_release TEXT NOT NULL,
    active_turn_id TEXT REFERENCES turns(turn_id),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    event_id INTEGER NOT NULL
  );
  CREATE TABLE messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    turn_id TEXT NOT NULL REFERENCES turns(turn_id),
    role TEXT NOT NULL CHECK (role IN ('user','assistant')),
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX user_message ON messages(turn_id) WHERE role = 'user';
  CREATE TABLE idempotency_keys (
    key TEXT PRIMARY KEY NOT NULL,
    request_digest TEXT NOT NULL,
    turn_id TEXT NOT NULL REFERENCES turns(turn_id),
    initial_status TEXT NOT NULL,
    generation INTEGER NOT NULL
  );
  CREATE TABLE workflow_dispatches (
    workflow_id TEXT PRIMARY KEY NOT NULL,
    turn_id TEXT NOT NULL REFERENCES turns(turn_id),
    generation INTEGER NOT NULL,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    UNIQUE (turn_id, generation)
  );
  CREATE TABLE runtime_events (
    cursor INTEGER PRIMARY KEY AUTOINCREMENT,
    turn_id TEXT NOT NULL REFERENCES turns(turn_id),
    execution_id TEXT NOT NULL,
    source_sequence INTEGER NOT NULL,
    event_json TEXT NOT NULL,
    UNIQUE (execution_id, source_sequence)
  );
  CREATE TABLE terminal_delivery_outbox (
    execution_id TEXT PRIMARY KEY NOT NULL,
    workflow_id TEXT NOT NULL,
    cursor INTEGER NOT NULL REFERENCES runtime_events(cursor),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE projection_outbox (
    event_id INTEGER PRIMARY KEY,
    turn_id TEXT REFERENCES turns(turn_id),
    active_turn_id TEXT,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE artifacts (
    artifact_id TEXT PRIMARY KEY NOT NULL,
    turn_id TEXT NOT NULL REFERENCES turns(turn_id),
    generation INTEGER NOT NULL,
    object_key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE execution_bindings (
    execution_id TEXT PRIMARY KEY NOT NULL,
    turn_id TEXT NOT NULL REFERENCES turns(turn_id),
    generation INTEGER NOT NULL,
    sandbox_generation INTEGER NOT NULL,
    boot_id TEXT NOT NULL,
    acknowledged INTEGER NOT NULL DEFAULT 0,
    terminal_cursor INTEGER REFERENCES runtime_events(cursor),
    UNIQUE(turn_id,generation)
  );
  `,
  `
  ALTER TABLE turns ADD COLUMN deadline INTEGER;
  ALTER TABLE turns ADD COLUMN activated_at INTEGER;
  UPDATE turns SET activated_at=created_at WHERE status='active';
  UPDATE turns SET deadline=created_at+1800000 WHERE status IN ('running','cancelling');
  CREATE TABLE cleanup_outbox(turn_id TEXT PRIMARY KEY REFERENCES turns(turn_id),snapshot_id TEXT);
  CREATE TABLE deletion_outbox(turn_id TEXT PRIMARY KEY REFERENCES turns(turn_id),due INTEGER NOT NULL);
  CREATE INDEX artifacts_by_turn ON artifacts(turn_id,expires_at);
  CREATE INDEX deletion_due ON deletion_outbox(due);
  `,
  `
  UPDATE turns SET deadline = min(coalesce(deadline, activated_at + 1800000), activated_at + 1800000)
    WHERE activated_at IS NOT NULL AND status IN ('active','running','cancelling');
  `,
  `
  ALTER TABLE turns ADD COLUMN root_id TEXT REFERENCES turns(turn_id);
  ALTER TABLE turns ADD COLUMN source_id TEXT REFERENCES turns(turn_id);
  CREATE UNIQUE INDEX once_per_source ON turns(source_id) WHERE source_id IS NOT NULL;
  CREATE INDEX by_root ON turns(root_id,seq);
  ALTER TABLE turns ADD COLUMN mode TEXT NOT NULL DEFAULT 'primary';
  ALTER TABLE turns ADD COLUMN dispatches INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE turns ADD COLUMN draft TEXT;
  ALTER TABLE turns ADD COLUMN pause TEXT;
  ALTER TABLE turns ADD COLUMN expires INTEGER;
  ALTER TABLE thread_state ADD COLUMN stopped INTEGER NOT NULL DEFAULT 0;
  `,
  `
  CREATE TABLE uploads(
    id TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL,
    mime TEXT NOT NULL, expires INTEGER NOT NULL, status TEXT NOT NULL,
    multipart TEXT, etag TEXT, excerpt TEXT, receipts TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX uploads_expiry ON uploads(expires);
  CREATE TABLE attachments(
    turn_id TEXT REFERENCES turns(turn_id), position INTEGER, file_id TEXT REFERENCES uploads(id) ON DELETE CASCADE,
    context TEXT NOT NULL, PRIMARY KEY(turn_id,position)
  );
  CREATE INDEX attached_by_file ON attachments(file_id);
  `,
  `
  CREATE TABLE node_account(
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    root_thread TEXT NOT NULL, root_turn TEXT NOT NULL,
    version INTEGER NOT NULL, node_id TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE project_versions(
    version INTEGER PRIMARY KEY AUTOINCREMENT,path TEXT NOT NULL,source TEXT,
    upload_id TEXT REFERENCES uploads(id),created INTEGER NOT NULL,expires INTEGER,
    author TEXT NOT NULL
  );
  CREATE UNIQUE INDEX project_current ON project_versions(path) WHERE expires IS NULL;
  CREATE INDEX project_expiry ON project_versions(expires);
  CREATE INDEX project_uploads ON project_versions(upload_id);
  CREATE TABLE project_commands(key TEXT PRIMARY KEY,request TEXT NOT NULL,expires INTEGER NOT NULL);
  CREATE TABLE turn_inputs(execution TEXT REFERENCES execution_bindings(execution_id),
    batch TEXT NOT NULL,manifest TEXT NOT NULL,revision INTEGER NOT NULL,changes TEXT,
    PRIMARY KEY(execution,batch));
  CREATE TABLE append_uploads(turn_id TEXT REFERENCES turns(turn_id),file_id TEXT REFERENCES uploads(id) ON DELETE CASCADE,PRIMARY KEY(turn_id,file_id));
  UPDATE uploads SET excerpt=NULL;
  ALTER TABLE turns ADD COLUMN attachment_count INTEGER;
  `,
  `
  ALTER TABLE uploads ADD COLUMN object_version TEXT;
  ALTER TABLE artifacts ADD COLUMN object_version TEXT;
  `,
  `
  CREATE TABLE lifecycle(singleton INTEGER PRIMARY KEY, phase TEXT, epoch INTEGER, stop_cut INTEGER);
  INSERT INTO lifecycle VALUES(1,'running',0,0);
  CREATE TABLE control_keys(key TEXT PRIMARY KEY, request TEXT NOT NULL);
  CREATE TABLE inbox(
    seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL REFERENCES turns(turn_id),
    kind TEXT NOT NULL, target TEXT, status TEXT NOT NULL, files TEXT NOT NULL,
    native TEXT, execution TEXT, group_key TEXT UNIQUE, created INTEGER NOT NULL
  );
  CREATE INDEX inbox_target ON inbox(target,status,seq);
  CREATE TABLE interactions(
    id TEXT PRIMARY KEY, execution TEXT NOT NULL REFERENCES execution_bindings(execution_id),
    request TEXT NOT NULL, status TEXT NOT NULL, answer TEXT, expires INTEGER,
    parked INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX interaction_execution ON interactions(execution,status);
  ALTER TABLE execution_bindings ADD COLUMN native TEXT;
  ALTER TABLE execution_bindings ADD COLUMN checkpoint INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE turns ADD COLUMN checkpoint_of TEXT;
  ALTER TABLE turns ADD COLUMN dag_origin TEXT;
  CREATE TABLE participant_decisions(key TEXT PRIMARY KEY, child TEXT NOT NULL);
  CREATE UNIQUE INDEX checkpoint_once ON turns(checkpoint_of) WHERE checkpoint_of IS NOT NULL;
  `,
  `
  ALTER TABLE node_account ADD COLUMN policy TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE turns ADD COLUMN staged_review TEXT;
  ALTER TABLE turns ADD COLUMN dag_inputs TEXT;
  `,
  `
  ALTER TABLE turns ADD COLUMN started_at INTEGER;
  ALTER TABLE turns ADD COLUMN ended_at INTEGER;
  ALTER TABLE turns ADD COLUMN physical_status TEXT;
  ALTER TABLE runtime_events ADD COLUMN received_at INTEGER;
  CREATE INDEX execution_activities ON runtime_events(turn_id,cursor)
    WHERE json_extract(event_json,'$.type') IN ('activity_started','activity_completed');
  ALTER TABLE inbox ADD COLUMN acknowledged_at INTEGER;
  CREATE TRIGGER live_ack AFTER UPDATE OF status ON inbox
    WHEN new.target IS NOT NULL AND new.status IN ('applied','failed')
    BEGIN
      UPDATE inbox SET acknowledged_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id=new.id;
    END;
  ALTER TABLE interactions ADD COLUMN started_at INTEGER;
  ALTER TABLE interactions ADD COLUMN ended_at INTEGER;
  CREATE TRIGGER finish_wait AFTER UPDATE OF status ON interactions
    WHEN old.status='pending' AND new.status!='pending'
    BEGIN
      UPDATE interactions SET ended_at=CASE WHEN new.status='expired' THEN new.expires
        ELSE CAST(unixepoch('subsec')*1000 AS INTEGER) END WHERE id=new.id;
    END;
  -- A proposal may be cancelled after its physical turn already succeeded.
  -- A retired steer fallback can also be requeued and activated later.
  CREATE TRIGGER finish_segment AFTER UPDATE OF status ON turns
    WHEN old.status NOT IN ('succeeded','failed','cancelled') AND new.status IN ('succeeded','failed','cancelled')
    BEGIN
      UPDATE turns SET ended_at=CAST(unixepoch('subsec')*1000 AS INTEGER),physical_status=new.status
        WHERE turn_id=new.turn_id;
    END;
  CREATE TRIGGER requeue_segment AFTER UPDATE OF status ON turns
    WHEN old.status='cancelled' AND new.status='queued'
    BEGIN
      UPDATE turns SET ended_at=NULL,physical_status=NULL WHERE turn_id=new.turn_id;
    END;
  `,
  `
  ALTER TABLE turns ADD COLUMN priority INTEGER NOT NULL DEFAULT 1 CHECK(priority BETWEEN 1 AND 3);
  ALTER TABLE turns ADD COLUMN admission_error TEXT;
  CREATE TRIGGER inherit_priority AFTER INSERT ON turns WHEN new.root_id IS NOT NULL
    BEGIN
      UPDATE turns SET priority=(SELECT priority FROM turns WHERE turn_id=new.root_id)
        WHERE turn_id=new.turn_id;
    END;
  -- No Sandbox may start before the active -> running commit. Abandoning
  -- an unclaimed generation needs only a Capacity tombstone, even on lost ACK.
  CREATE TABLE abandoned_admissions (
    turn_id TEXT NOT NULL, generation INTEGER NOT NULL, PRIMARY KEY(turn_id,generation)
  );
  CREATE TRIGGER abandon_admission AFTER UPDATE ON turns
    WHEN old.status='active' AND (new.status='cancelled' OR old.generation!=new.generation)
    BEGIN
      INSERT OR IGNORE INTO abandoned_admissions VALUES(old.turn_id,old.generation);
    END;
  `,
  `
  CREATE TABLE workspace (
    singleton INTEGER PRIMARY KEY, title TEXT, archived INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 1, unread INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO workspace(singleton) VALUES(1);
  CREATE TRIGGER workspace_event AFTER UPDATE OF event_id ON thread_state
    BEGIN UPDATE workspace SET revision=revision+1; END;
  CREATE TRIGGER workspace_cleanup AFTER DELETE ON cleanup_outbox
    BEGIN UPDATE workspace SET revision=revision+1; END;
  CREATE TRIGGER workspace_release AFTER DELETE ON abandoned_admissions
    BEGIN UPDATE workspace SET revision=revision+1; END;
  CREATE TRIGGER workspace_phase AFTER UPDATE OF phase ON lifecycle
    BEGIN UPDATE workspace SET revision=revision+1; END;
  CREATE TRIGGER workspace_project AFTER INSERT ON project_versions
    BEGIN UPDATE workspace SET revision=revision+1; END;
  CREATE TRIGGER workspace_add AFTER INSERT ON uploads
    BEGIN UPDATE workspace SET revision=revision+1; END;
  CREATE TRIGGER workspace_change AFTER UPDATE ON uploads
    BEGIN UPDATE workspace SET revision=revision+1; END;
  CREATE TRIGGER workspace_remove AFTER DELETE ON uploads
    BEGIN UPDATE workspace SET revision=revision+1; END;
  CREATE TABLE project_references (
    command TEXT PRIMARY KEY, file_id TEXT UNIQUE NOT NULL, version INTEGER NOT NULL,
    path TEXT NOT NULL, expires INTEGER NOT NULL
  );
  CREATE INDEX references_expiry ON project_references(expires);
  CREATE INDEX latest_activity ON runtime_events(cursor)
    WHERE json_extract(event_json,'$.type')='activity_started';
  `,
  `
  -- The create key stays bound to title. An explicit empty final title
  -- asks for the first message fallback, NULL retains the draft title.
  ALTER TABLE workspace ADD COLUMN final_title TEXT;
  `,
  `
  ALTER TABLE turns ADD COLUMN retry_of TEXT REFERENCES turns(turn_id);
  `,
  `
  ALTER TABLE turns ADD COLUMN retry_outcome TEXT CHECK(retry_outcome IN ('failed','cancelled'));
  `,
  `
  ALTER TABLE execution_bindings ADD COLUMN delivered_source TEXT CHECK(delivered_source IN ('root_user','candidates'));
  ALTER TABLE execution_bindings ADD COLUMN preflight_error TEXT;
  `,
  `
  ALTER TABLE interactions ADD COLUMN download TEXT;
  `,
  `
  ALTER TABLE execution_bindings ADD COLUMN model_marker TEXT;
  ALTER TABLE execution_bindings ADD COLUMN model_error TEXT;
  ALTER TABLE turns ADD COLUMN failure_code TEXT;
  `,
  `
  ALTER TABLE execution_bindings ADD COLUMN submission_phase TEXT
    CHECK(submission_phase IN ('bound','sending','accepted'));
  ALTER TABLE execution_bindings ADD COLUMN model_sequence INTEGER NOT NULL DEFAULT 0;
  `,
];

export function migrateThread(storage: DurableObjectStorage) {
  migrate(storage, "Thread", migrations);
}
