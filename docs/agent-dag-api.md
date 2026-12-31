# Agent delegation API

All routes use the signed-in owner and the existing staging access gate. Writes require same-origin JSON and an `Idempotency-Key` of 1–128 visible ASCII characters. Use a fresh key for each user decision. A matching retry returns the current view with no further effects. Reusing the key for another command or acting on a stale version returns 409. Authentication, ownership, invalid input, disabled execution and trial exhaustion return the existing 401, 404, 400, 403 and 429 error envelopes respectively.

See [workbench groups and independent review](workbench-agents.md) for the concurrent scheduling, token settings and publication rules. This page describes the common request and response fields.

## Built-in examples

Submit an explicit template selection as the first message of an empty ordinary chat. Use the regular `POST /api/threads/{threadId}/turns` route and its idempotency header. The request body follows this contract.

```ts
{
  exampleId: "conversion-v1" | "feedback-v1" | "release-v1" | "capacity-v1"
  firstTurnOnly: true
  attachmentIds: [string, string]
  text: string
  harness?: "codex"
}
```

The text is the editable synthesis request, up to 200 well-formed UTF-16 units with no NUL and nonempty after trimming. The server prepends the example title to the displayed user message. Upload the two exact UTF-8 files from `src/contracts/examples.ts` into the new chat in template order. The server checks ready owner-bound upload IDs, ordered names, versioned receipts and content hashes. It creates the fixed two parallel workers and their text-only dependent. Each worker may read both attachments and is assigned one path. The dependent receives both released branch results without file tools. The final primary uses released text and the original synthesis request.

Creation returns the ordinary 201 turn receipt. Publication uses the durable proposal outbox. Poll messages and plans until the card arrives. The first example version has an `exampleId`, no assistant message, no planning model call and no physical primary segment. The decision is the first vertex in the execution view. The plan digest binds the selected version, ordered inputs, request and fixed plan. Only an explicit owner decision can dispatch the group. Revisions and later messages use ordinary model execution. Rejecting a proposal uses no inference.

Replay only the same key and exact body after a lost receipt. A different submission in the same chat yields 409. Unknown versions, extra plan fields or unsupported servers return 400. Never drop the selector to retry as plain text. Ordinary first messages, including previous examples, retain their original request digest and behavior. A prior uncertain response takes precedence over a subsequent error.

## Plans

`GET /api/threads/{threadId}/dags` returns `{dags: DagView[]}` in creation order. The pair of logical user turn and version identifies a plan. Poll while the thread is active and refresh after actions. The ordinary chat event stream continues to deliver primary text under the same turn. A segment terminal event can precede a proposal. Use the thread's active pointer and the DAG view to determine whether the whole task has finished.

```ts
type DagView = {
  exampleId?: string
  turnId: string
  version: number
  run: number
  digest: string
  summaryFile?: string
  title: string
  createdAt: number
  expiresAt: number
  feedback?: string
  status: "awaiting_confirmation" | "running" | "cancelling" | "cancelled"
        | "revising" | "revised" | "rejected" | "resuming"
        | "completed" | "failed" | "expired"
  nodes: Array<{
    id: string
    title: string
    task: string
    inputs?: string[]
    tools?: string[]
    outputs?: Array<{
      name: string
      type: "text" | "json" | "csv" | "file"
      required: boolean
      minRows?: number
      columns?: string[]
    }>
    validation?: "verified" | "failed"
    repair?: boolean
    dependsOn: string[]
    role?: "worker" | "reviewer"
    source?: "root_user" | "candidates"
    model?: "gpt-oss-20b"
    tokenLimit?: number
    attempt: number
    retryable: boolean
    retryDenied?: RetryDenied
    history?: Array<{
      attempt: number
      status: "failed" | "skipped"
      error?: string
      endedAt?: number
      validation?: "verified" | "failed"
      repair?: boolean
    }>
    cancelling?: boolean
    publication?: "held" | "approved" | "blocked"
    review?: { candidate: string, verdict: "approve" | "reject", feedback: string }
    status: "pending" | "running" | "succeeded" | "failed" | "skipped" | "cancelled"
    error?: string
  }>
}
```

