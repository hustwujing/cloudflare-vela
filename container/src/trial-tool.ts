import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const filename = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
export const writeTool = {
  type: "function", name: "write_output", description: "Write a UTF-8 text output file.", deferLoading: false,
  inputSchema: {
    type: "object", additionalProperties: false, required: ["filename","text"],
    properties: { filename: { type: "string", pattern: filename.source }, text: { type: "string", maxLength: 4096 } },
  },
};

export function writeOutput(workspace: string, value: unknown) {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 2 ||
      !("filename" in value) || typeof value.filename !== "string" || !filename.test(value.filename) ||
      !("text" in value) || typeof value.text !== "string" || !value.text.isWellFormed() ||
      value.text.length > 4096) throw Error("invalid output");
  const directory = join(workspace, "outputs");
  mkdirSync(directory, { recursive: true });
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const base = process.platform === "linux" ? "/proc/self/fd/" + fd : directory;
    const temp = join(base, "." + randomUUID());
    const content = Buffer.from(value.text);
    writeFileSync(temp, content, { flag:"wx", mode:0o600 });
    chmodSync(temp, 0o660);
    if (!readFileSync(temp).equals(content)) throw Error("write failed");
    renameSync(temp, join(base, value.filename));
    return { success:true, contentItems:[{ type:"inputText", text:"vela:write_verified" }] };
  } finally { closeSync(fd); }
}
