import { it, expect } from "vitest";
import { fireEvent } from "@testing-library/react";
import { start, ok, row, turn } from "./fixture";
it("sends optimistically, queues and cancels exact generation", async () => {
  let resolve!: (res: Response) => void;
  let key = "",
    cancel = "";
  const s = start((p, i) => {
    if (p.endsWith("/turns")) {
      key = new Headers(i?.headers).get("Idempotency-Key")!;
      return new Promise<Response>((r) => (resolve = r));
    }
    if (p === "/api/turns/one/cancel") {
      cancel = String(i?.body);
      return ok({ ...turn, status: "cancelled" });
    }
  });
  await s.findByText("开始新对话");
  fireEvent.change(s.getByRole("textbox"), { target: { value: "运行" } });
  fireEvent.click(s.getByLabelText("发送"));
  s.getByText("运行", { selector: "div" });
  expect(key).toMatch(/^[a-f0-9-]{36}$/);
  resolve(ok({ ...turn, status: "queued" }));
  await s.findByText("排队中");
  fireEvent.click(s.getByText("停止"));
  await s.findByText("已停止");
  expect(JSON.parse(cancel)).toEqual({ generation: 2 });
});
it("deduplicates committed output links and shows stable failure", async () => {
  const done = { ...row, status: "succeeded", artifacts: [{ artifactId: "artifact", name: "hello.txt" }] };
  const s = start((p) =>
    p.includes("messages")
      ? ok({
          messages: [done, { ...done, role: "assistant" }, { ...row, turnId: "two", status: "failed" }],
          nextCursor: null,
        })
      : undefined,
  );
  await s.findByText("执行失败");
  expect(s.getByRole("link").getAttribute("href")).toBe("/api/artifacts/artifact");
});
it("hides composer for foreign thread", async () => {
  const s = start((p) =>
    p.includes("messages") ? ok({ code: "not_found", message: "sensitive" }, 404) : undefined,
  );
  await s.findByText("未找到对话");
  expect(s.queryByRole("textbox")).toBeNull();
});

it("shows the escaped UTF-8 byte limit only for trial and blocks oversized sends", async () => {
  const s = start(p => p === "/api/config" ? ok({ model: "gpt-oss-20b", demo: false }) : undefined);
  const input = await s.findByLabelText("消息");
  fireEvent.change(input, { target: { value: "字".repeat(2049) } });
  expect(s.getByLabelText("发送").hasAttribute("disabled")).toBe(true);
  expect(s.getByRole("alert").textContent).toContain("6144");
  fireEvent.change(input, { target: { value: "字".repeat(2048) } });
  expect(s.getByLabelText("发送").hasAttribute("disabled")).toBe(false);
});

it("shows weighted usage, cache, pending estimates and versioned node totals on demand", async () => {
  const counts = { requests: 3, consumed: 45, estimated: 30, pending: 400, ordinary: 8, cached: 9,
    cacheWrite: 3, output: 2, microUsd: 45, heldMicroUsd: 500 };
  const s = start(p => p.includes("messages") ? ok({ messages: [row], nextCursor: null })
    : p === "/api/threads/abc/turns/one/usage" ? ok({ ...counts, turnId: "one", limit: 2_000_000,
      remaining: 1_999_555, nodes: [{ ...counts, version: 2, nodeId: "worker" }] }) : undefined);
  fireEvent.click(await s.findByText("模型用量"));
  await s.findByText(/剩余 1,999,555/);
  const text = document.body.textContent;
  for (const label of ["暂估 30", "待结算 400", "缓存读取 9", "缓存写入 3", "V2 · worker"]) expect(text).toContain(label);
});

it("refreshes provisional charges after a completed turn receives late usage", async () => {
  let estimated = 30;
  const s = start(p => p.includes("messages")
    ? ok({ messages: [{ ...row, status: "succeeded" }], nextCursor: null })
    : p.endsWith("/usage") ? ok({ turnId: "one", requests: 1, consumed: 30, estimated, pending: 0,
      ordinary: 0, cached: 0, cacheWrite: 0, output: 0, microUsd: 0, heldMicroUsd: 0,
      limit: 2000000, remaining: 1999970, nodes: [] }) : undefined);
  fireEvent.click(await s.findByText("模型用量"));
  await s.findByText(/暂估 30/);
  estimated = 0;
  fireEvent.click(s.getByText("刷新用量"));
  await s.findByText(/暂估 0/);
  expect(s.queryByText("刷新用量")).toBeNull();
});

it("sends an immediate follow-up as a new turn after cancellation before history refresh", async () => {
  const refresh = Promise.withResolvers<Response>();
  let cancelled = false;
  const writes: string[] = [];
  const s = start((p, i) => {
    if (p === "/api/threads/abc") return cancelled ? refresh.promise : ok({ activeTurnId: "one" });
    if (p.includes("/messages")) return ok({ messages: [row] });
    if (p === "/api/turns/one/cancel") {
      cancelled = true;
      return ok({ ...turn, status: "cancelled" });
    }
    if (i?.method === "POST") {
      writes.push(p);
      return ok({ ...turn, turnId: "two" }, 201);
    }
  });
  fireEvent.click(await s.findByText("停止"));
  await s.findByText("已停止");
  fireEvent.change(s.getByLabelText("消息"), { target: { value: "继续" } });
  fireEvent.click(s.getByLabelText("发送"));
  expect(writes).toEqual(["/api/threads/abc/turns"]);
  await s.findByText("继续", { selector: ".prompt" });
});
