import { publicFailure } from "../contracts/failures";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { Delivery } from "../contracts/agent-grants";
import { ObjectStore } from "./objects";

type Receipt = {
  name: string; size: number; artifactId: string; objectVersion: string | null;
  sha256: string; expiresAt: number;
};
const maxParsedBytes = 256 * 1024;

// A single pass over complete, strictly decoded data. Keep only the header
// and the current record. A newline inside a quoted cell isn't a record.
function csv(text: string, spec: Delivery) {
  let i = 0, rows = 0, width = 0;
  while (i < text.length) {
    const fields: string[] = [];
    for (;;) {
      let value = "";
      if (text[i] === '"') {
        i++;
        for (;;) {
          const end = text.indexOf('"', i);
          if (end < 0) return "delivery_csv";
          value += text.slice(i, end);
          i = end + 1;
          if (text[i] !== '"') break;
          value += '"';
          i++;
        }
      } else {
        const start = i;
        while (i < text.length && !",\r\n".includes(text[i])) {
          if (text[i++] === '"') return "delivery_csv";
        }
        value = text.slice(start, i);
      }
      fields.push(value);
      if (fields.length > 256) return "delivery_csv";
      if (text[i] !== ",") break;
      i++;
    }
    if (i < text.length) {
      if (text[i] === "\r") i++;
      if (text[i++] !== "\n") return "delivery_csv";
    }
    if (!width) {
      width = fields.length;
      if (fields.some(f => !f.trim()) || new Set(fields).size !== width) return "delivery_csv";
      if (spec.columns?.some(name => !fields.includes(name))) return "delivery_columns";
    } else {
      if (fields.length !== width || fields.every(f => !f.trim())) return "delivery_csv";
      rows++;
    }
  }
  if (!width) return "delivery_csv";
  if (rows < (spec.minRows ?? 1)) return "delivery_rows";
}

function content(bytes: Uint8Array, spec: Delivery) {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return "delivery_utf8";
  }
  if (text.includes("\0")) return "delivery_utf8";
  if (!text.trim()) return "delivery_empty";
  if (spec.type === "csv") return csv(text, spec);
  if (spec.type === "json") {
    try { JSON.parse(text); } catch { return "delivery_json"; }
  }
}

// A terminal receipt is not proof of a delivery. Stream the exact immutable
// object through SHA-256, buffering only bounded structured files. Never put
// bodies or parser diagnostics in coordinator state or Workflow parameters.
export async function validateDelivery(
  bucket: R2Bucket, child: string, files: Receipt[], outputs?: Delivery[],
) {
  const store = new ObjectStore(bucket);
  let remaining = maxParsedBytes;
  let invalid: string | undefined;
  const names = new Set<string>();
  for (const f of files) {
    if (!f.artifactId.startsWith(child + ".") || !f.objectVersion || f.expiresAt <= Date.now() ||
        !Number.isSafeInteger(f.size) || f.size < 0 || f.size > 100_000_000 || names.has(f.name))
      return "delivery_unavailable";
    names.add(f.name);
    const spec = outputs?.find(o => o.name === f.name);
    if (outputs && !spec) return "delivery_unexpected";
    const parse = spec && spec.type !== "file";
    if (parse && (remaining -= f.size) < 0) return "delivery_too_large";
    const objectKey = "files/" + f.artifactId;
    const object = await store.openAuthorizedArtifact({ ...f, objectKey, objectVersion: f.objectVersion });
    if (!object) return "delivery_unavailable";
    const data = parse ? new Uint8Array(f.size) : undefined;
    const digest = new crypto.DigestStream("SHA-256");
    const writer = digest.getWriter();
    let length = 0;
    for await (const chunk of object.body) {
      if (length + chunk.byteLength > f.size) return "delivery_unavailable";
      data?.set(chunk, length);
      await writer.write(chunk);
      length += chunk.byteLength;
    }
    await writer.close();
    if (object.key !== objectKey || length !== f.size || bytesToHex(new Uint8Array(await digest.digest)) !== f.sha256)
      return "delivery_unavailable";
    if (spec && !length) invalid ??= "delivery_empty";
    else if (data && spec) invalid ??= content(data, spec);
  }
  if (outputs?.some(o => o.required && !names.has(o.name))) return "delivery_missing";
  return invalid;
}

export function correctable(error?: string) {
  return publicFailure(error).retryClass === "repair";
}
