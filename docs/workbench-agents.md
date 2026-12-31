# Concurrent delegation and review

Use a new staging OSS thread with the matching container image. Ask for a group of 2–8 workers and describe dependencies, limits, and any files requiring independent review. For example, “请一个子任务在 outputs/ 生成不超过 1 KB 的说明，另一个只读评审任务核对要求。请先给我计划确认。” Check the proposed dependencies and limits before confirming. Ordinary replies continue to work without delegation.

## Groups and control

The [delegation API](agent-dag-api.md) uses the signed-in owner, staging gate and same-origin JSON. A successful proposal releases the primary session after its cleanup and durable publication. A further conversation turn can generate another proposal while earlier work is pending or running. Different logical turns can each have a version 1. Use the entire displayed `{turnId,version,digest}` for every command. Use a unique idempotency key per decision, including cancellation. On a conflicting version refresh the list and ask for a fresh decision. Poll all open groups even with an idle primary.

| Operation under /api/threads/{threadId}/dags | Behavior |
| --- | --- |
| GET | All versions in creation order. Keep revision history grouped by turnId. |
| POST /confirm | Dispatch the exact awaiting version. Every replacement needs new approval. |
| POST /revise | Include `text` with the natural-language change for the selected version. |
| POST /reject | Close the proposal. No new model request or child execution follows. |
| POST /direct | Answer on the original primary session with both planning tools disabled. |
| POST /replan | Request a new proposal without feedback. Wait for confirmation on the new version. |
| POST /cancel | Include `run` for the whole group. For one pending or running attempt, send `nodeId` and `attempt` without `run`. |
| POST /retry | Confirm a failed worker's `nodeId` and `attempt` on the same approved version. |
| GET /{turnId}/{version}/nodes/{id} | Node detail. Pass the returned `nextCursor` as the `cursor` query string for the next page until null. |
| GET /{turnId}/{version}/nodes/{id}/artifacts/{index} | Authenticated download. Use the supplied relative URL. |

Node details return up to 16,384 UTF-16 units and 50 activities per page. Append text and activities, replace the artifact list, and refresh from the first page to see newly completed activity. Render all user/model text and paths literally. No bearer, object key, child thread or native session ID belongs in the UI. A pending cancellation can display `cancelling: true` until workflow and container cleanup complete. A terminal or unknown node rejects cancellation. Descendants of an unsuccessful node are skipped. Other branches continue.

