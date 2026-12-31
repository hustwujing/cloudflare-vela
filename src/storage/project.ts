import { isNode } from "../contracts/dag";
import { projectCommand, type PrivateFile, type ProjectChanges, type ProjectObject } from "../contracts/project";
import { retention } from "./objects";
import type { UploadStore } from "./uploads";

type Row = {
  version: number;
  path: string;
  source: string | null;
  upload_id: string | null;
  created: number;
  expires: number | null;
  author: string;
};
type ChangeSet = ProjectChanges & { objects: ProjectObject[] };
const decode = (row: Row): PrivateFile => JSON.parse(row.source!);
const current = "SELECT * FROM project_versions WHERE expires IS NULL";
function view(row: Row) {
  const file = row.source ? decode(row) : null;
  return {
    version: row.version,
    path: row.path,
    size: file?.size ?? 0,
    mime: file?.mime,
    deleted: !file,
    createdAt: row.created,
    expiresAt: row.expires,
    author: row.author,
  };
}
export const projectKey = (thread: string, turn: string, i: number) =>
  "projects/" + thread + "." + turn + "." + i;

export class ProjectStore {
  constructor(
    private sql: SqlStorage,
    private uploads: UploadStore,
  ) {}
  revision() {
    return Number(
      this.sql
        .exec("SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name='project_versions'),0) rev")
        .one().rev,
    );
  }
  private current() {
    return this.sql.exec<Row>(current + " ORDER BY path").toArray();
  }
  list() {
    return { revision: this.revision(), files: this.current().map(view) };
  }
  history() {
    return {
      revision: this.revision(),
      versions: this.sql
        .exec<Row>(
          "SELECT * FROM project_versions WHERE expires IS NULL OR expires>? ORDER BY version DESC",
          Date.now(),
        )
        .toArray()
        .map(view),
    };
  }
  private get(version: number) {
    const [row] = this.sql
      .exec<Row>(
        "SELECT * FROM project_versions WHERE version=? AND source IS NOT NULL AND (expires IS NULL OR expires>?)",
        version,
        Date.now(),
      )
      .toArray();
    if (!row) throw Error("not_found");
    return row;
  }
  open(version: number) {
    const row = this.get(version),
      { key, etag, size, mime, parts, sha256, objectVersion } = decode(row);
    return {
      file: { name: row.path.split("/").at(-1)!, size, mime },
      key,
      etag: etag!,
      objectVersion,
      sha256: sha256 ?? parts?.[0],
    };
  }
  inputs() {
    return this.current().map((r) => ({ ...decode(r), path: "project/" + r.path }));
  }
  private write(path: string, file: PrivateFile | null, upload: string | null, author: string) {
    const now = Date.now(),
      expires = now + retention;
    this.sql.exec("UPDATE project_versions SET expires=? WHERE path=? AND expires IS NULL", expires, path);
    this.sql.exec(
      "INSERT INTO project_versions(path,source,upload_id,created,expires,author) VALUES(?,?,?,?,?,?)",
      path,
      file ? JSON.stringify(file) : null,
      upload,
      now,
      file ? null : expires,
      author,
    );
  }
  private check() {
    const files = this.current();
    const directories = new Set<string>();
    for (const { path } of files) {
      for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1))
        directories.add(path.slice(0, i));
    }
    if (files.some(({ path }) => directories.has(path))) throw Error("idempotency_conflict");
    if (files.length > 128 || directories.size + files.length > 2048 ||
        files.reduce((n, r) => n + decode(r).size, 0) > 2 * 1024 ** 3)
      throw Error("thread_full");
    const totals = this.sql
      .exec(`SELECT count(*) n, coalesce(sum(json_extract(source,'$.size')),0) bytes FROM project_versions`)
      .one();
    if (Number(totals.n) > 1024 || Number(totals.bytes) > 6 * 1024 ** 3) throw Error("thread_full");
  }
  mutate(value: unknown, key: string, busy: boolean) {
    const c = projectCommand.safeParse(value).data;
    if (!c || !/^[!-~]{1,128}$/.test(key)) throw Error("invalid_request");
    const request = JSON.stringify(c);
    const [old] = this.sql.exec("SELECT request FROM project_commands WHERE key=?", key).toArray();
    if (old) {
      if (old.request !== request) throw Error("idempotency_conflict");
      return this.list();
    }
    if (busy || this.revision() !== c.base) throw Error("stale_generation");
    if (c.op === "put") this.write(c.path, this.uploads.source(c.fileId, true), c.fileId, "owner");
    else {
      const row = this.get(c.version);
      if (c.op !== "restore" && row.expires !== null) throw Error("stale_generation");
      if (c.op === "rename") {
        if (this.sql.exec(current + " AND path=?", c.path).toArray().length)
          throw Error("idempotency_conflict");
        this.sql.exec(
          "UPDATE project_versions SET expires=? WHERE version=?",
          Date.now() + retention,
          c.version,
        );
        this.write(c.path, decode(row), row.upload_id, "owner");
      } else
        this.write(
          row.path,
          c.op === "restore" ? decode(row) : null,
          c.op === "restore" ? row.upload_id : null,
          "owner",
        );
    }
    this.check();
    this.sql.exec("INSERT INTO project_commands VALUES(?,?,?)", key, request, Date.now() + retention);
    return this.list();
  }
  publish(thread: string, turn: string, execution: string, success: boolean) {
    const [frozen] = this.sql
      .exec("SELECT changes,revision FROM turn_inputs WHERE execution=? AND batch='current'", execution)
      .toArray();
    // Never promote a primary snapshot without the matching sealed change
    // set. An explicit empty set distinguishes no edits from a lost collect.
    if (success && !isNode(thread)) {
      if (!frozen?.changes) throw Error("invalid_output");
      if (this.revision() !== frozen.revision) throw Error("stale_generation");
      const changes: ChangeSet = JSON.parse(String(frozen.changes));
      for (const path of changes.deleted) {
        if (!this.sql.exec(current + " AND path=?", path).toArray().length) throw Error("invalid_output");
        this.write(path, null, null, "agent");
      }
      changes.files.forEach((f, i) =>
        this.write(
          f.name,
          {
            key: projectKey(thread, turn, i),
            size: f.size,
            mime: "application/octet-stream",
            sha256: f.sha256,
            ...changes.objects[i],
          },
          null,
          "agent",
        ),
      );
      this.check();
    }
    this.sql.exec("DELETE FROM turn_inputs WHERE execution=?", execution);
  }
  async expire(bucket: R2Bucket) {
    const now = Date.now();
    this.sql.exec("DELETE FROM project_commands WHERE expires<=?", now);
    for (const row of this.sql
      .exec<Row>("SELECT * FROM project_versions WHERE expires<=? LIMIT 16", now)
      .toArray()) {
      if (row.source && !row.upload_id) {
        const { key } = decode(row);
        if (
          !this.sql
            .exec(
              "SELECT 1 FROM project_versions WHERE version!=? AND json_extract(source,'$.key')=? LIMIT 1",
              row.version,
              key,
            )
            .toArray().length
        )
          await bucket.delete(key);
      }
      this.sql.exec("DELETE FROM project_versions WHERE version=?", row.version);
    }
  }
}
