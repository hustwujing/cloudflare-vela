import { z } from "zod";
import type { DagMode } from "./dag.ts";

export const outputFilename = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
export const workerTools = [
  "list_files", "read_file", "write_output", "write_file", "edit_file",
  "ask_user", "run_shell", "https_get", "npm_install", "npm_ci",
] as const;

const lines = /^lines:([1-9]\d{0,3})-([1-9]\d{0,3})$/;
const material = z.union([
  z.enum(["root_user", "attachments", "project"]),
  z.string().regex(/^upstream:[A-Za-z0-9_-]{1,32}$/),
  z.string().regex(lines).refine(value => {
    const match = lines.exec(value);
    return !!match && Number(match[1]) <= Number(match[2]);
  }),
]);
function unique(values: string[]) {
  return new Set(values).size === values.length;
}
function isText(input: string) {
  return input === "root_user" || input.startsWith("lines:");
}
export const outputTypes = ["text", "json", "csv", "file"] as const;
const column = z.string().min(1).max(80).refine(s => s === s.trim() && s.isWellFormed() && !/[\x00-\x1f\x7f]/.test(s));
const delivery = z.strictObject({
  name: z.string().max(240).refine(s => s.split("/").every(part => outputFilename.test(part)) && s.split("/").length <= 16),
  type: z.enum(outputTypes),
  required: z.boolean(),
  minRows: z.int().min(0).max(100000).optional(),
  columns: z.array(column).max(64).refine(unique).optional(),
}).refine(o => o.type === "csv" || (!o.minRows && !o.columns?.length));
export type Delivery = z.infer<typeof delivery>;

export const grantFields = {
  outputs: z.array(delivery).max(20).refine(files => unique(files.map(f => f.name)) &&
    !files.some(f => files.some(other => other.name.startsWith(f.name + "/")))).optional(),
  inputs: z.array(material).max(10).refine(unique).refine(xs => xs.filter(isText).length <= 1).optional(),
  tools: z.array(z.enum(workerTools)).max(workerTools.length).refine(unique).optional(),
};
export type Grant = z.infer<z.ZodObject<typeof grantFields>>;
export function validOutputs(node: Grant & { role?: string }) {
  if (!node.outputs?.length) return true;
  if (node.role === "reviewer") return false;
  if (node.tools?.includes("run_shell") || node.tools?.includes("write_file")) return true;
  // The supervisor accepts a single bare write_output per session.
  return !!node.tools?.includes("write_output") && node.outputs.every(o => outputFilename.test(o.name)) &&
    node.outputs.filter(o => o.required).length <= 1;
}
export function validGrant(node: Grant & { role?: string; dependsOn?: unknown }) {
  if (!validOutputs(node)) return false;
  if (node.role === "reviewer") return !node.inputs?.length && !node.tools?.length;
  return !node.inputs?.some(input => input.startsWith("upstream:") &&
    (!Array.isArray(node.dependsOn) || !node.dependsOn.includes(input.slice(9))));
}

// Only pre-upgrade persisted nodes lack both arrays. New drafts always
// materialize the empty lists before publication, digest and child binding.
export function materials(node: Grant & { role?: string; dependsOn?: string[] }) {
  if (node.role === "reviewer") return [];
  if (node.inputs || node.tools) return node.inputs ?? [];
  return ["root_user", "project", "attachments", ...(node.dependsOn ?? []).map(id => "upstream:" + id)];
}

export function includesFile(inputs: string[], path: string) {
  return path.startsWith("project/") ? inputs.includes("project")
    : path.startsWith("inbox/current/") && inputs.includes("attachments");
}

export function selectedText(inputs: string[], original: string) {
  const range = inputs.find(isText);
  if (!range) return;
  if (range === "root_user") return original;
  const match = lines.exec(range);
  if (!match) throw Error("invalid_request");
  const start = Number(match[1]), end = Number(match[2]);
  const rows = original.split("\n");
  if (end > rows.length) throw Error("invalid_request");
  // Preserve every internal LF/CRLF and whitespace, excluding the final separator.
  const text = rows.slice(start - 1, end).join("\n");
  const value = end < rows.length && text.endsWith("\r") ? text.slice(0, -1) : text;
  if (!value) throw Error("invalid_request");
  return value;
}

// Omitted outputs are legacy/open-ended. Only an explicit empty list on
// every child promises that the primary will have no files to inspect.
export function textOnlySummary(plan: { summaryFile?: string; nodes: Grant[] }) {
  return !plan.summaryFile && plan.nodes.every(node => node.outputs?.length === 0);
}
export function summaryMode(role?: DagMode) {
  return role?.mode === "summary" || !!role?.liveSummary;
}
export function permits(role: DagMode | undefined, name: string) {
  const read = name === "list_files" || name === "read_file";
  if (role?.mode === "reviewer") return read;
  if (role?.mode === "node") return (!role.liveSummary || read) && !!role.tools?.some(t => t === name) &&
    (name !== "write_output" || !role.outputs || role.outputs.some(o => outputFilename.test(o.name)));
  if (summaryMode(role))
    return !role?.textOnly && (read || (name === "write_output" && !!role?.summaryFile && !role.liveSummary));
  if (role && role.mode !== "primary" && role.mode !== "direct") return false;
  return workerTools.some(t => t === name);
}
// Apply after canonicalizing fresh directory aliases. Runtime approvals
// carry the same relative lock path plus supervisor-generated metadata.
export function permitsCall(role: DagMode | undefined, name: string, value: unknown) {
  if (!permits(role, name)) return false;
  if (!value || typeof value !== "object") return true;
  const path = "path" in value ? value.path : "filename" in value ? value.filename : undefined;
  if (typeof path === "string" && /^(?:\/|[a-z]:)|\\|[\x00-\x1f\x7f]|%[0-9a-f]{2}|(?:^|\/)\.\.(?:\/|$)/i.test(path)) return false;
  if (role?.mode === "node" && role.outputs) {
    if (name === "write_output") return role.outputs.some(o => o.name === path);
    if ((name === "write_file" || name === "edit_file") && typeof path === "string" &&
        (path === "outputs" || path.startsWith("outputs/")))
      return role.outputs.some(o => "outputs/" + o.name === path);
  }
  if (summaryMode(role) && name === "write_output" && "filename" in value)
    return value.filename === role?.summaryFile;
  if (role?.mode !== "node" || !("path" in value) || typeof value.path !== "string") return true;
  const [dir, target] = value.path.split("/");
  const inputs = role.inputs ?? [];
  if (dir === "project") return inputs.includes("project");
  if (dir === "inbox") return inputs.includes("attachments") && (!target || target === "current");
  if (dir === "upstream") return inputs.some(i => target ? i === "upstream:" + target : i.startsWith("upstream:"));
  return true;
}
export function hasSource(role: DagMode) {
  return role.mode === "node" && !role.liveSummary && !!role.inputs?.some(isText);
}
