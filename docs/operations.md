# Operating Vela

## Stop and recover

Use the authenticated operator endpoint from a trusted machine. This example disables admission and further model requests. It leaves reads, cancellation and existing sessions available. It does not retract already dispatched upstream requests. Keep the token in the Worker secret and private local secret store only.

```sh
node --input-type=module <<'JS'
import { readFileSync } from "node:fs";
const { VELA_OPERATOR_TOKEN } = JSON.parse(readFileSync(".data/release/secrets.json"));
const r = await fetch("https://vela-worker.example.invalid/internal/operator/execution", {
  method:"POST", redirect:"error", body:JSON.stringify({enabled:false}),
  headers:{"content-type":"application/json", authorization:"Bearer " + VELA_OPERATOR_TOKEN}
});
if (!r.ok) throw Error("control HTTP " + r.status);
console.log("enabled", (await r.json()).enabled);
JS
```

Check an authenticated new Turn returns 403. Cancel active turns through the owner UI. Inspect Workflow states, Container instances, and the global CapacityDO reservation count until drained. Do not manually release reservations before a confirmed stop. Alarms retry failed cleanup and stale runs are fenced. For emergency redeploy set GLOBAL_STOP to true on the Worker as well. Remove the emergency setting and send enabled=true only after verifying deployment health, billing and the reason for the stop. Rotation of the trial code invalidates trial cookies. Drain before rotating signing keys to avoid interrupting active executions.

## Limits and costs

Inspect Workers Observability for model_usage records and Workflow failures, Container instance health and durations, Gateway analytics, Workers AI allocation and account billing. Distinguish measured usage from reserved micro-USD. Compare trial_calls and model_reservations on the global CapacityDO with platform totals. A failed call can keep the full hold. Do not include prompt text, credentials or output data in reports. Use sampled production logs for diagnosis only. Staging samples all application logs with invocation logging off.

- With `VELA_ENV=staging`, each owner has up to 20 primary Container slots across independent threads and 30 child slots across all plans. All owners share 50 slots globally. Other environments retain 2 primary and 3 child slots per owner and 5 globally. Each thread has one active turn and up to 20 nonterminal turns. Each physical segment has 30 minutes from activation, including capacity waiting. A proposal can wait for 24 hours without holding a Container. See [parallel dispatch](parallel-queue.md).
- Vela has no fixed account count limit. The staging Worker allows up to 50 registration attempts and 100 login attempts per IP per 60 seconds. The default build retains 5 and 10 respectively. These limits are separate from the staging access code and provider quotas.
- The Vela staging trial for gpt-oss-20b allows up to 320,000 model calls per UTC day globally and 30,000 per physical execution segment. Each revision, child and resumed summary has its own segment. Internal DAG lookups and review continuations consume permits. The application caps the shared daily model estimate at USD 219 (219,000,000 micro-USD). A single owner can consume the available balance. All other model modes retain the ordinary daily limits of USD 5 per user and USD 50 globally.
- Each trial call reserves 2,356 micro-USD for up to 10,240 input and 1,024 output tokens. Settled charges and outstanding holds count toward the daily ceiling. The application checks the balance at submission and again before granting a slot, then reserves atomically at model dispatch. A mismatched daily ledger or missing reservation rows reduces the call cap to eight and counts unverified calls at full cost. Preserve the original records and the transactionally maintained `trial_days` and `trial_segments` totals.
- Exhausted trial admission returns HTTP 429 with `trial_budget_exhausted`. A queued request can still encounter this limit before acquiring capacity. Model dispatch distinguishes that shared limit from `trial_segment_exhausted` and token contention. Inspect Workers AI account limits and charges separately. The application ceiling grants no provider quota and excludes Workers, Containers, snapshots, R2, D1 and Workflow costs.
- A Unified Billing 402 stops the production release. Record the model, provider, status, request ray and token count. Escalate credits to the account owner. Never switch to an unreviewed live model or retry billing failures automatically.

## Rollback, workspace and cleanup

Record Worker version, image digest, runtimeRelease and D1 backup before deploying. Disable execution and drain. Restore the previous compatible Worker version via Deployments, verify route and bindings, and confirm the Container digest matches its recorded image. For a pinned build replace the codex image dockerfile entry with a verified private registry reference ending in @sha256 and the full recorded digest. Keep the registry path account-specific. Bump runtimeRelease for incompatible images. A digest mismatch requires a fresh thread or restoring the original image. Preserve existing workspaces. No in-place reset command is supplied.

D1 migrations are forward-only. Prefer compatible additive fixes. Restore a D1 backup only under a coordinated outage after checking consistency with DO state and R2. Durable Object SQLite tables advance independently on construction. Downgrading code cannot reverse either schema.

Only ordinary files under /workspace/outputs are eligible, with 20 files per turn, 100 MB per file and 500 MB total. Thread alarms delete expired R2 files after 30 days and retry failed-attempt cleanup after one hour. Check expiry against the Thread metadata and inspect private bucket objects before intervening. Never delete a promoted object referenced by an unexpired artifact. Escalate orphaned platform snapshots for reviewed cleanup. Sessions expire after seven days with hourly D1 cleanup.

## Checking delegation

Match the owner-visible turn and version to `dag-<turnId>-v<version>` in the DAG Workflow. Before approval all nodes stay pending. A revision may start another primary segment. It requires a fresh decision. The old digest must receive 409 on a new confirmation request.

During execution, compare the child Workflow start and end times with the node states. Independent children may overlap. A join can start only after its dependencies succeed. A completed graph can have failed or skipped children, so inspect each node. Verify the primary summary uses the snapshot from the previous primary segment. Check this privately by comparing the capture-workspace receipt with the next resolve-sandbox input. Keep file contents and prompts out of logs.

For a failed verification, cancel only the synthetic turn through its owner session. Verify cleanup via the Workflow cleanup steps, CapacityDO reservations and Container health. Preserve other users' tasks and stored workspaces. An idle test ends with all its reservations released, including any paused primary allocation.

## Logical task model usage

Open **模型用量** beneath the task in chat. The authenticated owner can also read `GET /api/threads/{threadId}/turns/{turnId}/usage` with the public turn ID from message history. It returns totals and node groups by plan version and node ID. A node appears after its first request. Private child threads, physical segments and request IDs are never returned.

Each new logical task gets 2,000,000 weighted tokens. Planning, revisions, rejection follow-up, child nodes and summaries share that amount across UTC days. For each receipt subtract both cache counts from inclusive input. Add ordinary input, output, 10% of cache reads and 125% of cache writes. Round each cache contribution up separately per request. The UI shows raw verified counts and weighted totals.

Before each upstream attempt, CapacityDO atomically reserves encoded request bytes plus 2,048 for framing (capped at the model input limit) and up to 1,024 trial or 4,096 live output tokens. The gateway shrinks implicit output when possible. Insufficient unspent tokens return `model_token_budget_exhausted` (400). Competing reservations return `model_token_budget_busy` (429). The separate daily monetary and trial limits still apply.

`consumed` includes full provisional charges (`estimated`) for missing or invalid receipts. `remaining` subtracts both consumed and in-flight `pending` reservations. `microUsd` is the estimated model cost of verified usage. `heldMicroUsd` covers unresolved calls. Only trusted gateway receipts can replace an estimate, once, against the original UTC day. Check the append-only `token_holds`, `token_estimates` and `token_receipts` tables in CapacityDO for reconciliation. Pre-migration requests retain monetary controls but have no token history. These estimates do not change provider billing.
