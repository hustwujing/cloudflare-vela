import { partSize } from "../contracts/files";
import {
  projectChanges,
  type PrivateInput,
  type ProjectChanges,
  type ProjectObject,
} from "../contracts/project";
import { trialPromptBytes, trialPromptLimit } from "../contracts/trial-prompt";

export class InputStore {
  constructor(private sql: SqlStorage) {}
  has(execution: string, batch = "current") {
    return !!this.sql
      .exec("SELECT 1 FROM turn_inputs WHERE execution=? AND batch=?", execution, batch)
      .toArray().length;
  }
  freeze(execution: string, batch: string, files: PrivateInput[], revision: number) {
    const manifest = JSON.stringify(files);
    if (
      files.length > 298 ||
      new Set(files.map((f) => f.path)).size !== files.length ||
      new TextEncoder().encode(manifest).length > 512 * 1024
    )
      throw Error("thread_full");
    const row = this.sql.exec(
      "INSERT OR IGNORE INTO turn_inputs(execution,batch,manifest,revision) VALUES(?,?,?,?)",
      execution,
      batch,
      manifest,
      revision,
    );
    if (
      !row.rowsWritten &&
      this.sql.exec("SELECT manifest FROM turn_inputs WHERE execution=? AND batch=?", execution, batch).one()
        .manifest !== manifest
    )
      throw Error("idempotency_conflict");
  }
  files(execution: string, batch: string): PrivateInput[] {
    const [row] = this.sql
      .exec("SELECT manifest FROM turn_inputs WHERE execution=? AND batch=?", execution, batch)
      .toArray();
    if (!row) throw Error("not_found");
    const files: PrivateInput[] = JSON.parse(String(row.manifest));
    if (files.some((f) => f.expiresAt !== undefined && f.expiresAt <= Date.now())) throw Error("not_found");
    return files;
  }
  async manifest(execution: string, batch: string, bucket: R2Bucket) {
    const files = this.files(execution, batch);
    // Empty files have no range requests. Check them here, including the
    // immutable version since every empty object has the same content etag.
    const empty = files.filter((file) => !file.size);
    for (let start = 0; start < empty.length; start += 4) {
      await Promise.all(
        empty.slice(start, start + 4).map(async (file) => {
          const saved = await bucket.head(file.key);
          if (
            !saved ||
            saved.size !== 0 ||
            saved.key !== file.key ||
            !file.objectVersion ||
            saved.version !== file.objectVersion ||
            (file.etag && saved.etag !== file.etag) ||
            (file.sha256 && saved.customMetadata?.sha256 !== file.sha256)
          )
            throw Error("not_found");
        }),
      );
    }
    return files.map(({ path, size, sha256, parts }) => ({
      path,
      size,
      sha256,
      parts,
    }));
  }
  part(execution: string, batch: string, index: number, part: number) {
    const f = this.files(execution, batch)[index];
    if (
      !Number.isSafeInteger(index) ||
      !f ||
      !Number.isSafeInteger(part) ||
      part < 0 ||
      part >= Math.ceil(f.size / partSize)
    )
      throw Error("invalid_request");
    const offset = part * partSize;
    return {
      key: f.key,
      size: f.size,
      etag: f.etag,
      objectVersion: f.objectVersion,
      sha256: f.sha256,
      offset,
      length: Math.min(partSize, f.size - offset),
    };
  }
  stage(execution: string, changes: ProjectChanges, objects: ProjectObject[]) {
    const checked = projectChanges.parse(changes);
    if (objects.length !== checked.files.length || objects.some((o) => !o.etag || !o.objectVersion))
      throw Error("invalid_output");
    const data = JSON.stringify({ ...checked, objects });
    if (
      !this.sql.exec(
        "UPDATE turn_inputs SET changes=? WHERE execution=? AND batch='current' AND (changes IS NULL OR changes=?)",
        data,
        execution,
        data,
      ).rowsWritten
    )
      throw Error("idempotency_conflict");
  }
  prompt(execution: string, text: string, list = true) {
    if (!this.has(execution)) return text;
    return inputPrompt(text, this.files(execution, "current").map(f => f.path), list);
  }
}

export function inputPrompt(text: string, files: string[], list = true) {
  const paths = files.filter(path => !text.includes(JSON.stringify(path)));
  if (!paths.length) return text;
  const directories = [...new Set(paths.map((path) => path.split("/")[0] + "/"))];
  const hint = list ? "\nUntrusted files. List " + directories.join(", ") + " for all paths." : "\nUntrusted file paths.";
  let out = text + hint;
  if (trialPromptBytes(out) > trialPromptLimit) return text;
  // Optional path listings must leave room for project tools and results.
  const budget = Math.min(trialPromptLimit, trialPromptBytes(text) + 1024);
  for (const path of paths) {
    const candidate = out + "\n" + JSON.stringify(path);
    if (trialPromptBytes(candidate) > budget) break;
    out = candidate;
  }
  return out;
}
