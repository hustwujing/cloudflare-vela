import { z } from "zod";
export const partSize = 8 * 1024 * 1024;
export const newFile = z.strictObject({
  name: z
    .string()
    .min(1)
    .refine(
      (n) =>
        n.trim().length > 0 &&
        n.isWellFormed() &&
        new TextEncoder().encode(n).length <= 255 &&
        !/^[.]+$|[\\/:"\p{Cc}\p{Cf}\ufffd]/u.test(n),
    ),
  size: z
    .int()
    .min(0)
    .max(512 * 1024 * 1024),
  mime: z.string().max(128).optional(),
});
export const attachmentIds = z
  .array(z.uuid())
  .max(10)
  .refine((ids) => new Set(ids).size === ids.length);
export type FileInput = z.infer<typeof newFile>;
export type ContextKind = "none" | "metadata" | "excerpt";
export type FileView = {
  id: string;
  name: string;
  size: number;
  mime: string;
  status: "pending" | "ready";
  expiresAt: number;
  partSize: number;
  parts: { number: number; sha256: string }[];
  used: boolean;
  context: ContextKind;
  project?: { version: number; path: string };
};
export type UploadAction =
  | { op: "list" }
  | { op: "start"; input: FileInput }
  | { op: "complete" | "delete" | "open"; id: string }
  | { op: "put"; id: string; number: number; sha256: string; data: Uint8Array };
