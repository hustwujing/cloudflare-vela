import { codexEvents } from "../src/services/staging-model.ts";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
const image = process.argv[2];
if (!image || image.startsWith("-")) throw Error("Image name required");
function check(input, flags = []) {
  execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "--network=none",
      "--platform=linux/amd64",
      "-i",
      ...flags,
      image,
      // Node 24 detects module syntax on stdin. File-backed workers cannot inherit --input-type.
      "node",
    ],
    { input, stdio: ["pipe", "inherit", "inherit"], timeout: 60000 },
  );
}
check(readFileSync(new URL("../container/test/inputs-image.mjs",import.meta.url),"utf8"));
const command = "cp inbox/current/01/sample.bin outputs/receipt.bin && node -p '13 * 17'";
const model = "gpt-oss-20b";
const replies = [
  await codexEvents(model, {
    name: "run_shell",
    call_id: "image_test",
    arguments: JSON.stringify({ command }),
  }).text(),
  await codexEvents(model, { text: "checked" }).text(),
];
const tests = readFileSync(new URL("../container/test/workbench-image.mjs", import.meta.url), "utf8");
check(`const fixture = ${JSON.stringify({ command, model, replies })};\n` + tests);
check(
  `
import { Workbench,workspaceRoot } from "/opt/vela/src/workbench.ts";
import assert from "node:assert/strict";
const result=await new Workbench(workspaceRoot,AbortSignal.timeout(5000),{approve:async()=>true}).call("run_shell",{command:"echo unexpected"});
assert.equal(result.success,false);
assert.ok(!JSON.stringify(result).includes("unexpected"));
`,
  ["--cap-drop=ALL"],
);
