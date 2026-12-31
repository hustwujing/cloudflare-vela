import { bindings, defineConfig, defineContainer, exports, triggers } from "cf/config";
import { authLimits, compatibilityDate } from "./src/config.ts";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const staging = process.env.VELA_TARGET === "staging";
const limits = authLimits(staging);
const name = staging ? "vela-staging" : "vela";
const sandbox = defineContainer({
  name: name + "-codex",
  schedulingPolicy: "durable-object",
  images: { codex: { dockerfile: "./container/Dockerfile" } },
});

export default defineConfig({
  containers: [sandbox],
  worker: {
    name,
    workersDev: staging,
    previewUrls: false,
    observability: { enabled: true, headSamplingRate: staging ? 1 : 0.1, logs: { enabled: true, invocationLogs: false } },
    entrypoint,
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: [...(staging ? ["/", "/threads/*", "/tasks", "/tasks/*"] : []), "/api/*", "/internal/*", "/health"],
    },
    compatibilityDate,
    triggers: [triggers.scheduled({ schedule: "0 * * * *" })],
    env: {
      ASSETS: bindings.assets(),
      AI: bindings.ai(),
      VELA_OPERATOR_TOKEN: bindings.secret(),
      VELA_CAPABILITY_KEY: bindings.secret(),
      ...(staging ? {
        VELA_ACCESS_CODE: bindings.secret(),
        VELA_ENV: bindings.text("staging"),
        VELA_MODEL_MODE: bindings.text("workers-ai"),
        VELA_MODEL: bindings.text("gpt-oss-20b"),
        AI_GATEWAY_ID: bindings.text(name),
      } : { GLOBAL_STOP: bindings.text("true") }),
      FILES: bindings.r2({ name: name + "-files" }),
      DB: bindings.d1({ name }),
      REGISTER_LIMIT: bindings.rateLimit({ namespace: staging ? "1201" : "1001", simple: limits.register }),
      LOGIN_LIMIT: bindings.rateLimit({ namespace: staging ? "1202" : "1002", simple: limits.login }),
    },
    exports: {
      DagDO: exports.durableObject({ storage: "sqlite" }),
      DagWorkflow: exports.workflow({ name: name + "-dag" }),
      NodeWorkflow: exports.workflow({ name: name + "-node" }),
      TurnWorkflow: exports.workflow({ name: name + "-turn" }),
      CapacityDO: exports.durableObject({ storage: "sqlite" }),
      ThreadDO: exports.durableObject({ storage: "sqlite" }),
      SandboxDO: exports.durableObject({ storage: "sqlite", container: sandbox }),
      OutboundEvents: exports.worker(),
      OutboundAI: exports.worker(),
    },
  },
});
