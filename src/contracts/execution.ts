import type { PublicFailure } from "./failures.ts";
import type { Card, CardRequest, InboxStatus, Phase } from "./control.ts";
import type { DagMode, DagStatus, DeliveryState, NodeView } from "./dag.ts";
import type { TaskUsage } from "./usage.ts";

export const actions = [
  "message", "ask_user", "write_output", "read_file", "list_files", "write_file", "edit_file",
  "run_shell", "https_get", "npm_ci", "npm_install", "prepare_dag", "revise_dag", "get_dag_results",
  "inspect_candidates", "submit_review", "read_source", "exec",
] as const;
// Local refusals without a provider permit belong to the physical execution.
export const preflightErrors = [
  "missing_history", "input_too_large", "model_token_budget_busy", "model_token_budget_exhausted",
  "trial_budget_exhausted", "trial_segment_exhausted", "execution_disabled", "execution_paused",
] as const;
export const planReasons = [
  "plan_wrong_phase", "plan_tool_unavailable", "plan_invalid_tools", "plan_invalid_role", "plan_invalid_inputs",
  "plan_invalid_outputs", "plan_invalid_budget", "plan_invalid_dependency", "plan_call_replayed",
  "plan_multiple_calls", "plan_invalid_arguments",
] as const;
export const attemptReasons = [
  ...planReasons, "invalid_revision", "invalid_review",
  "invalid_tool_arguments", "tool_not_allowed", "invalid_model_response", "input_too_large",
  "provider_failed", "provider_incomplete", "unverified_usage", "adapter_rejected",
  "execution_cancelled", "execution_paused", "execution_disabled",
] as const;
export type AttemptReason = typeof attemptReasons[number];
export type Action = typeof actions[number];
export type AgentRole = "primary" | "worker" | "reviewer";
export type Round = {
  id: string;
  index: number;
  segmentId: string | null;
  role: AgentRole | null;
  version: number | null;
  nodeId: string | null;
  model: string;
  simulated: boolean | null;
  transport: "stream" | "native" | null;
  continuation: "inspect_candidates" | "get_dag_results" | "read_source" | "correction" | null;
  startedAt: number;
  responseAt: number | null;
  endedAt: number | null;
  elapsedMs: number | null;
  status: "running" | "completed" | "incomplete" | "failed" | "interrupted" | "malformed" | "unknown";
  action: Action | null;
  adapter: "accepted" | "rejected" | null;
  reason?: AttemptReason | null;
  failure?: PublicFailure;
  settlement: "pending" | "provisional" | "verified";
  ordinary: number | null;
  cached: number | null;
  cacheWrite: number | null;
  output: number | null;
  weighted: number | null;
  microUsd: number | null;
  heldTokens: number;
  heldMicroUsd: number;
};
export type Activity = {
  label: string;
  startedAt: number | null;
  endedAt: number | null;
  status: "running" | "completed" | "interrupted";
};
export type Wait = {
  action: CardRequest["name"];
  status: Card["status"];
  parked: boolean;
  startedAt: number | null;
  endedAt: number | null;
  expiresAt: number | null;
};
export type ExecutionNode = DeliveryState & {
  id: string;
  role: AgentRole | "decision" | "join";
  version: number | null;
  nodeId?: string;
  attempt?: number;
  source?: NodeView["source"];
  mode?: DagMode["mode"];
  continuation?: boolean;
  state: NodeView["status"] | "queued" | "active" | "cancelling" | "checkpoint" | "confirmed"
    | "rejected" | "direct" | "replan" | "revising" | "expired" | "unknown";
  physicalState?: "queued" | "active" | "running" | "cancelling" | "cancelled" | "failed" | "succeeded" | "checkpoint";
  delivery?: InboxStatus;
  live?: boolean;
  liveTargetId?: string;
  error?: string;
  failure?: PublicFailure;
  publication?: NodeView["publication"];
  verdict?: "approve" | "reject";
  resultUrl?: string;
  createdAt: number | null;
  startedAt: number | null;
  endedAt: number | null;
  activities: Activity[];
  waits: Wait[];
};
export type ExecutionEdge = {
  from: string;
  to: string;
  kind: "proposal" | "dispatch" | "dependency" | "review" | "join" | "resume" | "checkpoint";
};
export type ExecutionVersion = {
  version: number;
  status: DagStatus;
  createdAt: number;
  expiresAt: number;
};
export type ExecutionView = {
  threadId: string;
  turnId: string;
  asOf: number;
  phase: Phase;
  usage: TaskUsage;
  versions: ExecutionVersion[];
  nodes: ExecutionNode[];
  edges: ExecutionEdge[];
  rounds: Round[];
  nextCursor: string | null;
  truncated: boolean;
};
