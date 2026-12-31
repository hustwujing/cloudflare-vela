import { z } from "zod";
import { partSize } from "./files.ts";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const projectPath = z.string().refine((path) => {
  const parts = path.split("/");
  return (
    path.isWellFormed() &&
    new TextEncoder().encode(path).length <= 480 &&
    !/[\\:"\p{Cc}\p{Cf}\ufffd]/u.test(path) &&
    parts.length <= 30 &&
    parts.every(
      (p) =>
        p.trim() &&
        p !== "." &&
        p !== ".." &&
        p !== "node_modules" &&
        new TextEncoder().encode(p).length <= 255,
    )
  );
});
const version = z.int().positive(),
  base = z.int().nonnegative();
export const projectCommand = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("put"), base, path: projectPath, fileId: z.uuid() }),
  z.strictObject({ op: z.literal("rename"), base, version, path: projectPath }),
  z.strictObject({ op: z.literal("delete"), base, version }),
  z.strictObject({ op: z.literal("restore"), base, version }),
]);
export type ProjectCommand = z.infer<typeof projectCommand>;
export const projectChanges = z
  .strictObject({
    files: z
      .array(
        z.strictObject({
          name: projectPath,
          size: z
            .int()
            .min(0)
            .max(64 * partSize),
          sha256: hash,
          mime: z.string().max(128),
        }),
      )
      .max(128),
    deleted: z.array(projectPath).max(128),
  })
  .refine(
    ({ files, deleted }) =>
      new Set([...files.map((f) => f.name), ...deleted]).size === files.length + deleted.length &&
      files.reduce((n, f) => n + f.size, 0) <= 2 * 1024 ** 3,
  );
export type ProjectChanges = z.infer<typeof projectChanges>;
export type ProjectObject = { etag: string; objectVersion: string };
export type PrivateFile = {
  key: string;
  size: number;
  mime: string;
  etag?: string;
  objectVersion?: string;
  sha256?: string;
  parts?: string[];
  expiresAt?: number;
};
export type PrivateInput = PrivateFile & { path: string };
export const inboxPath = (group: string, i: number, name: string) =>
  "inbox/" + group + "/" + String(i + 1).padStart(2, "0") + "/" + name;