The thread-wide [control API](workbench-control.md) pauses, resumes or stops every outstanding group and the primary together. Cancelling one node remains possible while paused. The scheduler persists identities before dispatch. On staging, overlapping groups in one thread can run up to 30 children together. Each plan still contains 2–8 nodes. CapacityDO limits each owner to 30 running children across threads, with 50 slots shared by all owners, primaries and children. See [operating limits](operations.md#limits-and-costs) for other environments. A blocked ready node waits for a free slot in this thread. Capacity exhaustion elsewhere remains subject to the standard Workflow retries and physical turn deadline.

## Recovering a dependency failure

After the summary finishes and the thread is idle, check [retry eligibility](agent-dag-api.md#retrying-a-failed-worker). For example, if Bank failed before taking any action, Checker succeeded and Auditor was skipped waiting for both, retry Bank. Checker keeps its released receipts. Auditor waits until both inputs are successful and all review gates release. If two roots failed, confirm each separately after the previous recovery finishes. A failed reviewer or a rejected verdict continues to block publication. A reviewer skipped because a candidate failed can run for the first time against the exact recovered candidate set.

The coordinator reserves a new child identity and sandbox, keeps the original reference and frozen file inputs, and charges every request against the original root and node limits. A consumed approval, answered interaction or potentially consequential mutation prevents replay. A failed physical turn also needs an empty artifact set. The [delivery checks](agent-dag-api.md#delivery-contracts) allow one isolated correction of an unpublished file after physical success, then one eligible owner-authorized retry. Every new sensitive operation needs fresh approval. Existing plans can qualify when their durable records prove the same conditions. The original expiry and any stop since the user request remain binding. Model permits and file integrity checks still apply at execution time.

A new Workflow run uses the same plan version with its own fenced run number. The previous terminal physical summary supplies one queue slot for the next summary. A lost acceptance response recovers the same slot. The original proposal remains the material source. Each rejoin uses a distinct result receipt and cannot generate another proposal. Completed branches, old messages, file receipts and accounting remain available under their ordinary retention rules.

## Scope and delivery

Before confirming, check the exact delivery names, types, required flags and CSV row and column requirements. Ask for a revision if any required delivery is absent. For example, “请让整理任务交付 sales.csv，至少两条数据，表头包含日期和金额。请让评审任务核对金额，评审通过后再汇总。” The [delivery contract](agent-dag-api.md#delivery-contracts) records structural verification separately from semantic approval.

Workers and reviewers use distinct child threads, sandboxes, snapshots and native sessions. Neither can delegate. Workers receive only the [approved inputs and tools](agent-dag-api.md#agent-inputs-and-tools). Selected root attachments and project files are frozen at proposal commit. Later primary edits do not change that copy. The [file handoff](workbench-files.md) to a dependent or summary uses only successful, released outputs. No child can modify the primary project directly.

The original logical turn owns its revisions, reviews, worker calls, summary and checkpoint successors. The supported node settings in a proposal are optional `role` (worker by default, or reviewer), `model` (only gpt-oss-20b) and an integer `tokenLimit` from 1 to 2,000,000 weighted tokens. Describe changes via revision. They are part of the immutable digest. Every call reserves input plus bounded output against the smaller of remaining node and shared root capacity, including unsettled holds. Actual usage reconciles through the existing ledger. Existing daily and per-physical-turn trial counts, monetary caps and 2M shared root limit still apply. Low limits can prevent even the first request.

Revisions, replanning and direct answers queue on the original primary session. Each completed join uses one source-bound `ThreadDO.notifyGroup` receipt. A matching active logical root can receive a text-only result by native steer. File-bearing results require a fresh input manifest. They queue, as do notifications for idle, unrelated or non-accepting primaries. The durable queue reuses the same native session with a new physical ID. A pending steer can fall back to that queue. An unknown send is never resent blindly. Cancelling a group retires any unsent result and targets only its own continuation. No hidden instructions appear as user messages.

## Independent review

A reviewer is a leaf that depends on one or more workers. It checks the complete current output set of each direct parent. Any other worker consuming a reviewed parent must also wait for all that parent's reviewers. Cycles including these implicit waits are invalid. The coordinator freezes each successful worker's output receipts, then binds the review to a digest of the immutable proposal, reviewer ID, direct parent IDs, exact artifact identities, paths, sizes, SHA-256 hashes, versions and expiry times.

The supervisor receives the trusted read-only flag, no download bearer and only list/read dynamic tools. The gateway additionally offers `inspect_candidates({})` and `submit_review({candidate,verdict,feedback})`. An approval requires a complete inspection in that gateway request. The adapter verifies every frozen upstream object and sends the untruncated contents to the reviewer as untrusted data, then charges the continuation separately. The reviewer must return the same digest, `approve` or `reject`, and nonempty feedback within 500 UTF-16 units and 900 escaped bytes. A rejection can be issued without inspection. A staged verdict takes effect only with matching public text, a successful terminal commit, no reviewer artifacts, clean allocation release and current receipt checks.

| Node field | Meaning |
| --- | --- |
| publication absent | No independent review gate. |
| publication held | Review is incomplete. Downloads, candidate text and downstream handoff are withheld. |
| publication approved | All assigned reviews approved the exact set. Object identity and expiry are checked again on access. |
| publication blocked | A required review failed, was skipped or cancelled, rejected, or lacked a matching receipt. |
| review | The reviewer's accepted `{candidate,verdict,feedback}` for this version. Treat feedback as untrusted text. |

Reviewed output is limited to 2048 aggregate UTF-8 bytes per reviewer with no NUL, and 3072 JSON-escaped bytes including paths and framing for the inspection. The complete provider request must still fit 8192 bytes. Missing candidates yield `missing_candidate`, excessive raw bytes yield `review_too_large`, and stale or unstaged final verdicts yield `invalid_review`. Binary data, excess escaping or insufficient context cannot be approved. The adapter requests rejection when it cannot present all files. An interrupted or malformed exchange can instead fail execution. Rejection feedback is available to the owner and in the summary. A fresh candidate needs a new approved plan. These review limits leave ordinary worker outputs unchanged.

## Local verification

Use Node 24.22.0, the pinned native Codex CLI, and VELA_TARGET=staging. Run `npm run check`, then `node tests/dag/integration.mjs` with port 8976 free. Local browser and integration fixtures use a simulated sandbox. Native read-only session checks use loopback model fixtures. No hosted inference or deployment is required.
