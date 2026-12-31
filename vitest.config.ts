import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";
import { authLimits, compatibilityDate } from "./src/config.ts";

const limits = authLimits(true);
// The pool creates isolated Miniflare storage under the test process's temporary directory.
const stateDirectory = resolve(".data/vitest/state");
mkdirSync(stateDirectory, { recursive: true });
process.env.TMPDIR = stateDirectory;

export default defineConfig({
  cacheDir: ".data/vitest/cache",
  test: { include: ["tests/**/*.test.ts"] },
  plugins: [
    cloudflareTest({
      main: "./src/index.ts",
      miniflare: {
        compatibilityDate,
        workflows: {
          DAG_WORKFLOW: { name: "vela-dag", className: "DagWorkflow" },
          NODE_WORKFLOW: { name: "vela-node", className: "NodeWorkflow" },
          TURN_WORKFLOW: { name: "vela-turn", className: "TurnWorkflow" } },
        durableObjects: {
          CAPACITY: { className: "CapacityDO", useSQLite: true, unsafePreventEviction: false },
          SANDBOX: { className: "SandboxDO", useSQLite: true, unsafePreventEviction: false },
          DAG: { className: "DagDO", useSQLite: true, unsafePreventEviction: false },
          THREAD: { className: "ThreadDO", useSQLite: true, unsafePreventEviction: false },
        },
        r2Buckets: ["FILES"],
        d1Databases: ["DB"],
        bindings: { VELA_CAPABILITY_KEY:"test-only".repeat(5),VELA_MODEL:"gpt-6.2-sol",
          VELA_ENV:"staging",VELA_MODEL_MODE:"staging-fake",TEST_MIGRATIONS: await readD1Migrations("./migrations") },
        ratelimits: {
          REGISTER_LIMIT: { namespace_id: "1201", simple: limits.register },
          LOGIN_LIMIT: { namespace_id: "1202", simple: limits.login },
        },
      },
    }),
  ],
});
