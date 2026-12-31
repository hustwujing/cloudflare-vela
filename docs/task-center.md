# Chat and standalone task APIs

Use the existing authenticated same-origin Worker. All writes take JSON and the browser origin. Reads and shell routes use `Cache-Control: no-store`. The access gate preserves `/tasks`, `/tasks/{threadId}` and `/threads/{threadId}` through unlock. After login load the owned workspace before changing selection. A 404 covers unknown, retired, hidden and foreign resources.

## Start a task

1. Generate a fresh random `Idempotency-Key` and POST `/api/tasks` with `{}` or `{"title":"核对月报"}`. The optional title accepts up to 80 Unicode characters after trimming. A blank title falls back to the first message. The 201 body contains the workspace summary including `threadId`. Retry with the same key and title. This ID is also the task ID. The server allocates a separate workspace for every new key. Keep retries scoped to the signed-in account.
2. Upload attachments to `/api/threads/{threadId}/files` as in [files](files.md). The draft is addressable by its owner but omitted from lists until submission. Its first message must go through the submit route.
3. With a fresh `Idempotency-Key`, POST `/api/tasks/{threadId}/submit` with `{"text":"检查数据","attachmentIds":[],"priority":2}`. Only text is required. Optionally include a final `title` after uploading files. It uses the draft title validation (trimmed, well-formed Unicode, no control characters, at most 80 code points). Omitting the field retains the draft title and legacy request digest. An explicit blank title falls back to the first message. Title, attachment binding, revision advance and first turn commit together. Retry with the same key and identical fields, including title presence. Changing the title on replay conflicts. A retry of draft creation must still use the original draft title. Omit priority to snapshot the current account default. Explicit values are integers 1–3 on this endpoint only. The 201 body is the usual turn receipt with `turnId`, `generation`, `status` and optional `attachments`. Replay the same key and body on a lost acknowledgement. A different initial submission conflicts. The trial prompt limit and execution checks are the same as for chat. The account setting uses [priority](parallel-queue.md).
4. Navigate to `/tasks/{threadId}`. Leaving this view does not stop execution. The Worker uses the existing workflows and never needs browser heartbeats. Follow-ups use ordinary thread turns and control actions. No title, message or attachment content belongs in URLs, persistent browser storage, analytics or logs.

Keys are 1–128 visible ASCII characters. Use a new random UUID for each logical command. Preserve the key for retries in memory.

## Read the workspace

| Request | Result |
| --- | --- |
| GET `/api/tasks` | `{tasks: Summary[],nextCursor:string|null}` |
| GET `/api/tasks/{threadId}` | One Summary, including a draft when addressed directly |
| GET `/api/threads` | `{threads: LocalSummary[],nextCursor?:string}` for chats. Use `?archived=1` for archived chats |
| GET `/api/threads/{threadId}` | LocalSummary for either kind |
| POST `/api/threads/status` | `{"threadIds":["…"]}` returns `{threads:Summary[]}` in request order. Send 1–20 distinct owned IDs across either kind. Any missing entry returns 404 for the batch |

Both lists accept `limit` (default 20, max 50), `cursor` (opaque), `q` (case-insensitive literal title substring, up to 160 characters), and `active=1` for non-idle work. Order is descending projected update time, then ascending ID. Each request examines at most 50 candidates. Follow a supplied cursor even on a sparse or empty filtered page. Each cursor seals the exact last scanned update time and ID, bound to the owner, list and filters. Retiring that boundary row does not move the next page. Reset pagination on filter changes or a rejected cursor after key rotation. Deduplicate IDs when updates arrive between pages. D1 is an eventual index. Direct reads can briefly return 404 until an outbox retry repairs a failed projection.

Use one visibility-aware refresh for active or visible IDs, with backoff and last-good data on failure. Refresh lists on navigation and after submissions, lifecycle writes and terminal events. A 404 on a batch should trigger list reconciliation. Load individual histories and graphs only for the selected workspace. Avoid polling per message.

LocalSummary includes `threadId`, `kind` (`chat` or `task`), `title` (nullable), `createdAt`, `updatedAt` (Unix ms), `activeTurnId` (nullable), `turnId` (representative public logical root, nullable), `priority` (nullable), `version` (positive integer), `archived`, `unread`, `idle`, `status`, `decisions`, `activity` (latest allowlisted label or null) and `deliverables` (count of unexpired primary artifacts). Use `version` for lifecycle operations. The projection's `eventId` has a different purpose.

