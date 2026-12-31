# Deployment

This public checkout has no live target. The canary and operator examples use `vela-worker.example.invalid`. Set the exact hostname of your own verified staging Worker in `scripts/canary-flow.mjs` and the operator example before using them. Browser tests against a hosted instance have a separate [staging origin](../tests/live/README.md). A Pages proxy is optional and is not provisioned by this repository.

Use the pinned cf CLI from node_modules/.bin and the Node and Docker prerequisites in the README. Production requires funded Unified Billing, a reviewed live model configuration and a successful separate real release canary. The checked-in default keeps GLOBAL_STOP=true, no public route and no active model. Do not publish that target during staging validation.

| Resource | Trial | Production reservation |
| --- | --- | --- |
| Worker, D1 | vela-staging | vela |
| Private R2 | vela-staging-files | vela-files |
| Container application | vela-staging-codex | vela-codex |
| TurnWorkflow | vela-staging-turn | vela-turn |
| DagWorkflow | vela-staging-dag | vela-dag |
| NodeWorkflow | vela-staging-node | vela-node |
| Worker-local SQLite objects | ThreadDO, CapacityDO, SandboxDO, DagDO | Same classes on separate Worker |
| AI Gateway | vela-staging | Unconfigured |

Run `cf auth login` if required and verify the intended account privately with `cf auth whoami`. Inspect existing Worker, Container, Workflow, Gateway, D1 and R2 inventories before first use. Create the named database and private bucket in the dashboard only if absent. Disable managed and custom R2 domains, previews, Gateway logging and caching. Enable authenticated Gateway requests with one attempt. The staging AI binding uses @cf/openai/gpt-oss-20b. Check account usage and remaining allocation before testing. Paid overage is possible. No provider or Cloudflare token belongs in this app.

Generate secrets once per environment in a private, ignored directory. Never regenerate during ordinary redeploys. The separate access.txt is the only file to share privately with testers.

```sh
umask 077
mkdir -p .data/release
node --input-type=module <<'JS'
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
const key = n => randomBytes(n).toString("hex");
const s = {VELA_OPERATOR_TOKEN:key(32),VELA_CAPABILITY_KEY:key(32),VELA_ACCESS_CODE:key(24)};
writeFileSync(".data/release/secrets.json",JSON.stringify(s),{flag:"wx", mode:0o600});
writeFileSync(".data/release/access.txt",s.VELA_ACCESS_CODE,{flag:"wx", mode:0o600});
JS
```

Apply migrations by verified D1 UUID before upload. Back up existing data and record the previous Worker version and image digest first. A nonempty final migration list blocks deployment. The local check only validates an in-memory schema.

```sh
export PATH="$PWD/node_modules/.bin:$PATH"
export VELA_TARGET=staging
npm run check
npm run deploy:dry
cf d1 time-travel get-bookmark "${DB_UUID:?set the verified staging UUID}" >.data/release/bookmark-$(date +%s)
cf d1 migrations list "$DB_UUID"
cf d1 migrations apply "$DB_UUID"
cf d1 migrations list "$DB_UUID"
node scripts/check-release.mjs
cf deploy --prebuilt --secrets-file .data/release/secrets.json
npm run canary
```

Inspect the staging names in the dry run. Avoid any intervening build between validation and deploy. The Vite build writes .cloudflare/output/v1, including worker.config.json, the bundle, assets and Container reference. The CLI resolves named bindings at deployment. Verify the actual bindings, Worker version, public /health, disabled previews, private R2 and application digest after deploy.

The canary is fixed to staging and spends real trial quota. It uses two random test accounts, validates login, WebSocket events against replay, exact bytes from the original download before and after a no-write restore, an empty output list for the restored turn, cancellation and cross-owner denial. Run only with capacity and a fresh trial allowance. It stops on failure without automatic retries. Check the operator and egress controls separately. Test users and turn history persist. Delete data only through an approved coordinated cleanup, since D1 is an index and deleting rows alone can orphan objects.

Access starts at / or /threads/<id>. The staging gate accepts a private 48-character hexadecimal test code. It sets a Secure, HttpOnly, SameSite=Strict cookie for 24 hours and returns to the requested thread when applicable. Users must then register and log in normally. Static JS and CSS are public. A valid test cookie alone cannot authorize an artifact download.

The OSS trial supports [workbench tools](workbench-tools.md) and [delegation](workbench-agents.md). Only `write_output` is limited to one small text file per execution segment. It takes a bare ASCII file name such as `proof.txt`. Other file tools and approved commands can write multiple files or archives under `outputs/`. Vela publishes downloads only after successful completion. The workspace persists across turns. Only new or rewritten files count toward each execution’s 20 published files and 500,000,000-byte output limit. A change to the pinned image requires a fresh thread. A failed local workers.dev TLS connection can prevent running the direct canary from that network. The same scripts/canary-flow.mjs can be driven from a temporary private Cloudflare Workflow with a Service Binding and one-shot guard. Remove temporary resources and secrets after verification.

## Staging DAG canary

Check the remaining daily count, holds and concurrent usage before starting either canary. Run each separately. The DAG check creates two random accounts. It submits one synthetic turn, requests one revision and approves only a three-node fork and join on version two. A typical run uses six model calls, plus a possible summary lookup. Failed attempts can retain their holds. No automatic rerun is safe on a shared trial allowance.

```sh
node --input-type=module <<'JS'
import { readFileSync } from "node:fs";
import { runDagCanary } from "./scripts/dag-canary.mjs";
await runDagCanary(readFileSync(".data/release/access.txt","utf8").trim());
JS
```

When public TLS is unavailable locally, use the same exported function with a private Worker bound only to the staging Worker and access secret. Supply a fetch function forwarding the URL and options to the Service Binding. Supply a callback that records only the synthetic identifiers, progress, timings and check results. Disable routes and preview URLs. Use a unique temporary Workflow, a persistent one-shot claim, a fixed instance ID, no step retries and an eight-minute step timeout. Probe the public health URL separately. Verify the actual Workflows and reservation ledger after completion, then remove that temporary Workflow and Worker and check that its namespace is gone. Keep all staging application resources.
