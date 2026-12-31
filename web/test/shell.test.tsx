import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { it, expect, vi } from "vitest";
import { start, ok, row } from "./fixture";
import { single } from "./execution-fixture";

const thread = { threadId: "abc", createdAt: 1, updatedAt: 1, title: null, activeTurnId: null };

it("starts only on explicit send, ignores IME and duplicate submits, reuses a lost first send", async () => {
  const writes: string[] = [];
  const s = start((path, init) => {
    if (init?.method !== "POST") return;
    writes.push(path + " " + (new Headers(init.headers).get("Idempotency-Key") ?? ""));
    if (path === "/api/threads") return ok(thread);
    return writes.length === 2 ? ok({}, 503) : ok(row);
  }, "/");
  const input = await s.findByLabelText("消息");
  fireEvent.click(s.getByRole("button", { name: /试试多 Agent 协作/ }));
  expect((input as HTMLTextAreaElement).value).toBe("VELA_CANARY_DAG");
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
  expect(writes).toEqual([]);
  fireEvent.click(s.getByLabelText("发送"));
  fireEvent.click(s.getByLabelText("发送"));
  await s.findByRole("alert");
  expect(writes).toEqual([
    "/api/threads ",
    expect.stringMatching(/^\/api\/threads\/abc\/turns [\da-f-]{36}$/),
  ]);
  expect(location.pathname).toBe("/threads/abc");
  expect((s.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("VELA_CANARY_DAG");
  fireEvent.click(s.getByLabelText("发送"));
  await waitFor(() => expect((s.getByLabelText("消息") as HTMLTextAreaElement).value).toBe(""));
  expect(writes.slice(1)).toEqual([writes[1], writes[1]]);
  fireEvent.change(s.getByLabelText("消息"), { target: { value: "私有草稿" } });
  act(() => {
    history.replaceState(null, "", "/");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect((s.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");
});

it("cancels a pending first send on navigation and keeps the unsent home draft", async () => {
  const pending = Promise.withResolvers<Response>();
  const writes: string[] = [];
  const s = start((path, init) => {
    if (init?.method === "POST") {
      writes.push(path);
      return pending.promise;
    }
    if (path === "/api/threads") return ok({ threads: [{ ...thread, title: "旧对话" }] });
  }, "/");
  fireEvent.change(await s.findByLabelText("消息"), { target: { value: "草稿" } });
  fireEvent.click(s.getByLabelText("发送"));
  fireEvent.click(s.getByText("旧对话"));
  await act(async () => pending.resolve(ok({ ...thread, threadId: "new" })));
  expect(location.pathname).toBe("/threads/abc");
  expect(writes).toEqual(["/api/threads"]);
  act(() => {
    history.replaceState(null, "", "/");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(((await s.findByLabelText("消息")) as HTMLTextAreaElement).value).toBe("草稿");
});
it("keeps keyboard focus on the task picker and renders inert Markdown with literal copy", async () => {
  const writeText = vi.fn();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const text = [
    "## 数据",
    "",
    "| 列 | 值 |",
    "| --- | --- |",
    "| 时间 | 5 |",
    "",
    "```js",
    "    <i>literal</i>",
    "```",
    "",
    "![禁止](https://example.org/a) [坏](javascript:alert(1))",
    "<img src=x onerror=alert(1)>",
  ].join("\n");
  const s = start((path) => {
    if (path.includes("messages"))
      return ok({ messages: [row, { ...row, role: "assistant", text }, { ...row, turnId: "two" }] });
    if (path.endsWith("execution")) return ok(single(3));
  });
  const pane = within(await s.findByRole("region", { name: "执行进度" }));
  const select = pane.getByLabelText("查看任务");
  select.focus();
  fireEvent.change(select, { target: { value: "one" } });
  await pane.findByText("第 3 轮", { selector: "summary strong" });
  expect(document.activeElement).toBe(select);
  const reply = document.querySelector(".response")!;
  expect(reply.querySelector("img,a,i,script")).toBeNull();
  expect(s.getByRole("cell", { name: "时间" })).toBeTruthy();
  fireEvent.click(s.getByRole("button", { name: "复制代码" }));
  await s.findByText("已复制");
  expect(writeText).toHaveBeenCalledWith("    <i>literal</i>\n");
});
it("pastes multiple files into one landing thread and never shares a promoted draft with home", async () => {
  let creates = 0;
  const targets: string[] = [];
  const uploads = new Map<string, unknown>();
  const s = start((path, init) => {
    if (init?.method !== "POST") return;
    if (path === "/api/threads") return ok({ ...thread, threadId: ++creates === 1 ? "abc" : "other" });
    if (path.endsWith("/files")) {
      targets.push(path);
      const file = {
        ...JSON.parse(String(init.body)),
        id: String(targets.length),
        partSize: 8388608,
        parts: [],
      };
      uploads.set(file.id, file);
      return ok({ ...file, status: "pending" });
    }
    if (path.endsWith("/complete"))
      return ok({ ...(uploads.get(path.split("/").at(-2)!) as object), status: "ready" });
  }, "/");
  const input = await s.findByLabelText("消息");
  fireEvent.change(input, { target: { value: "多附件草稿" } });
  fireEvent.paste(input, { clipboardData: { files: [new File([], "1.txt"), new File([], "2.txt")] } });
  await s.findByLabelText("移除 2.txt");
  expect(targets).toEqual(Array(2).fill("/api/threads/abc/files"));
  expect(creates).toBe(1);
  act(() => {
    history.replaceState(null, "", "/");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect((s.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");
  expect(s.queryByLabelText("移除 1.txt")).toBeNull();
});

it.each([
  ["trial_budget_exhausted", /共享试用.*次数.*预算.*UTC 00:00/],
  ["rate_limited", /请求频繁/],
] as const)("explains %s on a 429 and leaves retry to the user", async (code, message) => {
  let sends = 0;
  const s = start((path) => {
    if (path.endsWith("/turns")) {
      sends++;
      return ok({ code }, 429);
    }
  });
  const input = (await s.findByLabelText("消息")) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "尝试发送" } });
  fireEvent.click(s.getByLabelText("发送"));
  const alert = await s.findByRole("alert");
  expect(alert.textContent).toMatch(message);
  expect(alert.textContent).not.toMatch(code === "rate_limited" ? /试用/ : /频繁/);
  expect(input.value).toBe("尝试发送");
  expect(sends).toBe(1);
});

it("keeps live background work, warns on stale samples and clears completed markers after recovery", async () => {
  vi.useFakeTimers();
  try {
    const first = {
      ...thread,
      title: "前一个",
      activeTurnId: "one",
      version: 1,
      idle: false,
      status: "running",
    };
    let mode = "active";
    const second = {
      ...thread,
      threadId: "second",
      title: "当前",
      activeTurnId: "two",
      version: 1,
      idle: false,
      status: "running",
    };
    const s = start((path) => {
      if (path === "/api/threads/status") {
        if (mode === "broken") return ok({}, 503);
        return ok({
          threads: [
            mode === "active"
              ? first
              : { ...first, version: 2, idle: true, activeTurnId: null, status: "succeeded" },
            second,
          ],
        });
      }
      if (path === "/api/threads") return ok({ threads: [first, second] });
      if (path === "/api/threads/abc") return ok(first);
      if (path === "/api/threads/second") return ok(second);
    });
    await act(async () => {});
    const nav = within(s.getByRole("navigation", { name: "历史对话" }));
    expect(nav.getByRole("button", { name: /前一个.*正在工作/ })).toBeTruthy();
    fireEvent.click(nav.getByText("当前"));
    await act(async () => vi.advanceTimersByTimeAsync(60000));
    expect(nav.getByRole("button", { name: /前一个.*正在工作/ })).toBeTruthy();
    mode = "broken";
    await act(async () => vi.advanceTimersByTimeAsync(4000));
    expect(nav.getByText("更新失败，显示上次状态")).toBeTruthy();
    expect(nav.getByRole("button", { name: /前一个.*正在工作/ })).toBeTruthy();
    mode = "complete";
    await act(async () => vi.advanceTimersByTimeAsync(8000));
    expect(nav.queryByText("更新失败，显示上次状态")).toBeNull();
    expect(nav.queryByRole("button", { name: /前一个.*正在工作/ })).toBeNull();
    expect(nav.getByRole("button", { name: /当前.*正在工作/ })).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});
