export function emptyUsage() {
  return {
    requests: 0,
    consumed: 0,
    pending: 0,
    estimated: 0,
    ordinary: 0,
    cached: 0,
    cacheWrite: 0,
    output: 0,
    microUsd: 0,
    heldMicroUsd: 0,
  };
}
type Counts = ReturnType<typeof emptyUsage>;
export type NodeUsage = Counts & { nodeId: string; version: number };
export type TaskUsage = Counts & { limit: number; remaining: number; turnId: string; nodes: NodeUsage[] };
