import { z } from "zod";
import { projectArgs, questionArgs } from "../../container/src/workbench-contract.ts";
import { attachmentIds } from "./files.ts";
import { trialPromptBytes, trialPromptLimit } from "./trial-prompt.ts";
export type { RuntimeCommand, Reply } from "../../container/src/control.ts";

const text = z
  .string()
  .min(1)
  .max(65536)
  .refine(
    (s) => !!s.trim() && s.isWellFormed() && !s.includes("\0") && trialPromptBytes(s) <= trialPromptLimit,
  );
const id = z.uuid();
export const controlAction = z.union([
  z.strictObject({ action: z.enum(["pause", "resume", "stop"]) }),
  z.strictObject({ action: z.literal("queue"), text, attachmentIds: attachmentIds.optional() }),
  z.strictObject({ action: z.literal("steer"), targetTurnId: id, text, attachmentIds: attachmentIds.optional() }),
  z.strictObject({ action: z.enum(["approve", "deny"]), id }),
  z.strictObject({ action: z.literal("answer"), id, text: text.refine((s) => trialPromptBytes(s) <= 950) }),
]);
export type ControlAction = z.infer<typeof controlAction>;
export type Phase = "running" | "pausing" | "paused" | "resuming" | "stopping" | "stopped";
export type Transition = "pause" | "resume" | "stop";
const native = z.string().regex(/^[\w.-]{1,128}$/);
const request = z
  .strictObject({
    name: z.enum(["run_shell", "npm_install", "npm_ci", "https_get", "ask_user"]),
    arguments: z.record(z.string(), z.unknown()),
  })
  .transform(({ name, arguments: args }, ctx) => {
    try {
      if (name === "ask_user") return { name, arguments: questionArgs(args) };
      if (name === "npm_ci") {
        const { path, sha256, packageCount } = z
          .strictObject({
            path: z.string(),
            sha256: z.string().regex(/^[a-f0-9]{64}$/),
            packageCount: z.string().regex(/^(?:[0-9]|1[0-6])$/),
          })
          .parse(args);
        projectArgs(name, { path });
        return { name, arguments: { path, sha256, packageCount } };
      }
      return { name, arguments: projectArgs(name, args) };
    } catch {
      ctx.addIssue({ code: "custom", message: "invalid_request" });
      return z.NEVER;
    }
  });
export type CardRequest = z.infer<typeof request>;
export const runtimeCommand = z.union([
  z.strictObject({ op: z.enum(["boundary", "gate", "restore"]) }),
  z.strictObject({ op: z.literal("interact"), id, request }),
  z.strictObject({ op: z.literal("poll"), native }),
  z.strictObject({ op: z.literal("send"), id, native }),
  z.strictObject({
    op: z.literal("ack"),
    id,
    native,
    result: z.enum(["applied", "queued", "failed", "unknown"]),
  }),
]);
export type CheckedCommand = z.infer<typeof runtimeCommand>;
export type InboxStatus = "queued" | "pending" | "unknown" | "applied" | "delivered" | "failed";
export type Card = {
  id: string;
  request: CardRequest;
  status: "pending" | "approved" | "denied" | "answered" | "expired" | "consumed";
  expiresAt: number | null;
  text?: string;
  node?: { turnId: string; version: number; id: string };
};