Timestamps are Unix milliseconds. Proposals expire 24 hours after the verified primary terminal commit. The active segment deadline is suspended at the proposal boundary. Every continuation and node has its own 30-minute deadline. Each proposal requires fresh approval. A root can dispatch at most three graphs.

`POST /api/threads/{threadId}/dags/{action}` returns the same view as GET. Send the displayed `{turnId, version, digest}` unchanged. Add a `text` string only for `revise`, with 1–500 trimmed UTF-16 units and at most 900 JSON-escaped UTF-8 bytes. No graph payload, owner or model setting is accepted.

| Action | Result |
| --- | --- |
| `confirm` | Starts execution for that version only. |
| `revise` | Resumes Codex for a replacement proposal. The old version becomes revised when a new plan is published. |
| `reject` | Close the proposal as `rejected`. Keep the completed proposal in chat. No model continuation or child runs. |
| `direct` | Resume the primary to answer the original request without delegation. Skip the proposed children. |
| `replan` | Ask for a new plan without feedback. The new version and digest require a separate confirmation. |
| `cancel` | To stop a group, include its displayed `run`. To stop one pending or running child, include only `nodeId` and `attempt` alongside the usual turn, version and digest. Omitted run or attempt addresses only the first run or first attempt. |
| `retry` | After owner confirmation, include the exact failed worker's `nodeId` and `attempt`. The server rechecks eligibility and starts one fresh attempt in the approved version. |

Confirm, revise, replan, direct and reject apply only to the latest awaiting version of each logical turn. Publishing a proposal frees the primary slot. Reject closes that wait even if the model budget is exhausted. Cancel stops the logical task or group and records cancellation. It remains available during execution and resumption. Neither decision authorizes a replacement. Independent conversation turns can still run.

Direct answers and summaries use `resuming` until the primary finishes. A completed summary may include failed or skipped nodes. Replan and revise use `revising` until publication marks the previous version `revised`. If the replacement fails, the task is marked failed and the prior plan stays closed. Use the execution view to distinguish each decision and any primary continuation.

## Agent inputs and tools

The primary proposes the same schema with `prepare_dag` and `revise_dag`. Only the owner can approve it. Show each objective (`task`), input selector, authorized tool, delivery contract and any `summaryFile` before confirmation. The plan digest covers these fields. A replacement needs fresh confirmation. The example assumes an instruction on line 1, a pasted table on lines 2–5 and an owner question assigned only to the second worker.

```json
{
  "title": "核对表格",
  "summaryFile": "",
  "nodes": [
    {"id":"count","title":"汇总","task":"计算表中合计","role":"worker","dependsOn":[],"inputs":["lines:2-5"],"tools":[],"tokenLimit":200000},
    {"id":"unit","title":"单位","task":"请用户确认金额单位","role":"worker","dependsOn":[],"inputs":[],"tools":["ask_user"],"tokenLimit":200000},
    {"id":"check","title":"核对","task":"结合两项结果核对金额","role":"worker","dependsOn":["count","unit"],"inputs":["upstream:count","upstream:unit"],"tools":[],"tokenLimit":200000}
  ]
}
```

| Input | Material authorized |
| --- | --- |
| `lines:S-E` | One nonempty, inclusive, one-based range in the original logical request. LF separates lines. Internal LF or CRLF, whitespace, Unicode and empty lines are preserved. Exclude the separator following the last selected line. Use `lines:3-3` for a single line. |
| `root_user` | Full original message, including any instructions it contains. Select only for wholly shared material. Mutually exclusive with a range. |
| `attachments` | All original turn attachments, including selected project references, in `inbox/current/`. |
| `project` | All project inputs frozen at proposal commit. Later edits stay separate. |
| `upstream:ID` | Released text excerpts and files from one direct dependency. Each `dependsOn` edge orders execution and enforces review gates even without this selector. |

