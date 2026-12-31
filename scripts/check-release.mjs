import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const root = ".cloudflare/output/v1";
const read = path => JSON.parse(readFileSync(root + path,"utf8"));
const worker = read("/workers/default/worker.config.json");
const staging = process.env.VELA_TARGET === "staging";
const name = staging ? "vela-staging" : "vela";
const container = read("/containers/" + name + "-codex/container.config.json");
assert.equal(worker.name,name);
assert.equal(worker.previewUrls,false);
assert.equal(worker.workersDev,staging);
for (const [key, suffix] of [["TurnWorkflow", "turn"], ["DagWorkflow", "dag"], ["NodeWorkflow", "node"]]) {
  assert.deepEqual(worker.exports[key], {type: "workflow", name: name + "-" + suffix});
}
for (const key of ["ThreadDO", "CapacityDO", "SandboxDO", "DagDO"]) {
  assert.equal(worker.exports[key].type, "durable-object");
  assert.equal(worker.exports[key].storage, "sqlite");
}
for (const key of ["OutboundEvents", "OutboundAI"]) assert.equal(worker.exports[key].type, "worker");
assert.equal(container.name, name + "-codex");
assert.equal(worker.env.REGISTER_LIMIT.namespace, staging ? "1201" : "1001");
assert.equal(worker.env.LOGIN_LIMIT.namespace, staging ? "1202" : "1002");
assert.deepEqual(worker.env.REGISTER_LIMIT.simple, { limit: staging ? 50 : 5, period: 60 });
assert.deepEqual(worker.env.LOGIN_LIMIT.simple, { limit: staging ? 100 : 10, period: 60 });
assert.equal(worker.exports.SandboxDO.container,container.name);
assert.equal(container.schedulingPolicy,"durable-object");
assert.equal(worker.env.DB.name,name);
assert.equal(worker.env.FILES.name,name + "-files");
for (const key of ["VELA_OPERATOR_TOKEN","VELA_CAPABILITY_KEY"]) assert.equal(worker.env[key].type,"secret");
if (staging) {
  assert.equal(worker.env.VELA_ENV.value, "staging");
  assert.equal(worker.env.VELA_ACCESS_CODE.type,"secret");
  assert.equal(worker.env.VELA_MODEL_MODE.value,"workers-ai");
  assert.equal(worker.env.VELA_MODEL.value,"gpt-oss-20b");
  assert.equal(worker.env.AI_GATEWAY_ID.value,name);
} else {
  assert.equal(worker.env.GLOBAL_STOP.value,"true");
  assert.equal(worker.env.VELA_ENV,undefined);
  assert.equal(worker.env.VELA_MODEL_MODE,undefined);
}
const image = JSON.parse(execFileSync("docker",["image","inspect",container.images.codex.localReference]))[0];
assert.equal(image.Architecture,"amd64");
assert.equal(image.Os,"linux");
assert.equal(image.Config.User,"node");
assert.deepEqual(image.Config.Cmd,["node","/opt/vela/src/server.ts"]);
execFileSync(process.execPath,["scripts/check-workbench-image.mjs",container.images.codex.localReference],{stdio:"inherit"});
const db = new DatabaseSync(":memory:");
const files = readdirSync("migrations").sort();
assert.deepEqual(files,["0001_auth.sql","0002_thread_projection.sql"]);
for (const file of files) db.exec(readFileSync("migrations/"+file,"utf8"));
assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
db.close();
console.log(name, "release checks passed. Verify remote migrations separately.");
