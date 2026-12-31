import { z } from "zod";

export const priority = z.int().min(1).max(3);
export const prioritySettings = z.strictObject({ defaultPriority: priority });
export type AdmissionView = {
  status: "queued" | "running" | "idle";
  priority: number;
  position: number | null;
  error?: "trial_budget_exhausted" | "execution_disabled";
};