Use unique selectors only. No selector grants access to unrelated turns, revision feedback or live additions. The handoff separates the objective from untrusted data. The adapter inlines selected text or offers all its exact pages via `read_source`, even with `tools:[]`. A model can choose the wrong lines or repeat instructions in its objective. Review the explicit scope before confirming. There is no automatic classification of the user's intent.

Worker tools are a unique subset of `list_files`, `read_file`, `write_output`, `write_file`, `edit_file`, `ask_user`, `run_shell`, `https_get`, `npm_install`, `npm_ci`. Select only the needed tools. File reads require both material selection and a suitable tool. Shell can read and change the entire isolated child workspace. Sensitive operations still require separate [exact owner approval](workbench-tools.md). Reviewers use empty lists and a fixed candidate-only read and review policy. Children cannot delegate.

New worker lists default to empty. The adapter accepts the older explicit `source:"root_user"` as a full-text selection when `inputs` is absent. Reviewers only allow legacy `source:"candidates"`. Already published historical workers with neither list retain their original text, frozen files and direct dependencies. A missing tool grant conveys no workbench permission. Checkpoints and permitted retries use the same scope. The published `inputs` list is authoritative for new workers. The execution view's `source` records delivery of original text, possibly a selected range.

When all nodes declare `outputs: []` and `summaryFile` is absent or empty, the primary summarizes released text without workspace tools. A dedicated summary can look up one scoped result via `get_dag_results` per signed request. An inline delivery has no additional result lookup authority. On upgrade, complete, valid workspace read pairs in the protected text-only summary history stay in the native transcript. The adapter omits them from the provider request while continuing to reject duplicate call IDs and fresh file reads.

Other summaries can list or read files up to three times in total. The adapter counts the protected native history across checkpoints before trimming, then requires a final answer or the one permitted write. When lookup is no longer offered, its 1 KiB reserve becomes available for the final request under the same 8 KiB ceiling. A named file in the approved plan permits one `write_output` of that exact filename, matching `^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$`, with up to 4096 UTF-16 units. This summary queues for its own segment. No summary permits new questions, shell, package installation, HTTP, planning or revision. Additional work needs a new owner action.

## Delivery contracts

The owner approves the exact `outputs` list with each worker's objective, tools and inputs. A worker can return a message alone with `outputs: []`. An omitted list preserves the older behavior of accepting ordinary files without any required names or structural promises. Reviewers cannot promise files. The separate `summaryFile` setting grants limited write permission to the primary and never satisfies a worker requirement.

For example, a worker checking two data rows can propose this node.

```json
{
  "id": "sales",
  "title": "核对销售记录",
  "role": "worker",
  "task": "交付两条已核对的销售记录",
  "dependsOn": [],
  "inputs": ["lines:2-4"],
  "tools": ["write_output"],
  "outputs": [
    {"name": "sales.csv", "type": "csv", "required": true, "minRows": 2, "columns": ["日期", "金额"]}
  ],
  "tokenLimit": 200000
}
```

A list permits up to 20 unique relative names under `outputs/`. Omit this directory from each name. Each of up to 16 slash-separated components matches `^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$`, within 240 characters total. A file cannot also be a directory. Grant `write_output` for one bare filename. Multiple required files or a nested name need `write_file` or separately approved `run_shell`. The gateway checks exact declared names on direct output writes and file changes in `outputs/`. Shell can change the entire isolated workspace. The coordinator rejects extra files regardless of tool.

Optional files can be absent. Every present declared file must be nonempty and pass its checks. The coordinator streams the complete private object and verifies the child, terminal segment, key, version, size, metadata, expiry and SHA-256 before success. The existing 100 MB per-file and 500 MB total limits apply. Structured parsing has a separate 256 KiB aggregate limit per attempt. Excess size fails closed without sampling. The independent review limits remain smaller.

