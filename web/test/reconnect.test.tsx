import { it, expect } from "vitest";
import { act } from "@testing-library/react";
import { Socket, start, ok, row } from "./fixture";
it("merges live and replay once, preserving literal text", async () => {
  const delta = (cursor: number, delta: string) => ({
    turnId: "one",
    cursor,
    event: { type: "public_text_delta", delta },
  });
  let replay = false;
  const s = start((p) =>
    p.includes("messages")
      ? ok({ messages: [row], nextCursor: null })
      : p.includes("events") && replay
        ? ok({ events: [delta(1, "<b>"), delta(2, "ok")], nextCursor: null })
        : undefined,
  );
  await s.findByText("任务");
  const first = Socket.current;
  act(() => first.emit(delta(1, "<b>")));
  await s.findByText("<b>");
  replay = true;
  act(() => first.close());
  await s.findByText("<b>ok", {}, { timeout: 3000 });
  expect(Socket.current).not.toBe(first);
});
it("recovers the connection indicator when an HTTP catch-up fails once", async () => {
  let count = 0;
  const s = start((p) =>
    p.includes("messages") && ++count === 2 ? ok({ code: "internal_error" }, 500) : undefined,
  );
  await s.findByRole("alert");
  await s.findByText("已连接", {}, { timeout: 3000 });
  expect(s.queryByRole("alert")).toBeNull();
});
it("does not reopen an abandoned thread when a late history response resolves", async () => {
  let resolve!: (response: Response) => void;
  const previous = Socket.current;
  const s = start((p) =>
    p.includes("messages") ? new Promise<Response>((accept) => (resolve = accept)) : undefined,
  );
  await s.findByText("正在加载…", { selector: "section" });
  act(() => window.dispatchEvent(new Event("expired")));
  await s.findByLabelText("用户名");
  await act(async () => resolve(ok({ messages: [row], nextCursor: null })));
  expect(Socket.current).toBe(previous);
});
