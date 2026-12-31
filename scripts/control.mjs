#!/usr/bin/env node

async function main() {
  const action = process.argv[2];
  const { VELA_BASE_URL, VELA_OPERATOR_TOKEN } = process.env;
  if (process.argv.length !== 3 || !["enable", "disable"].includes(action) ||
      !VELA_BASE_URL || !VELA_OPERATOR_TOKEN) throw new Error();

  const base = new URL(VELA_BASE_URL);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  if (base.username || base.password || base.pathname !== "/" || base.search || base.hash ||
      !(base.protocol === "https:" || (local && base.protocol === "http:"))) throw new Error();

  const enabled = action === "enable";
  const response = await fetch(new URL("/internal/operator/execution", base), {
    method: "POST",
    redirect: "error",
    headers: { authorization: "Bearer " + VELA_OPERATOR_TOKEN, "content-type": "application/json" },
    body: JSON.stringify({ enabled }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok || (await response.json()).enabled !== enabled) throw new Error();
  console.log(enabled);
}

main().catch(() => {
  console.error("Execution control failed. Check the action, origin and operator credentials.");
  process.exitCode = 1;
});
