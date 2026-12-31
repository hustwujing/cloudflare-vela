import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";

type Params = { threadId: string; turnId: string; version: number; run?: number };
export const dagWorkflowId = (turnId: string, version: number, run = 1) =>
  "dag-" + turnId + "-v" + version + (run === 1 ? "" : "-r" + run);
export class DagWorkflow extends WorkflowEntrypoint<Cloudflare.Env, Params> {
  async run(event: WorkflowEvent<Params>, step: WorkflowStep) {
    const { threadId, turnId, version, run = 1 } = event.payload;
    if (event.instanceId !== dagWorkflowId(turnId, version, run)) return;
    // Workflow history contains identifiers and a completion bit only.
    for (let i = 0; i < 400; i++) {
      if (
        await step.do(
          "advance-" + i,
          async () => await this.ctx.exports.DagDO.getByName(threadId).tick(turnId, version, run),
        )
      )
        return;
      await step.sleep("poll-" + i, "5 seconds");
    }
    // The durable alarm remains armed beyond the step limit.
  }
}
