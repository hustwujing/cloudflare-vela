import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { Miniflare } from "miniflare";
const root = resolve(".cloudflare/output/v1/workers/default");
const config = JSON.parse(readFileSync(root + "/worker.config.json", "utf8"));
// Run the receipt test on its own ephemeral origin, storage and rate limits.
export async function startServer(accessCode = "", isolated = false) {
  const driver = accessCode ? await buildDriver() : null;
  const mf = new Miniflare({
    host: "127.0.0.1",
    port: driver || isolated ? 0 : 8976,
    enableDevRegistry: false,
    telemetry: { enabled: false },
    // Keep synthetic usage out of the CLI's provider logs.
    handleStructuredLogs: driver
      ? ({ message }) => {
          if (!message.startsWith("model_usage ")) console.warn(message);
        }
      : undefined,
    workers: [
      {
        config: {
          name: "vela",
          compatibilityDate: config.compatibilityDate,
          manifest: {
            modulesRoot: root + "/bundle",
            mainModule: driver ? "driver.mjs" : "runtime.mjs",
            modules: {
              ...(driver && { "driver.mjs": { type: "esm", contents: driver } }),
              "runtime.mjs": { type: "esm", contents: readFileSync("tests/browser/runtime.mjs", "utf8") },
              "index.js": { type: "esm", contents: readFileSync(root + "/bundle/index.js", "utf8") },
            },
          },
          assets: { ...config.assets, directory: root + "/assets", hasUserWorker: true },
          exports: {
            DagDO: config.exports.DagDO,
            DagWorkflow: config.exports.DagWorkflow,
            NodeWorkflow: config.exports.NodeWorkflow,
            ThreadDO: config.exports.ThreadDO,
            CapacityDO: config.exports.CapacityDO,
            SandboxDO: { type: "durable-object", storage: "sqlite" },
            TurnWorkflow: config.exports.TurnWorkflow,
          },
          env: {
            ASSETS: config.env.ASSETS,
            DB: { type: "d1", id: "DB" },
            FILES: { type: "r2", name: "FILES" },
            // Both viewports share the same loopback IP and create six accounts each.
            REGISTER_LIMIT: config.env.VELA_ENV?.value === "staging" ? config.env.REGISTER_LIMIT
              : { ...config.env.REGISTER_LIMIT, simple: { limit: 12, period: 60 } },
            LOGIN_LIMIT: config.env.LOGIN_LIMIT,
            VELA_MODEL_MODE: { type: "text", value: driver ? "workers-ai" : "staging-fake" },
            VELA_ENV: { type: "text", value: "staging" },
            VELA_MODEL: { type: "text", value: driver ? "gpt-oss-20b" : "gpt-6.3-astra" },
            ...(driver && {
              VELA_ACCESS_CODE: { type: "text", value: accessCode },
              VELA_CAPABILITY_KEY: { type: "text", value: crypto.randomUUID() },
            }),
          },
        },
      },
    ],
  });
  const db = await mf.getD1Database("DB");
  for (const file of readdirSync("migrations").sort()) {
    const statements = readFileSync("migrations/" + file, "utf8")
      .split(";")
      .map((sql) => sql.trim())
      .filter(Boolean);
    await db.batch(statements.map((sql) => db.prepare(sql)));
  }
  return mf;
}

// Include the production capability signer and event normalizer in the test module only.
async function buildDriver() {
  const { build } = await import("vite");
  const result = await build({
    configFile: false,
    envDir: false,
    logLevel: "error",
    build: {
      write: false,
      lib: { entry: "tests/browser/driver.mjs", formats: ["es"] },
      rolldownOptions: { external: ["./index.js", "./runtime.mjs"] },
    },
  });
  return result[0].output[0].code;
}

if (import.meta.main) {
  const mf = await startServer();
  console.log("ready", await mf.ready);
  process.on("SIGTERM", async () => {
    await mf.dispose();
    process.exit();
  });
}
