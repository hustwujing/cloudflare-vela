import { resolve } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync, truncateSync, linkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { discoverOutputs } from "../src/outputs.ts";

test("sorted manifests, size boundaries, traversal and special files", (t) => {
  const dir = mkdtempSync("../.data/runtime-");
  t.after(() => rmSync(dir, { recursive: true }));
  const root = resolve(dir, "outputs");
  mkdirSync(root);
  writeFileSync(root + "/z", "a");
  writeFileSync(root + "/a.txt", "abc");
  assert.deepEqual(discoverOutputs(root)[0], {
    name: "a.txt",
    size: 3,
    mime: "text/plain",
    sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  });
  for (const bad of ["..\\escape", "fifo", "link", "hard"]) {
    const path = root + "/" + bad;
    if (bad === "fifo") execFileSync("mkfifo", [path]);
    else if (bad === "link") symlinkSync("/dev/null", path);
    else if (bad === "hard") linkSync(root + "/z", path);
    else writeFileSync(path, "");
    assert.throws(() => discoverOutputs(root));
    rmSync(path);
  }
  assert.throws(() => discoverOutputs("/dev/null"));
  assert.throws(() => discoverOutputs(root + "/../outputs"));
  truncateSync(root + "/z", 100_000_001);
  assert.throws(() => discoverOutputs(root));
  truncateSync(root + "/z", 1);
  rmSync(root + "/a.txt");
  for (let i = 0; i < 20; i++) writeFileSync(root + "/" + i, "");
  assert.throws(() => discoverOutputs(root));
  rmSync(root + "/19");
  assert.equal(discoverOutputs(root).length, 20);
  for (let i = 0; i < 5; i++) truncateSync(root + "/" + i, 100_000_000);
  assert.throws(() => discoverOutputs(root));
});
