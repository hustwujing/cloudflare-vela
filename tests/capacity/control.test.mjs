import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { promisify } from "node:util";

const secret = "private-test-operator-token";
async function invoke(action, origin, token = secret, ...extra) {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, ["scripts/control.mjs", action, ...extra], {
      env: { VELA_BASE_URL: origin, VELA_OPERATOR_TOKEN: token }, timeout: 5_000,
    });
    return { code: 0, stdout, stderr };
  } catch ({ code, stdout, stderr }) {
    return { code, stdout, stderr };
  }
}

test("control accepts only a trusted origin and environment credential, refuses redirects and prints only state", async () => {
  let calls = 0;
  const server = createServer(async (req, res) => {
    calls++;
    if (calls > 2) {
      res.writeHead(302, { location: "/leak" }).end(secret);
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const enabled = calls === 1;
    if (req.method !== "POST" || req.url !== "/internal/operator/execution" ||
        req.headers.authorization !== "Bearer " + secret || JSON.parse(body).enabled !== enabled) {
      res.writeHead(400).end(secret);
      return;
    }
    res.end(JSON.stringify({ enabled, private: secret }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  await using listener = server;
  const origin = "http://127.0.0.1:" + server.address().port;
  for (const [command, stdout] of [["enable", "true\n"], ["disable", "false\n"]]) {
    assert.deepEqual(await invoke(command, origin), { code: 0, stdout, stderr: "" });
  }
  for (const args of [
    ["enable", origin, ""], ["enable", origin, "", secret], ["bad", origin],
    ["enable", "http://example.invalid"], ["enable", origin.replace("//", "//" + secret + "@")],
    ["enable", origin],
  ]) {
    const result = await invoke(...args);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.includes(secret), false);
  }
  assert.equal(calls, 3);
});
