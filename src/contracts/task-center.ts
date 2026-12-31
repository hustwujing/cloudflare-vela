import { z } from "zod";
import { priority } from "./admission";
import { attachmentIds } from "./files";
import { projectPath } from "./project";

export const commandKey = z.string().regex(/^[!-~]{1,128}$/);
export const taskDraft = z.strictObject({
  title: z.string().trim().refine(t => t.isWellFormed() && !/[\p{Cc}]/u.test(t) && [...t].length <= 80).optional(),
});
export const taskInput = taskDraft.extend({
  text: z.string(), priority: priority.optional(), attachmentIds: attachmentIds.optional(),
});
export const statusBatch = z.strictObject({
  threadIds: z.array(z.uuid()).min(1).max(20).refine(ids => new Set(ids).size === ids.length),
});
const version = z.int().positive();
export const lifecycleAction = z.union([
  z.strictObject({ action: z.enum(["archive", "restore", "read"]), version }),
  z.strictObject({ action: z.literal("delete"), version, confirm: z.literal(true) }),
]);
export type LifecycleAction = z.infer<typeof lifecycleAction>;
export const projectReference = z.strictObject({ version, path: projectPath });
export type ProjectReference = z.infer<typeof projectReference>;

// Chats are random v4. A private v8 namespace lets D1 page the two kinds
// separately, preserving UUID validation throughout the model and DAG path.
export const isTask = (id: string) => id.length === 36 && id[14] === "8";
export async function taskId(ownerId: string, key: string) {
  const data = new TextEncoder().encode(JSON.stringify(["task", ownerId, key]));
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", data)).slice(0, 16);
  bytes[6] = 0x80 | (bytes[6] & 15);
  bytes[8] = 0x80 | (bytes[8] & 63);
  return Array.from(bytes, (n, i) =>
    ([4, 6, 8, 10].includes(i) ? "-" : "") + n.toString(16).padStart(2, "0")).join("");
}
