import { readFileSync } from "node:fs";
import { once } from "node:events";
import WebSocket from "ws";
import { runCanary } from "./canary-flow.mjs";

const code = readFileSync(".data/release/access.txt", "utf8").trim();
async function connect(url, headers, listener) {
  const ws = new WebSocket(url.replace(/^https:/,"wss:"), { headers, handshakeTimeout: 15000 });
  ws.on("message", data => listener(data.toString()));
  await once(ws,"open");
  return ws;
}
await runCanary(code, (url,init) => fetch(url,{...init,signal:AbortSignal.timeout(30000)}), connect, console.log);
