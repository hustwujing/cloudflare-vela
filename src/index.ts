import { handleRequest } from "./api/router";
import type { Env } from "./auth/session";
import { AuthRepository } from "./storage/auth-repository";

export { DagDO } from "./durable-objects/dag-do";
export { DagWorkflow } from "./workflows/dag-workflow";
export { NodeWorkflow } from "./workflows/node-workflow";
export { TurnWorkflow } from "./workflows/turn-workflow";
export { CapacityDO } from "./durable-objects/capacity-do";
export { ThreadDO } from "./durable-objects/thread-do";
export { SandboxDO } from "./durable-objects/sandbox-do";
export { OutboundEvents } from "./services/outbound-events";
export { OutboundAI } from "./services/outbound-ai";

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: typeof import("./index");
      durableNamespaces: "CapacityDO" | "SandboxDO" | "ThreadDO" | "DagDO";
    }
  }
}

export default {
  fetch: handleRequest,
  async scheduled(_controller: ScheduledController, env: Env) {
    await new AuthRepository(env.DB).cleanupExpiredSessions(Date.now());
  },
} satisfies ExportedHandler<Env>;
