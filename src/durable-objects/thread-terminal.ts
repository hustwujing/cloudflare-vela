import { manifest, type ArtifactReceipt, retention } from "../storage/objects";

// Both writes are part of ThreadDO's terminal transaction.
export function recordArtifacts(
  sql: SqlStorage,
  threadId: string,
  turnId: string,
  generation: number,
  executionId: string,
  now: number,
  artifacts: ArtifactReceipt[],
) {
  manifest.parse(artifacts.map(({ name, size, sha256, mime }) => ({ name, size, sha256, mime })));
  const declared = sql
    .exec(
      `SELECT json_extract(event_json,'$.name') name,json_extract(event_json,'$.size') size
          FROM runtime_events WHERE execution_id=? AND json_extract(event_json,'$.type')='output_declared' ORDER BY cursor`,
      executionId,
    )
    .toArray();
  if (declared.length !== artifacts.length) throw Error("invalid_output");
  for (const [index, file] of artifacts.entries()) {
    const id = threadId + "." + turnId + "." + index;
    if (
      file.artifactId !== id ||
      file.objectKey !== "files/" + id ||
      declared[index].name !== file.name ||
      declared[index].size !== file.size
    )
      throw Error("invalid_output");
    sql.exec(
      "INSERT INTO artifacts VALUES(?,?,?,?,?,?,?,?,?)",
      id,
      turnId,
      generation,
      file.objectKey,
      file.name,
      file.size,
      file.sha256,
      now + retention,
      file.objectVersion ?? null,
    );
  }
}
export function recordAssistant(sql: SqlStorage, turnId: string, executionId: string, now: number) {
  const text = sql.exec<{ delta: string }>(
    `SELECT json_extract(event_json,'$.delta') AS delta FROM runtime_events
        WHERE execution_id=? AND json_extract(event_json,'$.type')='public_text_delta' ORDER BY cursor`,
    executionId,
  );
  // Keep each SQLite row well below the per-row limit even for long replies.
  let part = "";
  const flush = () => {
    if (part)
      sql.exec(
        "INSERT INTO messages(turn_id,role,text,created_at) VALUES(?,'assistant',?,?)",
        turnId,
        part,
        now,
      );
    part = "";
  };
  for (const { delta } of text) {
    part += delta;
    if (part.length >= 256000) flush();
  }
  flush();
}
