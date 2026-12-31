# Parallel dispatch and account priority

## Owner APIs

All routes use the existing access gate and signed-in session. Writes require a same-origin request and JSON. No response exposes another owner's work or a private child identifier.

| Route | Contract |
| --- | --- |
| `GET /api/account/priority` | Returns `{"defaultPriority":1}` for a new account. |
| `POST /api/account/priority` | Accepts exactly `{"defaultPriority":3}` with an integer from 1 to 3. Returns the saved value. |
| `GET /api/threads/{threadId}/turns/{turnId}/admission` | Takes a public logical turn ID. Returns `{ status, priority, position, error? }`. Foreign, hidden and unknown IDs return 404. |

`status` describes the primary allocation for this logical turn. `queued` includes work waiting for its turn on this thread, a paused successor and a primary waiting for capacity. `running` starts when the Workflow has acquired capacity and claimed the turn, and includes cancellation in progress. `idle` covers terminal turns and periods with no requested primary, including delegation. The normal thread controls, task state and execution graph supply lifecycle details.

`position` is a one-based rank among the current owner's waiting primaries in the global capacity queue. It is null before this thread's head enters that queue, during local FIFO waiting, after a grant and outside a live admission. Rank can change with priority, age and eligibility. It gives no cross-owner order or ETA. `error` can report `trial_budget_exhausted` or `execution_disabled` when the admission check fails after submission.

## Worker integration

Use `ThreadDO.createStandaloneTurn({...input, priority?})` only for a standalone task's first turn, after usual ownership, quota, prompt and attachment checks. The input otherwise matches `CreateTurnInput`. Explicit priority must be an integer from 1 to 3. Repeat the same command and idempotency key to recover the original receipt. Changing explicit priority conflicts, as does using a fresh key on a nonempty thread. Later chat and ordinary submissions use `createTurn`. The public chat and control APIs reject explicit priority. A task list can call `ThreadDO.admission({ownerId,threadId,turnId})` for each authorized public root.

Submission snapshots the account setting, including queued chat, deferred steering and explicit queue actions. Checkpoint, revision and group successors inherit the root priority. Child dispatches use the coordinator's original root priority. Old turns and accounts default to 1. Changes never preempt running work or reorder a thread's messages.

## Dispatch and recovery

ThreadDO selects one head in its existing local order. On staging, CapacityDO grants up to 20 independent primaries and 30 children per owner, sharing 50 slots across all owners. The default limits remain 2 primaries and 3 children per owner and 5 slots globally. The global SQLite transaction skips saturated owners and busy threads, chooses higher priority first and breaks ties by queue insertion sequence. After 120 seconds a ticket outranks every younger unprotected ticket. Protected tickets run FIFO. A sleeping Workflow holds no speculative allocation. A busy result is durable, followed by a five-second Workflow sleep until the existing 30-minute deadline from activation. The next eligible poll claims a free slot.

Pause rotates any outstanding generation before its execution binding, including a saved pre-upgrade claim. Stop fences that generation in the initial control transaction. Cleanup attempts to drain abandoned tickets and unacknowledged grants before waiting for the DAG barrier. If a sandbox was booting, cleanup must confirm shutdown before releasing its lease. The alarm retries failed closures before dispatching another head. Claimed work keeps its reservation until Sandbox shutdown succeeds. Model credentials are issued only after admission. The Workflow persists IDs and receipts, never prompts or file contents.

A stale generation or definitive cancellation, permission denial or exhausted budget ends retries for the affected Workflow step. After a successful claim, failure still goes through the idempotent terminal commit and cleanup outbox. A lost execution submission acknowledgement never authorizes another runtime POST. The outbox retains the lease until Sandbox shutdown is confirmed. Transient RPC failures use bounded Workflow retries, and the alarm recovers unfinished cleanup.

CapacityDO migrations 5 and 6 preserve existing reservations, controls and money counters, add the queue and account settings, and backfill trial-day and segment aggregates. ThreadDO migration 13 adds priority, admission errors and the abandonment outbox. There is no D1 migration. See [operating limits](operations.md#limits-and-costs) for budget and reconciliation details.
