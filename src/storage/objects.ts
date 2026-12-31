import { z } from "zod";

const output = z.strictObject({
  name: z
    .string()
    .refine(
      (name) =>
        name.isWellFormed() &&
        new TextEncoder().encode(name).length <= 512 &&
        !/[\\:\x00-\x1f\x7f\ufffd]/u.test(name) &&
        name.split("/").every((p) => p && p !== "." && p !== ".."),
    ),
  size: z.int().min(0).max(100_000_000),
  mime: z
    .string()
    .regex(/^[\w.+-]+\/[\w.+-]+$/)
    .max(128),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export const manifest = z
  .array(output)
  .max(20)
  .refine(
    (files) =>
      new Set(files.map((f) => f.name)).size === files.length &&
      files.reduce((n, f) => n + f.size, 0) <= 500_000_000,
  );
type Output = z.infer<typeof output>;
export type ArtifactReceipt = Output & { artifactId: string; objectKey: string; objectVersion?: string };
export const retention = 30 * 86400000;

export class ObjectStore {
  constructor(private bucket: R2Bucket) {}

  async stageOutput(artifactId: string, file: Output, body: ReadableStream<Uint8Array>) {
    output.parse(file);
    const key = "stage/" + artifactId;
    const digest = new crypto.DigestStream("SHA-256");
    const hash = digest.getWriter();
    const stream = new FixedLengthStream(file.size);
    const writer = stream.writable.getWriter();
    const upload = this.bucket.put(key, stream.readable, { sha256: file.sha256 });
    const pump = async () => {
      let bytes = 0;
      try {
        for await (const chunk of body) {
          bytes += chunk.byteLength;
          if (bytes > file.size) throw Error("invalid_output");
          await hash.write(chunk);
          await writer.write(chunk);
        }
        await hash.close();
        const actual = Array.from(new Uint8Array(await digest.digest), (b) =>
          b.toString(16).padStart(2, "0"),
        ).join("");
        if (bytes !== file.size || actual !== file.sha256) throw Error("invalid_output");
        await writer.close();
      } catch (error) {
        await writer.abort(error).catch(() => {});
        // The bucket may already have consumed every declared byte. Keep
        // cleanup behind its write even when the source stream fails late.
        await upload.catch(() => {});
        throw error;
      }
    };
    await Promise.all([upload, pump()]);
    return { ...file, artifactId, objectKey: key };
  }

  async commitOutput(staged: ArtifactReceipt): Promise<ArtifactReceipt> {
    const objectKey = "files/" + staged.artifactId;
    const source = await this.bucket.get(staged.objectKey);
    if (source)
      await this.bucket.put(objectKey, source.body, {
        onlyIf: { etagDoesNotMatch: "*" },
        sha256: staged.sha256,
        customMetadata: { sha256: staged.sha256 },
      });
    const saved = await this.bucket.head(objectKey);
    if (saved?.size !== staged.size || saved.customMetadata?.sha256 !== staged.sha256)
      throw Error("invalid_output");
    await this.bucket.delete(staged.objectKey);
    return { ...staged, objectKey, objectVersion: saved.version };
  }

  async openAuthorizedArtifact(file: Pick<ArtifactReceipt, "objectKey" | "size" | "sha256" | "objectVersion">) {
    const saved = await this.bucket.get(file.objectKey);
    if (saved?.size !== file.size || saved.customMetadata?.sha256 !== file.sha256 ||
        (file.objectVersion && saved.version !== file.objectVersion)) {
      await saved?.body.cancel();
      return null;
    }
    return saved;
  }

  async deleteExpiredArtifacts(keys: string[]) {
    if (keys.length) await this.bucket.delete(keys);
  }
}
