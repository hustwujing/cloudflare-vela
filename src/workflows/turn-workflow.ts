import { knownFailure, publicFailure, type FailureCode } from "../contracts/failures";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { primarySandboxName } from "../contracts/ids";
import type {
  SnapshotReceipt,
  ReadySandbox,
  SandboxPlan,
  SandboxStarting,
} from "../durable-objects/sandbox-do";
import type { CapacityReceipt } from "../durable-objects/capacity-do";
import type {
  TerminalState,
  TurnView,
  BeginWorkflowInput,
  WorkflowClaim,
} from "../durable-objects/thread-do";

export type TurnWorkflowParams = Omit<BeginWorkflowInput, "instanceId">;
export type TurnWorkflowResult = WorkflowClaim;

// Only known, definitive outcomes bypass Workflow's bounded retries.
// Keep contention, pause, transport loss and unconfirmed shutdown recoverable.
// An uncertain execution POST is fenced by SandboxDO. Stop that allocation
// through the terminal outbox instead of trying to submit it again.
function guarded<T>(operation: () => Promise<T>) {
  return async () => {
    try { return await operation(); }
    catch (error) {
      const code = error instanceof Error ? error.message : undefined;
      if (knownFailure(code)) {
        // Cleanup of the original allocation is itself reconciliation.
        if (!publicFailure(code).retryable && code !== "stop_unconfirmed") throw new NonRetryableError(code);
        throw Error(code);
      }
      // Transport loss: Workflow can repeat only the same fenced RPC.
      // Never persist exception details in step history.
      throw Error("rpc_unavailable");
    }
  };
}

export class TurnWorkflow extends WorkflowEntrypoint<Cloudflare.Env, TurnWorkflowParams> {
  async run(event: WorkflowEvent<TurnWorkflowParams>, step: WorkflowStep): Promise<TurnWorkflowResult> {
    let acquired: WorkflowClaim | null = null;
    for (let round = 0; !acquired; round++) {
      acquired = await step.do<WorkflowClaim | null>(round ? "admit-" + round : "claim-turn", guarded(async () => {
        const thread = this.ctx.exports.ThreadDO.getByName(event.payload.threadId);
        return await thread.admitWorkflow({ ...event.payload, instanceId: event.instanceId });
      }));
      // Contention is a successful durable step, independent of RPC retries.
      // ThreadDO and CapacityDO enforce the persisted activation deadline.
      if (!acquired) await step.sleep("wait-capacity-" + round, "5 seconds");
    }
    const claim = acquired;
    const thread = () => this.ctx.exports.ThreadDO.getByName(claim.threadId);
    const sandbox = () => this.ctx.exports.SandboxDO.getByName(primarySandboxName(claim.threadId));
    let fallback: FailureCode = "sandbox_unavailable";
    try {
      let receipt: CapacityReceipt | null = null;
      for (let round = 0; !receipt; round++) {
        receipt = await step.do<CapacityReceipt | null>(
          round ? "reserve-capacity-" + round : "reserve-capacity",
          guarded(async () => await thread().reserveWorkflow(claim)),
        );
        if (!receipt) await step.sleep("wait-reservation-" + round, "5 seconds");
      }
      const capacity = receipt;
      const plan = await step.do<SandboxPlan>(
        "resolve-sandbox",
        guarded(async () => await sandbox().ensureRunning({ ...claim, ...capacity, harness: "codex" })),
      );
      const starting = await step.do<SandboxStarting>(
        "start-sandbox",
        guarded(async () => await sandbox().startRequested(plan)),
      );
      const ready = await step.do<ReadySandbox>(
        "wait-sandbox-ready",
        guarded(async () => await sandbox().waitUntilReady(starting)),
      );
      fallback = "execution_unconfirmed";
      await step.do<{ executionId: string }>(
        "submit-execution",
        guarded(async () => await sandbox().submitExecution(ready)),
      );
      fallback = "status_unavailable";
      for (let round = 0; ; round++) {
        // Neither a timeout nor a Workflow event is evidence of completion.
        const terminal = await step.do<TerminalState>(
          "read-terminal-" + round,
          guarded(async () => await thread().readTerminal(claim)),
        );
        if (terminal.done) return claim; // alarm already owns cleanup
        if (terminal.status === "pending") {
          try {
            await step.waitForEvent("terminal-wakeup-" + round, { type: "terminal", timeout: "30 seconds" });
          } catch {
            // A lost wakeup is harmless. Always re-read the authoritative cursor.
          }
          continue;
        }
        if (terminal.status === "succeeded" || terminal.status === "checkpoint") {
          fallback = "collection_failed";
          const artifacts = await step.do(
            "collect-outputs",
            { timeout: "15 minutes" },
            guarded(async () => await sandbox().collectOutputs(ready)),
          );
          const snapshot = await step.do<SnapshotReceipt>(
            "capture-workspace",
            guarded(async () => await sandbox().createSnapshot(ready)),
          );
          await step.do<TurnView>(
            "commit-success",
            guarded(async () => await thread().commitTurnTerminal(claim, { snapshot, artifacts })),
          );
        } else {
          await step.do<TurnView>("commit-terminal", guarded(async () => await thread().commitTurnTerminal(claim)));
        }
        break;
      }
    } catch (error) {
      const failure = error instanceof Error && knownFailure(error.message) ? error.message : fallback;
      // All pre-commit failures, including exhausted Workflow retries, converge
      // on a single idempotent commit. A lost success ACK cannot undo success.
      await step.do<TurnView>("commit-failure", guarded(async () => await thread().commitTurnTerminal(claim, undefined, failure)));
    }
    await step.do("cleanup", guarded(async () => await thread().cleanupTurn(claim)));
    return claim;
  }
}
