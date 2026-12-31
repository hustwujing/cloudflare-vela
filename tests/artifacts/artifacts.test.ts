import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { ObjectStore, manifest } from "../../src/storage/objects";
import { sha256 } from "../../src/services/capability";
const bucket = (env as { FILES: R2Bucket }).FILES;
const file = { name: "x/file.txt", size: 3, mime: "text/plain", sha256: await sha256("abc") };
it.each(["../x", "/x", "a/./x", "a\\b", "a\nx", "a//x"])("rejects %s", (name) => {
  expect(() => manifest.parse([{ ...file, name }])).toThrow();
});
it("rejects non-files, duplicate names and aggregate overflow", () => {
  for (const entries of [
    [{ ...file, type: "link" }],
    [file, file],
    Array.from({ length: 6 }, (_, i) => ({ ...file, size: 100000000, name: String(i) })),
  ])
    expect(() => manifest.parse(entries)).toThrow();
});
it("checks every byte and promotes an immutable receipt across retries", async () => {
  const store = new ObjectStore(bucket);
  for (const text of ["ab", "abc!", "abd"])
    await expect(store.stageOutput("id", file, new Response(text).body!)).rejects.toThrow();
  const broken = new ReadableStream<Uint8Array>({
    start(c) {
      c.error(Error("lost"));
    },
  });
  await expect(store.stageOutput("id", file, broken)).rejects.toThrow();
  const receipt = await store.stageOutput("id", file, new Response("abc").body!);
  const result = await store.commitOutput(receipt);
  expect(await store.commitOutput(receipt)).toEqual(result);
  expect(await (await store.openAuthorizedArtifact(result))?.text()).toBe("abc");
  await store.deleteExpiredArtifacts([result.objectKey]);
  expect(await bucket.head(result.objectKey)).toBeNull();
});
it("hashes across chunk boundaries including empty files and rejects replacement", async () => {
  const store = new ObjectStore(bucket);
  const body = (parts: string[]) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const p of parts) c.enqueue(new TextEncoder().encode(p));
        c.close();
      },
    });
  const empty = await store.commitOutput(
    await store.stageOutput("empty", { ...file, size: 0, sha256: await sha256("") }, body([])),
  );
  expect((await bucket.head(empty.objectKey))?.size).toBe(0);
  expect(empty.objectVersion).toBe((await bucket.head(empty.objectKey))!.version);
  const first = await store.commitOutput(await store.stageOutput("parts", file, body(["a", "b", "c"])));
  const changed = await store.stageOutput(
    "parts",
    { ...file, sha256: await sha256("xyz") },
    body(["x", "yz"]),
  );
  await expect(store.commitOutput(changed)).rejects.toThrow();
  expect(await (await store.openAuthorizedArtifact(first))?.text()).toBe("abc");
});

it("drains an outstanding stage write even when the source breaks after its last declared byte", async () => {
  const release = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  const store = new ObjectStore(
    new Proxy(bucket, {
      get(target, prop) {
        if (prop === "put")
          return async (key: string, stream: ReadableStream<Uint8Array>) => {
            const { value } = await stream.getReader().read();
            await release.promise;
            const saved = await target.put(key, value!);
            written.resolve();
            return saved;
          };
        return Reflect.get(target, prop).bind(target);
      },
    }),
  );
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("abc"));
      controller.enqueue(new Uint8Array([1]));
      controller.close();
    },
  });
  const key = "stage/broken-output";
  const cleanup = store.stageOutput("broken-output", file, body).catch(async (error: Error) => {
    expect(error.message).toBe("invalid_output");
    await bucket.delete(key);
  });
  await Promise.race([cleanup, new Promise<void>((resolve) => setTimeout(resolve, 50))]);
  release.resolve();
  await Promise.all([cleanup, written.promise]);
  expect(await bucket.head(key)).toBeNull();
});
