# Live staging DAG smoke tests

This suite runs Chromium against the fixed Vela staging Pages entry. It uses the deployed Worker, Workflows, Linux sandboxes and the Workers AI OSS model. Every live run consumes shared quota, can incur platform costs and creates two temporary test sessions. Synthetic accounts and chat history follow the application's normal retention. No existing thread or user account is an input.

Run from the repository root with Node 24.22.0. The local guard tests require no Cloudflare access, browser or credentials.

```sh
node --test tests/live/dag/guards.test.mjs
```

For a live run, use the pinned project dependencies, Playwright Chromium and the Cloudflare CLI authenticated for the account containing `vela-staging`. Confirm that the release is idle and reserve an exclusive test window. The CLI needs read access to export the staging CapacityDO ledger. The browser needs the existing private staging gate file, readable only by its owner. Pass the file path through the environment. Keep tracing, debugging, shell echo and network recording disabled.

```sh
export VELA_LIVE=explicit VELA_TARGET=staging
export VELA_GATE_FILE="$PWD/.data/release/access.txt"
node tests/live/dag/run.mjs qa-batch-001
```

The first argument claims a unique local run directory. An optional space-separated case list selects a subset. With no selection the original eight scenarios run in order, ending with `revise-reject`. Select new decision and delivery cases explicitly in separate batches. For example, run just the pending and active cancellation paths with a fresh label during an authorized window.

```sh
node tests/live/dag/run.mjs qa-cancel-001 pending-cancel active-group-cancel
```

| Case | Checks |
| --- | --- |
| `home-channel` | Launch the conversion template. Check both full equations, the channel comparison and the percentage-point gap. Reload and verify an ordinary chat follow-up. |
| `home-capacity` | Edit the summary requirement in the dialog. Verify both capacities and monthly costs and the resulting choice and savings. |
| `home-feedback` | Check both groups of references and their counts, and the priority of the pickup problem. |
| `home-release` | Check both sources of duplicate-charge evidence, the release decision and proposed retest. |
| `csv-typed` | Give the producer exactly one file, two ordered columns and string rows without a header. Require a verified delivery, full inspection and approval before a real downstream read, then compare both values. Fetch the approved file in the owner browser at the first observation of approval, before checking downstream text. Require the exact bytes and SHA-256, two rows and a foreign 404. |
| `triple` | Three independent synthetic tasks. Wait for two uniquely bound questions and a third plain reply, checkpoint A, answer B, resume and answer A. Require positive three-way physical overlap and verified releases. |
| `recent-task` | Submit one synthetic standalone task, open it via 最近任务, go back, refresh and reopen the same task with the original title and text. |
| `steer-plan` | Hold one exact synthetic question open. Send an ordinary steer with a fully specified plan, answer once, then decline the proposed work. Extra provider calls are reported separately. |
| `success` | Two workers execute concurrently. The join starts after both end and returns both random tags. |
| `pending-cancel` | Cancel before dispatch, verify zero worker permits and reject the old confirmation with 409. |
| `pause` | Park a pending question, verify the checkpoint and queued physical successor, resume, answer the same child once, then verify the joined result. |
| `node-cancel` | Cancel one started worker, retain its successful sibling, skip the blocked join and check that no join permit was issued. |
| `group-cancel` | Cancel as soon as both workers enter the running scheduler state. Record whether a physical start was visible at that instant. |
| `active-group-cancel` | Wait for a real child question with its own permit. Cancel the group, verify the questions closed unanswered, and rule out a join or summary. |
| `role-isolation` | Optional negative case. Assign only the first worker a question. Fail if the sibling repeats it. If the assignment is respected, stop the group while the question is open. Never answer either card. |
| `budget-failure` | Use a one-token child limit, verify failure before model access, preserve the sibling, and check the retry refusal without a new run. |
| `revise-reject` | Replace an unconfirmed plan, reject stale confirmation and decline V2. No permit follows rejection. |
| `reject` | Close V1 without starting a child or another primary. Refuse stale confirmation. |
| `direct` | Answer with exactly one message in direct mode. Refuse stale confirmation. |
| `replan` | Replace V1 via prepare_dag, require a fresh decision, reject stale V1, decline V2 and verify no further calls. |
| `csv-review` | Write one synthetic CSV, verify the reviewer inspected and approved it before the dependent ran, compare the owner's download hash and row count and deny access to the other account. |
| `csv-missing` | Request a text-only first attempt. Require delivery_missing, one isolated correction and the same reviewer and download checks. |
| `csv-malformed` | Request a one-row file against a two-row minimum, including on correction. Require two delivery_rows failures, no third attempt, no consumer or reviewer permit and no file access. |

The browser uses authenticated same-origin requests for setup, reads, negative API checks and emergency stop. It exercises the actual composer, plan cards, controls and question form. Only the native access gate may redirect once, back to the fixed task page. The harness arms one exact path and body per operation. The workbench may also post status batches and read acknowledgements for workspaces created within this session. The home scenarios allow at most one get_dag_results lookup on the authenticated summary segment. They forbid workspace reads in that phase. The CSV scenarios allow up to four read queries on the confirmed summary. For typed CSV the read-only reviewer can list or read up to three times before inspect_candidates and submit_review. A review cannot be approved on the basis of list/read receipts alone. The runner stops if it observes an excess. In-flight operations may raise the final count. An unexpected command or tool request fails the case. No interactive shell, network, file or package approvals are sent. Only the CSV producer receives write_output authority for its required file. The trial grants access to the entire pair of attachments. Matching branch formulas corroborate the assigned tasks, but the activity label cannot prove which path a read used. The reviewer receives fixed candidate access. The pause case gives ask_user only to the first worker and checks one answer, one successful sibling and a summary with no replan or shell. Every case requires an authenticated WebSocket for its new thread.

Each home scenario checks the pinned template version, summary-only payload, both original file receipts and the locally recomputed plan digest. The initial view must show one decision and three pending workers with no physical primary and no costs. Model planning, a second pending version or early execution blocks confirmation. Update and review the template fixture digest before testing any changed template. The browser checks the completed article's visible response and repeats it after reload. A single canonical echo matching all three untruncated released texts must show the released join with a collapsed 查看原始回复 control. Expanding must reveal the exact stored assistant text. Ordinary responses must have no disclosure. The business assertions inspect only the visible answer. The conversion case repeats the display checks after its follow-up.

The CSV cases read withheld details during a review when the polling window permits it. A false held flag means that the review completed too quickly to prove interim visibility. The final checks always require the expected release or refusal. A provider that corrects the initial malformed file early, omits an expected step or changes the plan fails the corresponding scenario. Inspect the receipts before drawing conclusions about that branch.

The runner checks completion, independent owner isolation, refresh stability and usage against fresh ledger exports. The suite has a 50-permit target per batch, with smaller per-case ceilings. Count earlier batches and separate suites against the same operator-approved allowance. This runner cannot enforce a shared budget across separate invocations. The limits are checked before each case and while observing the running graph. A server-side provider request already in flight cannot be recalled. The deployed application retains its own limits.

Only redacted timing, state, case, request and usage summaries are saved under `.data/live/dag/<label>/results.json`. The short-lived database export is private and removed after each read. Private sessions are revoked and checked for HTTP 401. If the model deviates, the runner attempts to stop its own unfinished chat and exits. Never replay a missing acknowledgement or automate retries by changing labels. Resolve uncertain work and ledger deltas before scheduling another independent run. Retry only an eligible failed node with separate owner confirmation in the product. The low-budget case checks refusal, and never forces a failure inside the runtime.