| Type | Checks |
| --- | --- |
| `file` | Exact bytes, including binary data. No content interpretation. |
| `text` | Strict UTF-8, no NUL and some non-whitespace text. |
| `json` | Text checks and a complete JSON parse. |
| `csv` | Text checks, comma delimiter, LF or CRLF, double-quoted fields with escaped quotes and embedded newlines. Require a nonblank unique header, up to 256 fields, uniform width and no entirely blank data records. |

For CSV, `minRows` counts data records after the header. It defaults to 1 and accepts integers from 0 to 100000. The optional `columns` array requires the named headers, case sensitive, in any order. Other columns are allowed. Supply at most 64 unique nonblank names of up to 80 UTF-16 units each without surrounding whitespace or control characters. The strict model schema includes all five output fields. Use zero and an empty list for non-CSV types. Other callers can omit those two fields. The plan remains subject to its escaped 4000-byte budget.

When a worker has `write_output` and exactly one declared output, a CSV with a bare name and nonempty `columns`, the staging adapter requests `filename` and `rows`. Each data row is an array of strings in the declared column order, with one cell per column. Omit the header. The adapter writes the approved header, separates records with LF and adds no final newline. It quotes fields containing commas, quotes, CR or LF and doubles embedded quotes. It preserves cell contents and never pads missing rows. A short delivery still reaches the coordinator's `minRows` check.

The serialized CSV must fit the existing 4096 UTF-16 unit limit and the continuation must fit the 8 KiB request budget. Native calls and history keep the canonical `filename` and `text` pair. Explicit text passes through unchanged, including any literal escapes or wrappers. All deliveries undergo the same content and review checks.

A `verified` result records the completed checks, including allowed absences. It does not certify meaning or waive review. Require an independent reviewer for content decisions. Reader and transfer endpoints recheck the immutable versions and the entire applicable approved set. A missing or changed object closes release. Failed delivery withholds the worker's claim and all files from detail, summary and downstream use. Dependents wait for any correction and skip on terminal failure. The summary can still report failures alongside successful branches.

| Error | Meaning |
| --- | --- |
| `delivery_missing`, `delivery_empty` | Missing required file or empty declared content. |
| `delivery_utf8`, `delivery_json` | Invalid text encoding, NUL or invalid JSON. |
| `delivery_csv`, `delivery_rows`, `delivery_columns` | Invalid record structure, insufficient data records or missing named headers. |
| `delivery_unexpected`, `delivery_too_large` | Undeclared output or excess structured bytes. |
| `delivery_unavailable` | A receipt, immutable object or complete digest could not be verified. A dependent can also be skipped for this reason. |

For a missing, empty or malformed declared delivery, the coordinator can make one automatic correction before joining. It requires a clean terminal child, known private result and available budget. Unknown outcomes, unexpected files, oversized data, unavailable receipts, approvals in use, answers and potentially consequential activity block that correction. A private `write_output` alone can be safely discarded. The new isolated child gets the same objective, frozen inputs, tools and contract with a safe failure code. Sensitive actions require fresh approval. The attempt increments with `repair: true` in the same `run`. The superseded failure remains in `history`. A correction counts against the original node and root limits, uses a normal child slot and has the usual physical turn deadline. There is no automatic correction after an explicit retry.

## Retrying a failed worker

Use `POST /api/threads/{threadId}/dags/retry` with the exact displayed `{turnId, version, digest, nodeId, attempt}`. Ask the owner to confirm the named task, the possible recovery of skipped dependents, and additional usage under the existing limits. Keep the same idempotency key on network retries. Refresh on a conflict. Never submit a new request automatically after a failure. Only this endpoint and single-node cancellation accept `attempt`.

