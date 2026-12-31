# Live input and durable thread control

Use a new staging thread and a new OSS trial image. The owner can append messages, answer questions, decide individual tool requests, pause the whole thread and resume or stop it. The existing single-turn and DAG routes still work.

## Browser contract

Poll `GET /api/threads/{threadId}/control` while a task, card or transition is open. Send commands to the same path with POST, same-origin JSON, authenticated owner session, existing staging gate and an `Idempotency-Key` of 1–128 visible ASCII characters. Reuse that key only to retry the same body. A retry returns the current view. Refresh on 409. Malformed input returns 400, foreign or missing resources 404, disabled execution 403 and quota or trial budget exhaustion 429. Keep a separate key for each decision. Never infer an approval from a user chat message.

```ts
type Command =
  | { action: "queue", text: string, attachmentIds?: string[] }
  | { action: "steer", targetTurnId: string, text: string, attachmentIds?: string[] }
  | { action: "pause" | "resume" | "stop" }
  | { action: "approve" | "deny", id: string }
  | { action: "answer", id: string, text: string }

type View = {
  phase: "running" | "pausing" | "paused" | "resuming" | "stopping" | "stopped"
  epoch: number
  inbox: Array<{
    id: string
    kind: "steer" | "queue" | "group"
    createdAt: number
    status: "queued" | "pending" | "unknown" | "delivered" | "applied" | "failed"
  }>
  cards: Array<{
    id: string
    node?: { turnId: string, version: number, id: string }
    request:
      | { name: "ask_user", arguments: { question: string, choices: string[] } }
      | { name: "run_shell", arguments: { command: string } }
      | { name: "https_get", arguments: { url: string } }
      | { name: "npm_install", arguments: { package: string } }
      | { name: "npm_ci", arguments: { path: string, sha256: string, packageCount: string } }
    status: "pending" | "approved" | "expired"
    expiresAt: number | null
  }>
}
```

The inbox shows the latest 100 entries in acceptance order. Match a user entry's ID to its message turn ID. Use the inbox for delivery status. The underlying fallback turn is retired on a live send and can appear cancelled in transcript history. Group notification prompts and physical child IDs stay private. Timestamps use Unix milliseconds. Render all text and exact arguments as untrusted plain text. Preserve whitespace and line breaks in commands. Show every argument before allowing approval. Do not record request bodies, card contents, messages or native errors in diagnostics.

Messages take at most 6144 JSON-escaped UTF-8 bytes, excluding enclosing quotes. Use up to ten distinct ready [uploads](workbench-files.md) from this thread. Queue waits its turn and does not block subsequent live input. For steer, capture the displayed thread's `activeTurnId` as `targetTurnId` and keep it with the same key across retries. A new request gets 409 if the primary changed or finished. Refresh and review the draft before submitting again. An accepted retry returns the existing view. A matching logical task may have a new physical execution after a checkpoint. If that task cannot accept live input, the message queues. After a live batch falls back to the queue, later appends to that execution queue behind it until the execution ends. While paused, accepted inputs stay queued. Standard thread capacity is 20 outstanding turns including queued fallbacks.

| Status | Meaning |
| --- | --- |
| queued | Durable fallback waiting for execution or submission confirmation. |
| pending | Eligible for native delivery on one specific physical turn. |
| unknown | Permission to send has been consumed. The receipt may still arrive. Never automatically resend. |
| applied | The matching native Codex turn acknowledged the steer. |
| delivered | The supervisor confirmed receipt of a queued execution. |
| failed | Input preparation, cancellation or execution failed. |

An acknowledgement alone does not guarantee task success. Read ordinary runtime events and messages for progress. A user who sees a persistent unknown outcome should inspect the transcript and project before deciding whether to send new instructions.

## Questions and approvals

The OSS adapter offers `ask_user` on eligible tool calls with one question and zero to six distinct choices. Send the chosen label or a free-text answer of up to 950 JSON-escaped UTF-8 bytes. Questions and sensitive actions wait up to five minutes or the current execution deadline, whichever comes first. Only pending cards are actionable. Decided cards disappear once consumed. Expiry, revocation, stop, mismatched arguments and ambiguous authorization fail closed.

Each card binds one supervisor-generated UUID to one immutable canonical request and the owner, execution, generation and boot already verified by ThreadDO. The owner sends only the decision and UUID. An approval is consumed transactionally before the tool runs. A lost authorization response can prevent execution. A new operation needs fresh approval. Native app-server permission prompts remain unsupported. All sensitive tools run through the [supervisor policy](workbench-tools.md).

