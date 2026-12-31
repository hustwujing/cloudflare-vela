import { test } from "node:test";
import assert from "node:assert/strict";
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Workbench } from "../src/workbench.ts";
test("broker edits only unique matches in regular project files, rejecting escape and links", async (t) => {
  const dir = resolve(mkdtempSync("../.data/edit-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const tools = new Workbench(dir, AbortSignal.timeout(5000));
  const path = "app/main.py";
  assert.ok((await tools.call("write_file", { path, text: "print(2+2)" })).success);
  assert.ok((await tools.call("list_files", { path: "app" })).contentItems[0].text.includes("main.py"));
  assert.equal((await tools.call("edit_file", { path, before: "2", after: "3" })).success, false);
  assert.ok((await tools.call("edit_file", { path, before: "2+2", after: "3+4" })).success);
  assert.match((await tools.call("read_file", { path })).contentItems[0].text, /print\(3\+4\)/);
  symlinkSync("app", dir + "/sym");
  linkSync(dir + "/" + path, dir + "/hard");
  for (const invalid of ["sym/main.py", "hard", "..", "../etc/passwd", "/etc/passwd", "app/../bad"]) {
    for (const tool of ["write_file", "read_file"]) {
      assert.equal(
        (await tools.call(tool, { path: invalid, ...(tool === "write_file" ? { text: "bad" } : {}) }))
          .success,
        false,
      );
    }
  }
  assert.equal(readFileSync(dir + "/" + path, "utf8"), "print(3+4)");
});
test("requires explicit exact approval, validates network targets first and honors reviewer restrictions", async (t) => {
  const dir = resolve(mkdtempSync("../.data/guard-"));
  t.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(dir + "/test", "data");
  const approvals: unknown[] = [];
  const downloads: unknown[] = [];
  const policy = {
    approve: async (request: unknown) => {
      approvals.push(request);
      return true;
    },
    download: async (url: string) => {
      downloads.push(url);
      return Buffer.from("real data");
    },
  };
  const signal = AbortSignal.timeout(5000);
  const url = "https://registry.npmjs.org/is-number/latest";
  const review = new Workbench(dir, signal, { ...policy, readOnly: true });
  const tools = new Workbench(dir, signal, policy);
  const denied = new Workbench(dir, signal, { download: policy.download });
  for (const [name, args] of [
    ["run_shell", { command: "echo unsafe" }],
    ["https_get", { url }],
    ["npm_install", { package: "test@1.2.3" }],
  ] as const) {
    assert.equal((await denied.call(name, args)).success, false);
    assert.equal((await review.call(name, args)).success, false);
  }
  assert.equal((await review.call("write_output", { filename: "x", text: "x" })).success, false);
  assert.equal((await review.call("write_file", { path: "test", text: "bad" })).success, false);
  assert.equal((await review.call("read_file", { path: "test" })).contentItems[0].text, "data");
  for (const bad of [
    "http://registry.npmjs.org/x",
    "https://registry.npmjs.org@127.0.0.1/",
    "https://[::1]/",
    "https://registry.npmjs.org.evil/x",
    "https://registry.npmjs.org:8080/x",
    "https://user@registry.npmjs.org/x",
  ])
    assert.equal((await tools.call("https_get", { url: bad })).success, false);
  for (const bad of ["foo;id", "git:evil", "foo@latest", "../a@1.2.3"])
    assert.equal((await tools.call("npm_install", { package: bad })).success, false);
  assert.equal(approvals.length, 0);
  assert.deepEqual(downloads, []);
  assert.equal((await tools.call("https_get", { url })).contentItems[0].text, "real data");
  assert.deepEqual(approvals, [{ name: "https_get", arguments: { url } }]);
  assert.deepEqual(downloads, [url]);
});

test("approval is immutable per call, malformed values never authorize, and cancellation wins", async () => {
  const control = new AbortController();
  let n = 0;
  const tool = new Workbench("/unused", control.signal, {
    approve: async (request) => {
      assert.ok(Object.isFrozen(request) && Object.isFrozen(request.arguments));
      n++;
      if (n === 2) control.abort();
      return n === 1 ? ("yes" as unknown as boolean) : true;
    },
    download: async () => {
      throw Error("must not run");
    },
  });
  const args = { url: "https://nodejs.org/" };
  assert.equal((await tool.call("https_get", args)).contentItems[0].text, "Approval denied");
  await assert.rejects(tool.call("https_get", args));
  assert.equal(n, 2);
});

test("npm_ci rejects unsafe lock data before approval and binds the exact bytes before and after fetching", async (t) => {
  const root = resolve(mkdtempSync("../.data/locked-"));
  t.after(() => rmSync(root, { recursive: true }));
  const { createHash } = await import("node:crypto");
  const path = "package-lock.json";
  const bytes = Buffer.from("fixture");
  const pkg = {
    version: "1.0.0",
    resolved: "https://registry.npmjs.org/a/-/a-1.0.0.tgz",
    integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64"),
  };
  const project = { dependencies: { a: "1.0.0" } };
  const lock = (entry: unknown, key = "node_modules/a") =>
    JSON.stringify({ lockfileVersion: 3, packages: { "": project, [key]: entry } });
  const original = lock(pkg);
  const put = (data: string) => writeFileSync(root + "/" + path, data);
  writeFileSync(root + "/package.json", JSON.stringify(project));
  let mutated = "before";
  let downloads = 0;
  const approvals: unknown[] = [];
  const tools = new Workbench(root, AbortSignal.timeout(10000), {
    approve: async (req) => {
      approvals.push(req);
      if (mutated === "before") put(original + " ");
      return true;
    },
    download: async () => {
      downloads++;
      if (mutated === "after") put(original + " ");
      return bytes;
    },
  });
  const call = () => tools.call("npm_ci", { path });
  for (const invalid of [
    lock({ ...pkg, resolved: "file:../package.tgz" }),
    lock({ ...pkg, resolved: "https://127.0.0.1/" }),
    lock({ ...pkg, resolved: "https://registry.npmjs.org/b/-/b-1.0.0.tgz" }),
    lock({ ...pkg, integrity: "sha1-fake" }),
    lock({ ...pkg, link: true }),
    lock(pkg, "../node_modules/a"),
    lock({ ...pkg, dependencies: { bad: "git+https://example.com" } }),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": project,
        ...Object.fromEntries(
          Array.from({ length: 17 }, (_, i) => [
            "node_modules/name" + i,
            { ...pkg, resolved: "https://registry.npmjs.org/name" + i + "/-/name" + i + "-1.0.0.tgz" },
          ]),
        ),
      },
    }),
  ]) {
    put(invalid);
    assert.equal((await call()).success, false);
  }
  assert.equal(approvals.length, 0);
  put(original);
  assert.equal(
    (
      await new Workbench(root, AbortSignal.timeout(5000), {
        readOnly: true,
        approve: async () => {
          approvals.push("review");
          return true;
        },
      }).call("npm_ci", { path })
    ).success,
    false,
  );
  assert.equal(
    (await new Workbench(root, AbortSignal.timeout(5000)).call("npm_ci", { path })).success,
    false,
  );
  assert.equal(approvals.length, 0);
  assert.equal((await call()).success, false);
  assert.deepEqual(approvals, [
    {
      name: "npm_ci",
      arguments: { path, sha256: createHash("sha256").update(original).digest("hex"), packageCount: "1" },
    },
  ]);
  assert.equal(downloads, 0);
  mutated = "after";
  put(original);
  assert.equal((await call()).success, false);
  assert.equal(downloads, 1);
  assert.equal(readFileSync(root + "/" + path, "utf8"), original + " ");
});