Show the action only for a failed current node with `retryable === true`. A missing field grants no authority. Each node starts at attempt 1. A failed worker can have one explicit owner-authorized retry, even after a safe automatic correction fails. When a skip clears, the new attempt is its first actual execution. An attempt can span checkpoints. `history` preserves the superseded failures and skips, oldest first. The [execution view](execution-api.md) links each physical segment and model round to the appropriate attempt. A new join and summary retain the same logical turn, version and proposal digest. The plan's one-based `run` increases when a retry reserves its primary slot. Only group cancellation accepts `run`. A refused reservation returns 409 even on replay of its original key. It preserves the previous run and attempts. After refreshing the view, a newly confirmed retry needs a fresh key. If an admitted retry ends before rejoin, messages and workspace status reflect that outcome. The previous physical summary remains visible in the execution graph.

A failed primary summary closes the retry path if any segment of that summary consumed an approval or received an answer, including before a checkpoint. The coordinator estimates the new worker’s first serialized request with the original input, task, upstream context, file hints and tools. Both the node and root must have room for that input and at least one output token. This check incurs no charge. The provider permit still checks live capacity at dispatch and later calls can exhaust the remaining budget.

The [RetryDenied contract](../src/contracts/dag.ts) describes a failed node's current eligibility. A decision can become stale while the page is open.

| Code | Meaning |
| --- | --- |
| `not_joined` | Wait for a terminal summary. Cancelled groups and unapproved versions stay closed. |
| `reviewer`, `retry_limit` | The role is ineligible or this worker already used its retry. |
| `stale_plan`, `expired` | A newer version exists for that turn or the original confirmation window expired. |
| `thread_unavailable` | The thread is busy, paused, archived, stopped since the request, or lacks a reusable terminal summary and frozen proposal. |
| `unsafe_attempt` | A clean failed child could not be verified or the attempt may have acted on an approval, answer, or mutation. |
| `missing_inputs` | Required upstream receipts or reviews cannot be validated. |
| `budget_exhausted`, `trial_budget_exhausted`, `execution_disabled` | The node or root lacks minimum capacity, the shared trial is exhausted, or the execution switch is off. |

## Node detail

`GET /api/threads/{threadId}/dags/{turnId}/{version}/nodes/{nodeId}` returns the following view. Render public output and labels as untrusted text.

```ts
type Detail = {
  text: string
  nextCursor: string | null
  activities: Array<{label: string, completed: boolean}>
  artifacts: Array<{
    artifactId: string
    name: string
    size: number
    sha256: string
    expiresAt: number
    url: string
  }>
}
```

The default detail shows the current attempt. Add `?attempt=N` and keep that value across cursor pages to pin an attempt, including historical activities and any previously visible text. Unknown attempts return 404. Prior failed or skipped attempts cannot release artifacts. Use the server-provided relative URL under the same node path with `/artifacts/{index}` and any included attempt query for a GET download. The index is local to the node. The server verifies parent ownership, version, successful node, child membership, expiration and exact R2 versions. No internal child thread IDs or storage keys are exposed. Each page contains up to 50 activities and 16,384 UTF-16 units of text. Pass nextCursor as ?cursor= for more. On a confirmed plan, each dependent child receives complete files from explicitly selected, successful and released direct dependencies under `upstream/<node-id>/`. The primary summary gets outputs from all successful and released nodes in that version. The runtime verifies size and SHA-256 before exposing them. See [workbench files](workbench-files.md).

## Local checks

After `npm run build`, run `node tests/dag/integration.mjs` on a free port 8976. That local runtime accepts the deterministic `VELA_CANARY_DAG` prompt and exercises real workflows with a simulated sandbox. The staging Workers AI path uses the actual model tool call. A suitable trial message is “请委派两个 Agent，分别列出两种方案的优缺点，再由第三个 Agent 根据两份结果汇总。请先提交计划等我确认。” The model can answer ordinary messages directly.
