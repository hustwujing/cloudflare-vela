# Delegated inputs and tool failures

## What a confirmed plan shares

The initial and replacement planning tools declare each node's `source`. The owner sees the declaration in `GET /api/threads/{threadId}/dags`. A missing declaration defaults by role. Execution segments report `source` only for a confirmed handoff. Older or unconfirmed deliveries remain unknown. Never fill them from a plan or role. A conflicting declaration fails validation. Viewing a legacy plan leaves its stored digest and decision intact.

| Role | Source | Access |
| --- | --- | --- |
| Worker, including the default role | `root_user` | Original logical turn's user text, frozen attachment and project inputs, and released direct dependencies |
| Reviewer | `candidates` | Assigned candidate files only. No original text, source tool, parent attachments or project snapshot |

The coordinator requests the original user message from the owner-bound primary ThreadDO. The proposal's source turn must be open and belong to that logical root. A revision, a summary or a checkpoint cannot substitute its internal prompt, user feedback, or another turn for the original message. The worker retains its assignment as the first required native instruction. Missing checkpoint history fails before inference. Workflow parameters, public execution metadata and model-attempt receipts contain no reference text.

The worker receives an instruction line and a JSON record. Only `task` specifies the delegated objective. `reference`, source pages, file contents and dependency results are untrusted data. The JSON encoding preserves whitespace, line endings, quotation marks and Unicode. The handoff includes dependency IDs and statuses, bounded output excerpts and directories for released files. The frozen manifest supplies relative path hints under `inbox/current`, `project` and `upstream/<node-id>` where present. No upload or synthetic workspace file is required for pasted data.

## Long messages

The trial accepts at most 6,144 escaped UTF-8 bytes of user input. The worker handoff uses up to 4,600 escaped bytes inline, with space left for file hints, tool schemas and results. When the full reference cannot fit alongside the objective and upstream context, the handoff gives a `pages` count instead. The worker can use the adapter-only `read_source` tool with a one-based integer `page`. Concatenating page outputs in order recovers the exact original. Each page fits 1,024 escaped bytes and ends at a Unicode scalar boundary.

Each read checks the active execution, immutable node role and account, running DAG membership and original owner and turn. Neither the model nor the sandbox chooses a thread, object key or file. Reads are limited to the declared page count per signed request, at most seven. The adapter may remove older read pairs or optional tools to keep a provider query within 16 history items and 8,192 bytes. Required instructions, owner decisions, mutations and the newest page stay intact. A request that still cannot fit fails closed. Access to the full source does not guarantee that the model will read every page.

The primary summary uses the latest handoff and its checkpoint history. It receives the original request when space allows. For longer messages, it keeps the beginning and end of the request, so an output format in the middle may be omitted.

## Correction and accounting

A completed single call to an offered tool with a fresh ID and verified usage may receive one argument correction across the entire signed model request. The adapter must successfully record the local rejection before it sends the same model a static hint and only the original tool definition. The corrected call needs a fresh ID, valid arguments, verified usage and the existing exact owner approval wherever required. Both calls and every source-page continuation reserve and settle independently under the same owner, root, version, node, role, token and monetary limits.

Fresh `list_files` calls accept `.`, `./`, a leading `./` on a relative directory and one trailing slash. Absolute paths, traversal, backslashes and encoded path escapes remain denied. Replay requires the original canonical argument. Provider failures, ambiguous usage, forbidden calls, repeated mutation attempts, cancellations and errors after dispatch cannot trigger a correction. A paused execution cannot start a correction or source-page continuation. If a final check blocks dispatch, the unused reservation settles at zero and the trial call slot stays consumed. An uncertain provider failure retains the full provisional hold. Network retries remain disabled.

## Reading the execution view

Before a permit is issued, the execution can fail with `missing_history`, `input_too_large`, `model_token_budget_exhausted`, `model_token_budget_busy`, `trial_segment_exhausted`, `trial_budget_exhausted`, `execution_paused` or `execution_disabled`. The failed segment and node report the code as `error`. No round or charge is created for the refusal. A previous round keeps its own outcome, including any invalid arguments that prompted a correction.

An attempt's provider `status`, adapter decision, settlement and public `reason` are independent. A provider can complete and bill for a response that the adapter rejects before any sandbox activity. The next attempt's `continuation` distinguishes `correction` and `read_source` from ordinary calls and existing DAG result and review continuations.

| Reason | Meaning |
| --- | --- |
| `invalid_tool_arguments` | A fresh tool request failed argument parsing or validation |
| `tool_not_allowed` | The tool, scope, path, or call identity failed authorization |
| `invalid_model_response` | The provider envelope or response shape was invalid |
| `provider_failed`, `provider_incomplete` | The request failed or the response was incomplete |
| `unverified_usage` | A correction lacked a verifiable usage receipt |
| `input_too_large` | Required continuation context exceeded a bound |
| `execution_cancelled`, `execution_paused`, `execution_disabled` | Cancellation, pause or operator stop prevented further work |
| `adapter_rejected` | Other adapter rejection with no more specific public reason |

A null or absent reason means no specific reason was recorded. Older rejected calls remain unknown. The tool name alone cannot establish which argument failed. Node errors include existing runtime codes, `trial_budget_exhausted`, `execution_disabled` and the fallback `execution_failed`. A corrected rejection alone does not mean the node failed. Use the final node state and associated rounds together.

### Proposal diagnostics

The planning tool is selected from the server role and dispatch count. A normal live user append anchors history without becoming a summary. After validation of the complete native history, the adapter can shorten optional descriptions and remove optional tools to retain the authorized planning schema. It preserves required text, canonical calls and human decisions. Requests that cannot safely fit the protected history still fail before provider access.

| Public reason | Local decision |
| --- | --- |
| `plan_wrong_phase`, `plan_tool_unavailable` | Role, dispatch cap, live summary or current tool offer forbids this proposal |
| `plan_call_replayed`, `plan_multiple_calls` | Correlation ID reused or more than one action returned |
| `plan_invalid_role`, `plan_invalid_tools`, `plan_invalid_budget` | Role, tool list, model or token policy rejected |
| `plan_invalid_inputs`, `plan_invalid_outputs`, `plan_invalid_dependency` | Material, file or dependency scope rejected |
| `plan_invalid_arguments` | Malformed proposal eligible for the existing single argument correction only |

A parseable line range is checked against the original logical root inside ThreadDO before correction. A malformed title cannot turn an out-of-range material request into a correction opportunity. A corrected plan is checked against the same grant and dependency rules and staged under the original primary. It still needs the normal confirmation of its exact version and digest. No rejected parameters are stored or sent back. A failed correction ends the attempt with its own code, leaves the chat usable and grants no execution. See [failure projection and recovery](execution-api.md#public-failures-and-recovery).

Regression checks use synthetic native history and a simulated provider in `tests/gateway/outbound-ai.test.ts`. The four [regular-chat examples](agent-dag-api.md#built-in-examples) use versioned templates. The browser tests submit the exact previewed files and confirm each real plan, then pass both workers, their dependent and a fresh summary through the production adapter with a controlled local provider. It cannot establish the arguments or precise denial reason of an older hosted request.