## Pause, resume and stop

- Running means admission is enabled, including idle threads. The active turn pointer alone cannot describe the lifecycle.
- Pause fences dispatch and enters pausing. Already admitted model, file transfer, tool and snapshot work may drain. A final answer can finish normally. A request for more model work reaches the supervisor boundary after Codex records the preceding tool result. The supervisor emits a distinct `execution_terminal` status of `checkpoint` and skips the next provider request. Workflows stage verified outputs, snapshot and release the allocation through their normal commit path. One hidden successor waits under the same accounting root. An interrupted or failed checkpoint never gets a speculative replay.
- Paused means participant barriers and allocation cleanup have completed. Unclaimed work remains held. Expired plan and file retention limits still apply. Unused approvals are revoked. Unanswered questions are parked with null expiry. Resume then answer any parked questions to release their successors. Checkpoint successors precede ordinary queued work. Restored native sessions retain completed calls and outputs. A model can propose another operation, which is independently authorized. There is no replay of previous tool invocations by the supervisor.
- Stop enters stopping, cancels queued work, closes cards, fences late notifications, stops pending plans and children, and waits for terminal cleanup. An operation already executing may have taken effect before cancellation. Existing verified snapshots and committed versions remain authoritative. Resume from stopped reopens admission for new work. Cancelled tasks stay cancelled.
- The alarm retries durable transitions after restart. An attempted but unclaimed Workflow rotates its generation on pause. Refresh the current generation before using the existing per-turn cancel API. A claimed turn retains its original deadline and budget. Recoveries preserve conservative holds on uncertain usage.

A checkpoint successor sends a short continuation instruction and any parked answer to the restored native session. Before calling the provider the gateway locates the original task, acknowledged steers from earlier checkpointed segments and successor instructions in order. For the current segment it keeps the live instructions present in each serialized request. A later acknowledgement cannot invalidate an earlier request. It protects the intervening tool calls, exact arguments and result pairs. It can omit optional tool definitions and shorten long diagnostic output while keeping the status prefix. Missing instructions or an irreducible request beyond 16 items or 8192 serialized bytes fail closed. A failed steer receipt write closes further live delivery for the segment and lets the native task continue. Cancelling a group also retires queued checkpoint successors and their parked questions.

## Internal contracts

SandboxDO issues a separate execution-only control bearer for the staging OSS supervisor. Intercepted `POST https://ai.vela.internal/v1/control` verifies the scope, execution binding and execution switch. The supervisor labels each native starting message and live steer with its distinct physical turn or inbox UUID. The gateway uses those labels to distinguish identical text across independent turns and tool calls, and removes the outer labels before measuring or sending provider input. The single app-server reader polls for the first eligible message. It materializes the frozen batch at a quiescent boundary before consuming the send permit. Then it sends `turn/steer` with the matching native thread ID and `expectedTurnId`. A known non-accepting transition returns the message to its existing queued slot. An absent or ambiguous ACK leaves the slot retired and its receipt unknown. Subsequent pending messages can fall back to ordinary queue order at the terminal boundary. Restoring a checkpoint re-freezes previously applied batches and verifies the original bytes.

- `ThreadDO.notifyGroup(ref, { key, root, text })` accepts a stable internal key up to 160 characters, logical turn ID and bounded handoff. It returns only `{ id, status }`. Matching retries read the existing receipt. Send a trusted handoff envelope that labels all result content as untrusted. An active primary for the same root may receive a live steer. A different root, non-accepting primary or idle thread uses the durable queue. The coordinator releases the primary slot when the proposal is published. The outstanding proposal counts against the queue limit until exchanged for its continuation. A notification carrying a file handoff queues for a fresh manifest.
- `ThreadDO.cancelGroupInput(ref, key)` retires a pending or queued notification. It returns false once the send permit is spent. The coordinator should also cancel its own pending graph work. `ThreadDO.controlState(ref)` returns the durable phase and epoch.
- `DagDO.participants(ref)` derives child membership from committed nonterminal plans. Persist every child ID before initialize or create. `DagDO.barrier(ref, action, epoch)` serializes scheduler admission with lifecycle changes and calls `ThreadDO.participantControl` on every running child. The root alarm reconciles the result. New participant types must join the same durable traversal. No prompt, tool argument, answer, credential or file content enters Workflow state.

Run `npm run check` locally with Node 24.22.0 and the pinned Codex app-server. Native checks use loopback model fixtures. They do not require hosted inference.
