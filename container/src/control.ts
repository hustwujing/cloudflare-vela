import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import type { ToolRequest } from "./workbench.ts";

export type Question = { name: "ask_user"; arguments: { question: string; choices: readonly string[] } };
export type RuntimeCommand =
  | { op: "boundary" | "gate" | "restore" }
  | { op: "interact"; id: string; request: ToolRequest | Question }
  | { op: "poll"; native: string }
  | { op: "send"; native: string; id: string }
  | { op: "ack"; native: string; id: string; result: "applied" | "failed" | "queued" | "unknown" };
export type Reply = {
  batches?: string[];
  id?: string;
  text?: string;
  batch?: string;
  ok?: boolean;
  state?: "pending" | "checkpoint" | "parked" | "answered" | "approved" | "denied" | "running";
};
export type Control = (command: RuntimeCommand) => Promise<Reply>;
export function gatewayControl(token: string, signal: AbortSignal, send = fetch): Control {
  return async (command) => {
    const response = await send("https://ai.vela.internal/v1/control", {
      method: "POST",
      redirect: "error",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      body: JSON.stringify(command),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw Error("control_unavailable");
    }
    return (await response.json()) as Reply;
  };
}
export async function interact(control: Control, request: ToolRequest | Question, signal: AbortSignal) {
  const id = randomUUID();
  while (true) {
    signal.throwIfAborted();
    const reply = await control({ op: "interact", id, request });
    if (reply.state !== "pending") return reply;
    await wait(1000, undefined, { signal });
  }
}
