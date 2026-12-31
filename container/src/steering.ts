import { nativeInput } from "./workbench-contract.ts";
import type { Control } from "./control.ts";

export type Materialize = (batch: string) => Promise<() => void>;

// Only the app-server reader drives this object. A tool call, append transfer
// and native RPC write therefore cannot change the project concurrently.
export class Steering {
  #control: Control;
  #materialize?: Materialize;
  #outstanding?: { id: string; native: string; rpc: number; discard?: () => void };
  #rpc = 3;
  #closed = false;
  #next = 0;
  constructor(control: Control, materialize?: Materialize) {
    this.#control = control;
    this.#materialize = materialize;
  }
  delay() {
    if (this.#outstanding || this.#closed) return;
    return Math.max(0, this.#next - Date.now());
  }
  async poll(threadId: string, native: string, send: (method: string, params: object, id: number) => void) {
    this.#next = Date.now() + 750;
    const reply = await this.#control({ op: "poll", native }).catch(() => undefined);
    if (!reply) return;
    const { id, batch, text } = reply;
    if (!id || !text) return;
    let discard: (() => void) | undefined;
    if (batch) {
      try {
        if (!this.#materialize || batch !== id) throw Error();
        discard = await this.#materialize(batch);
      } catch {
        await this.#control({ op: "ack", id, native, result: "failed" }).catch(() => {});
        return;
      }
    }
    // No native write has occurred, even if the server consumed a lost permit.
    const permit = await this.#control({ op: "send", native, id }).catch(() => undefined);
    if (permit?.ok !== true) {
      this.#closed = true;
      discard?.();
      return;
    }
    this.#outstanding = { id, native, rpc: ++this.#rpc, discard };
    send(
      "turn/steer",
      { threadId, expectedTurnId: native, input: [{ type: "text", text: nativeInput(id, text) }] },
      this.#rpc,
    );
  }
  async accept(msg: {
    id?: number;
    result?: { turnId?: string };
    error?: { code?: number; message?: string };
  }) {
    const w = this.#outstanding;
    if (!w || msg.id !== w.rpc) return false;
    const rejected =
      msg.error?.code === -32600 &&
      /no active turn|turn mismatch|turn is not active/i.test(msg.error.message ?? "");
    const result =
      !msg.error && msg.result?.turnId === w.native ? "applied" : rejected ? "queued" : "unknown";
    // A lost receipt must not abort the native task or permit another send.
    // The durable row is already unknown unless the ACK committed.
    this.#outstanding = undefined;
    this.#closed = true;
    if (rejected) w.discard?.();
    try {
      const ack = await this.#control({ op: "ack", id: w.id, native: w.native, result });
      this.#closed = result !== "applied" || ack.ok !== true;
      this.#next = 0;
    } catch {
      // Continue draining native events and publishing the original outputs.
    }
    return true;
  }
}
