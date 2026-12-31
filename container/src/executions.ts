import { gatewayControl } from "./control.ts";
import { clearTemporary, clearTracked, materializeInputs } from "./inputs.ts";
import { gatewayDownload } from "./workbench.ts";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CodexBridge, processIdentity, type CodexExecutionRequest } from "./codex.ts";
import { failure, normalizeCodexEvent, type PublicRuntimeEvent } from "./events.ts";
import { atomic, EventJournal } from "./journal.ts";
import { snapshotOutputs, stageOutputs, type OutputManifest } from "./outputs.ts";

type Submission = Pick<CodexExecutionRequest, "model" | "text" | "modelToken"> & {
  readOnly?: true;
  eventToken: string;
  workbenchToken?: string;
  controlToken?: string;
  inputToken?: string;
  executionId: string;
  threadId: string;
  turnId: string;
  generation: number;
  sandboxGeneration: number;
  bootId: string;
};
type Terminal = Extract<PublicRuntimeEvent, { type: "execution_terminal" }>;
type State = {
  executionId: string;
  digest: string;
  status: "running" | Terminal["status"];
  outputs: OutputManifest;
  project: { files: OutputManifest; deleted: string[] };
  delivered: boolean;
};
export class Conflict extends Error {}

const turnDuration = 30 * 60_000;

function digest(s: Submission) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        s.executionId,
        s.threadId,
        s.turnId,
        s.generation,
        s.sandboxGeneration,
        s.bootId,
        s.model,
        s.text,
        ...(s.readOnly ? [true] : []),
      ]),
    )
    .digest("hex");
}

export class Executions {
  #db: DatabaseSync;
  #workspace: string;
  #state: string;
  #bridge: Pick<CodexBridge, "start">;
  #send: typeof fetch;
  #active?: { id: string; cancel: AbortController };
  #senders = new Map<
    string,
    { token: string; busy: boolean; backoff: number; retryUntil?: number; timer?: NodeJS.Timeout }
  >();
  #closed = false;

