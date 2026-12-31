import { TurnWorkflow } from "./turn-workflow";
import type { TurnWorkflowParams } from "./turn-workflow";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { isNode } from "../contracts/dag";
import { NonRetryableError } from "cloudflare:workflows";

// Child threads have independent boots, leases, snapshots and terminal outboxes.
export class NodeWorkflow extends TurnWorkflow {
  override run(event: WorkflowEvent<TurnWorkflowParams>, step: WorkflowStep) {
    if (!isNode(event.payload.threadId)) throw new NonRetryableError("not_found");
    return super.run(event, step);
  }
}
