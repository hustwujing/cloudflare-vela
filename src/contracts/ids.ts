export function turnWorkflowId(turnId: string, generation: number): string {
  return `turn-${turnId}-g${generation}`;
}

export function runtimeExecutionId(turnId: string, generation: number): string {
  return turnWorkflowId(turnId, generation);
}

export function primarySandboxName(threadId: string): string {
  return `primary:${threadId}`;
}
