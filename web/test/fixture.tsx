import { render, screen } from "@testing-library/react";
import { vi } from "vitest";
import { App } from "../src/App";
export const ok = (body: unknown, status = 200) => Response.json(body, { status });
export const turn = { turnId: "one", generation: 2, status: "running" };
export const row = { ...turn, text: "任务", role: "user", artifacts: [] };
export class Socket extends EventTarget {
  static current: Socket;
  constructor() {
    super();
    Socket.current = this;
    queueMicrotask(() => this.dispatchEvent(new Event("open")));
  }
  close() {
    this.dispatchEvent(new Event("close"));
  }
  emit(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
  }
}
export function start(
  handler: (path: string, init?: RequestInit) => Response | Promise<Response> | undefined,
  path = "/threads/abc",
) {
  history.replaceState(null, "", path);
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    Promise.resolve(
      handler(url, init) ??
        (url.endsWith("/control")
          ? ok({ phase: "running", epoch: 0, inbox: [], cards: [] })
          : url.endsWith("/project")
            ? ok({ revision: 0, files: [] })
            : url.endsWith("/dags")
              ? ok({ dags: [] })
              : url === "/api/threads/abc"
                ? ok({ activeTurnId: null })
                : undefined) ??
        ok(
          url === "/api/session"
            ? { username: "tester" }
            : url === "/api/threads"
              ? { threads: [] }
              : url.includes("events")
                ? { events: [], nextCursor: null }
                : url.includes("messages")
                  ? { messages: [], nextCursor: null }
                  : { model: "gpt-6.3-astra", demo: true },
        ),
    ),
  );
  render(<App />);
  return screen;
}
