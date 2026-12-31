export const compatibilityDate = "2026-08-15";

export function capacityLimits(staging: boolean) {
  return staging
    ? { primaryPerOwner: 20, childrenPerOwner: 30, global: 50 }
    : { primaryPerOwner: 2, childrenPerOwner: 3, global: 5 };
}

export function authLimits(staging: boolean) {
  return {
    register: { limit: staging ? 50 : 5, period: 60 },
    login: { limit: staging ? 100 : 10, period: 60 },
  } as const;
}

export const executionLimits = {
  queueAgeMs: 120_000,
  turnDurationMs: 30 * 60_000,
  dailyUserMicroUsd: 5_000_000,
  dailyGlobalMicroUsd: 50_000_000,
} as const;

// Application limits for Vela's staging Workers AI trial. Provider quotas
// and the per-task token budget are independently enforced.
export const trialBudget = {
  dailyCalls: 320_000,
  segmentCalls: 30_000,
  dailyMicroUsd: 219_000_000,
  unreconciledCalls: 8,
} as const;

export const runtimeRelease = "0.1.0";
export const readinessTimeoutMs = 30_000;