Summary for submitted work also includes the following fields.

- `admission` gives primary queue position, priority, state and any rejection reason as in [parallel dispatch](parallel-queue.md).
- `usage` gives whole-workspace model totals including children and follow-ups. Fields are `requests, consumed, pending, estimated, ordinary, cached, cacheWrite, output, microUsd, heldMicroUsd`. The per-turn endpoint gives node details and token limits.
- `subtasks` gives `total, finished, succeeded, failed` across plan versions excluding rejected, revised and expired proposals. Show finished/total for delegated progress. For a primary without a plan, display status and activity. No time estimate is implied.
- `decisions` counts confirmation groups and pending user decisions including active children. The full summary reconciles local state with the DAG. `idle` may remain false after completion while cleanup runs.

Statuses are `draft`, `idle`, `queued`, `running`, `waiting`, `pausing`, `paused`, `resuming`, `cancelling`, `stopped`, `succeeded` and `failed`. A waiting decision can coexist with other work. Always check `decisions` and the control and DAG views. The representative turn may change when a follow-up owns the active slot.

Use `/api/threads/{threadId}` for both kinds. Load `/messages` with its cursor for instructions, results, attachment and artifact receipts, `/events` for live updates, `/turns/{turnId}/execution` for the owner graph, `/control` for steering, pause, resume, stop and approvals, and `/dags` for group decisions and gated outputs. Use each message's logical turn ID and the existing download URLs. Keep the existing authorization, review and visibility rules. See [control](workbench-control.md), [agents](workbench-agents.md) and [project files](workbench-files.md).

## Lifecycle

POST `/api/threads/{threadId}/lifecycle` with exactly one command. A stale version or unsafe transition returns 409. Refresh before offering the action again.

| Body | Behavior |
| --- | --- |
| `{"action":"read","version":7}` | Clears the owner's completion marker and returns LocalSummary. Send the version actually shown after the corresponding history was loaded in the visible view. Never acknowledge a newly fetched version on behalf of an older view |
| `{"action":"archive","version":7}` | Idle chats only. Returns LocalSummary. The archived chat remains readable, including history and downloads. Execution, uploads, file changes and controls are blocked |
| `{"action":"restore","version":8}` | Restores an idle archived chat and returns LocalSummary |
| `{"action":"delete","version":7,"confirm":true}` | Requires explicit owner confirmation of the displayed version and a terminal idle chat or task. Returns `{"deleted":true}` after the durable commit. Remove the selection only after acknowledgement or verified disappearance |

Never offer deletion of an empty workspace, draft, paused, queued, waiting, cancelling or running workspace. The server rechecks current ownership, revision, lifecycle, groups, turn states, pending decisions, in-flight upload writes, admissions, delivery and cleanup obligations. Deletion also checks each existing child against the coordinator’s owner, root, plan version and node before committing. A legacy child with no provable binding blocks deletion with 409 and preserves the entire workspace. An old deletion command cannot remove later work. A lost delete acknowledgement can be reconciled by reloading the owned list and detail. A later request for a retired ID returns 404.

ThreadDO migration 14 adds private lifecycle and file-reference records. Migration 15 adds a nullable private final title, cleared together with the draft title on deletion. Existing chats start unarchived with no retroactive unread markers. The existing UUIDv4 chat IDs and account data remain intact. Task IDs are owner/key-derived UUIDv8 values. No D1 migration is required. Durable deletion first denies access. A high-water tombstone in D1 prevents stale projections or turn locators from recreating an entry. Alarms retry cleanup of the coordinator, bound child threads, stopped sandbox restore handles, thread-scoped private objects, uploads, manifests, history and commands. Ownership fences and metering records remain. No external provider snapshots or accounting records are deleted.

## Reference a project file

POST `/api/threads/{threadId}/project/reference` with a fresh `Idempotency-Key` and the exact pair `{"version":3,"path":"notes/a.txt"}` from the same workspace's project list or history. A 201 returns a ready FileView with `id`, basename, size, MIME, expiry and `project:{version,path}`. Include that ID in `attachmentIds` on a regular turn, task submission, queue command or live steer. Use the upload preview endpoint and existing inbox materialization. The chosen immutable version stays pinned across project changes. A missing or expired version, tombstone or missing object identity returns 404. A mismatched path or changed retry conflicts. The reference expires within 30 days or earlier with its source version. It counts toward the existing upload and attachment quotas. Removing an unused reference keeps the source intact.