  constructor(state: string, workspace: string, bridge?: Pick<CodexBridge, "start">, send = fetch) {
    this.#workspace = resolve(workspace);
    this.#state = resolve(state);
    this.#bridge = bridge ?? new CodexBridge(this.#workspace, resolve(state, "home"));
    this.#send = send;
    mkdirSync(this.#state, { recursive: true, mode: 0o700 });
    mkdirSync(this.#workspace, { recursive: true });
    const db = (this.#db = new DatabaseSync(resolve(state, "registry.sqlite")));
    db.exec(`PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS executions(
        id TEXT PRIMARY KEY,digest TEXT,status TEXT,pid INTEGER,start TEXT,outputs TEXT DEFAULT '[]'
      );
      CREATE TABLE IF NOT EXISTS project_changes(id TEXT PRIMARY KEY,changes TEXT,tracked TEXT);
      CREATE TABLE IF NOT EXISTS session(singleton INTEGER PRIMARY KEY, thread TEXT)`);
    // An acceptance without a terminal record has uncertain side effects. Never replay.
    for (const row of db.prepare("SELECT id,pid,start FROM executions WHERE status='running'").all()) {
      if (row.pid && row.start && processIdentity(Number(row.pid)) === row.start) {
        try {
          process.kill(-Number(row.pid), "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      this.#finish(String(row.id), failure, []);
    }
  }

  close() {
    this.#closed = true;
    this.#active?.cancel.abort();
    for (const sender of this.#senders.values()) clearTimeout(sender.timer);
    this.#senders.clear();
    this.#db.close();
  }

  get(id: string): State | undefined {
    const row = this.#db.prepare("SELECT digest,status,outputs FROM executions WHERE id=?").get(id);
    if (!row) return;
    return {
      executionId: id,
      digest: String(row.digest),
      status: row.status as State["status"],
      outputs: JSON.parse(String(row.outputs)),
      project: JSON.parse(
        String(
          this.#db.prepare("SELECT changes FROM project_changes WHERE id=?").get(id)?.changes ??
            '{"files":[],"deleted":[]}',
        ),
      ),
      delivered: row.status !== "running" && !this.#db.prepare("SELECT 1 FROM journal WHERE id=?").get(id),
    };
  }

  submit(input: Submission) {
    const id = input.executionId;
    const existing = this.get(id);
    const hash = digest(input);
    if (existing) {
      if (existing.digest !== hash) throw new Conflict();
      if (!existing.delivered) this.#deliver(id, input.eventToken);
      return existing;
    }
    if (this.#active) throw new Conflict();
    atomic(this.#db, () => {
      this.#db.prepare("INSERT INTO executions(id,digest,status) VALUES(?,?,'running')").run(id, hash);
      new EventJournal(this.#db, id);
    });
    const cancel = new AbortController();
    this.#active = { id, cancel };
    this.#deliver(id, input.eventToken);
    void this.#run(input, cancel.signal);
    return this.get(id)!;
  }

  cancel(id: string) {
    if (this.#active?.id === id) this.#active.cancel.abort();
    return this.get(id);
  }

  output(id: string, index: number, project = false) {
    // Only the most recent execution retains bytes. R2 publication precedes the next turn.
    if (this.#db.prepare("SELECT id FROM executions ORDER BY rowid DESC LIMIT 1").get()?.id !== id) return;
    const state = this.get(id);
    const meta = (project ? state?.project.files : state?.outputs)?.[index];
    if (meta)
      return { meta, path: resolve(this.#state, "staged", id, project ? "project" : ".", String(index)) };
  }

  async #run(input: Submission, cancel: AbortSignal) {
    const id = input.executionId;
    const stage = resolve(this.#state, "staged", id);
    const root = resolve(this.#workspace, "outputs");
    const journal = new EventJournal(this.#db, id);
    const deadline = Date.now() + turnDuration;
    const timeout = AbortSignal.timeout(turnDuration);
    const signal = AbortSignal.any([cancel, timeout]);
    let terminal: Terminal = failure;
    let outputs: OutputManifest = [];
    let change: { project: State["project"]; tracked: string[] } | undefined;
    try {
      rmSync(resolve(this.#state, "staged"), { recursive: true, force: true });
      if (!lstatSync(root, { throwIfNoEntry: false })) {
        mkdirSync(root);
        chmodSync(root, 0o770);
      }
      const project = resolve(this.#workspace, "project");
      const managed = input.inputToken && !input.threadId.startsWith("node-");
      let paths: string[] = [];
      if (input.inputToken) {
        const previous = this.#db
          .prepare("SELECT tracked FROM project_changes ORDER BY rowid DESC LIMIT 1")
          .get();
        if (previous) clearTracked(this.#workspace, JSON.parse(String(previous.tracked)));
        if (!lstatSync(project, { throwIfNoEntry: false })) {
          mkdirSync(project);
          chmodSync(project, 0o770);
        }
        if (!lstatSync(project).isDirectory()) throw Error("unsafe_project");
        let last = -1;
        paths = await materializeInputs(
          this.#workspace,
          "current",
          input.inputToken,
          signal,
          this.#send,
          (bytes, total) => {
            const pct = Math.floor((bytes * 10) / total) * 10;
            if (pct <= last) return;
            last = pct;
            const activityId = "inputs-" + pct;
            journal.append({ type: "activity_started", activityId, label: "准备文件 " + pct + "%" });
            journal.append({ type: "activity_completed", activityId });
            this.#deliver(id);
          },
        );
      }
      const control = input.controlToken ? gatewayControl(input.controlToken, signal, this.#send) : undefined;
      const materialize = async (batch: string) => {
        if (!input.inputToken) throw Error("invalid_input");
        const added = await materializeInputs(this.#workspace, batch, input.inputToken, signal, this.#send);
        paths.push(...added);
        return () => {
          clearTemporary(this.#workspace, added);
          paths = paths.filter((path) => !added.includes(path));
        };
      };
      if (control)
        for (const batch of (await control({ op: "restore" })).batches ?? []) await materialize(batch);
      const prior = managed ? snapshotOutputs(project, true) : undefined;
      const before = snapshotOutputs(root);
      const session = this.#db.prepare("SELECT thread FROM session WHERE singleton=1").get();
      for await (const raw of this.#bridge.start({
        model: input.model,
        text: input.text,
        modelToken: input.modelToken,
        control,
        inputId: control ? input.turnId : undefined,
        materialize,
        tools: {
          readOnly: input.readOnly,
          download: input.workbenchToken ? gatewayDownload(input.workbenchToken, this.#send) : undefined,
        },
        signal,
        thread: session ? String(session.thread) : undefined,
        onSpawn: (pid, start) => {
          this.#db.prepare("UPDATE executions SET pid=?,start=? WHERE id=?").run(pid, start, id);
        },
        onThread: (thread) => {
          this.#db.prepare("INSERT OR REPLACE INTO session VALUES(1,?)").run(thread);
        },
      })) {
        if (cancel.aborted || timeout.aborted) break;
        const event = normalizeCodexEvent(raw);
        if (!event) continue;
        if (event.type === "execution_terminal") {
          terminal = event;
          break;
        }
        journal.append(event);
        this.#deliver(id);
      }
      if (
        !cancel.aborted &&
        !timeout.aborted &&
        (terminal.status === "succeeded" || terminal.status === "checkpoint")
      ) {
        mkdirSync(stage, { mode: 0o700, recursive: true });
        // A node owns its isolated workspace from first start through all
        // checkpoints. Publish exactly one complete node manifest at the end.
        const child = input.threadId.startsWith("node-");
        if (!child || terminal.status !== "checkpoint")
          outputs = await stageOutputs(root, stage, signal, child ? new Map() : before);
        if (input.readOnly && outputs.length) throw Error("forbidden");
        if (prior) {
          const target = resolve(stage, "project");
          mkdirSync(target, { mode: 0o700 });
          const files = await stageOutputs(project, target, signal, prior, true);
          const remaining = snapshotOutputs(project, true);
          const original = paths.filter((p) => p.startsWith("project/")).map((p) => p.slice(8));
          const deleted = original.filter((path) => !remaining.has(path));
          const tracked = [
            ...new Set([...original.filter((p) => remaining.has(p)), ...files.map((f) => f.name)]),
          ];
          change = { project: { files, deleted }, tracked };
        }
        clearTemporary(this.#workspace, paths);
      }
    } catch {
      terminal = failure;
    }
    if (this.#closed) return;
    if (cancel.aborted) terminal = { type: "execution_terminal", status: "cancelled" };
    else if (timeout.aborted || Date.now() >= deadline) terminal = failure;
    if (terminal.status !== "succeeded" && terminal.status !== "checkpoint") outputs = [];
    try {
      atomic(this.#db, () => {
        if (change && (terminal.status === "succeeded" || terminal.status === "checkpoint"))
          this.#db
            .prepare("INSERT INTO project_changes VALUES(?,?,?)")
            .run(id, JSON.stringify(change.project), JSON.stringify(change.tracked));
        this.#finish(id, terminal, outputs);
      });
    } catch {
      this.#finish(id, failure, []);
    }
    this.#active = undefined;
    this.#deliver(id);
  }

  #finish(id: string, terminal: Terminal, outputs: OutputManifest) {
    atomic(this.#db, () => {
      const journal = new EventJournal(this.#db, id);
      for (const { name, size } of outputs) journal.append({ type: "output_declared", name, size });
      journal.append(terminal);
      this.#db
        .prepare("UPDATE executions SET status=?,pid=NULL,start=NULL,outputs=? WHERE id=?")
        .run(terminal.status, JSON.stringify(outputs), id);
    });
  }

  // One in-flight prefix per execution. Re-submission can supply a fresh event capability.
  #deliver(id: string, token?: string) {
    let sender = this.#senders.get(id);
    if (token) {
      sender ??= { token, busy: false, backoff: 500 };
      if (sender.token !== token) {
        clearTimeout(sender.timer);
        sender.timer = undefined;
        sender.backoff = 500;
        sender.retryUntil = undefined;
      }
      sender.token = token;
      this.#senders.set(id, sender);
    }
    if (!sender || sender.busy || sender.timer) return;
    const journal = new EventJournal(this.#db, id);
    const events = journal.readUnacknowledged();
    if (!events.length) {
      if (this.#active?.id !== id) this.#senders.delete(id);
      return;
    }
    const current = sender;
    const attemptedToken = current.token;
    current.busy = true;
    void this.#send("https://events.vela.internal/v1/events", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: { authorization: "Bearer " + sender.token, "content-type": "application/json" },
      body: JSON.stringify({ executionId: id, events }),
    })
      .then(async (response) => {
        if (response.status === 401 || response.status === 403) {
          void response.body?.cancel().catch(() => {});
          current.busy = false;
          if (this.#closed) return;
          // A refreshed bearer may have arrived while the rejected call was in flight.
          if (current.token !== attemptedToken) this.#deliver(id);
          else this.#senders.delete(id);
          return;
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw Error("delivery failed");
        }
        const { acknowledgedThrough: ack } = await response.json();
        if (!events.some((e) => e.sourceSequence === ack)) throw Error("invalid ACK");
        if (this.#closed) return;
        journal.acknowledge(ack);
        current.backoff = 500;
        current.retryUntil = undefined;
        current.busy = false;
        this.#deliver(id);
      })
      .catch(() => {
        if (this.#closed) return;
        current.busy = false;
        if (current.token !== attemptedToken) return this.#deliver(id);
        current.retryUntil ??= Date.now() + turnDuration;
        current.timer = setTimeout(() => {
          current.timer = undefined;
          if (current.retryUntil && Date.now() >= current.retryUntil) this.#senders.delete(id);
          else this.#deliver(id);
        }, current.backoff).unref();
        current.backoff = Math.min(30_000, current.backoff * 2);
      });
  }
}
