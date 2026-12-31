import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { start, ok, row } from "./fixture";

const task = {
  threadId: "alpha",
  title: "月报",
  kind: "task",
  version: 7,
  idle: true,
  turnId: row.turnId,
  activeTurnId: null,
  createdAt: 1,
  updatedAt: 2,
  status: "succeeded",
  unread: true,
};
const historyRows = [{ ...row, status: "succeeded" }];

it("preserves two drafts, retries both stages with stable keys and never sends on navigation", async () => {
  const writes: { path: string; key: string | null; body: unknown }[] = [];
  const s = start((path, init) => {
    if (path === "/api/account/priority") return ok({ defaultPriority: 2 });
    if (path === "/api/tasks" && init?.method !== "POST") return ok({ tasks: [] });
    if (path === "/api/tasks" || path.endsWith("/submit")) {
      writes.push({
        path,
        key: new Headers(init?.headers).get("Idempotency-Key"),
        body: JSON.parse(String(init?.body)),
      });
      if (writes.length % 2 === 1) return ok({}, 503);
      return ok(path.endsWith("/submit") ? row : task, 201);
    }
    if (path.endsWith("/alpha")) return ok({ ...task, unread: false });
    if (path.includes("/messages")) return ok({ messages: historyRows });
  }, "/");
  const change = (label: string, value: string) =>
    fireEvent.change(s.getByLabelText(label), { target: { value } });
  await s.findByLabelText("消息");
  change("消息", "私人对话");
  fireEvent.click(s.getByText("任务中心"));
  await s.findByLabelText("任务要求");
  change("任务标题（可选）", "月报");
  change("任务要求", "检查月报");
  const submit = () => fireEvent.click(s.getByRole("button", { name: "提交任务" }));
  expect(writes).toEqual([]);
  submit();
  await s.findByRole("alert");
  submit();
  await waitFor(() => expect(writes.length).toBe(3));
  await s.findByRole("alert");
  fireEvent.click(s.getByText("返回聊天"));
  expect(((await s.findByLabelText("消息")) as HTMLTextAreaElement).value).toBe("私人对话");
  fireEvent.click(s.getByText("任务中心"));
  expect(((await s.findByLabelText("任务要求")) as HTMLTextAreaElement).value).toBe("检查月报");
  expect(writes).toHaveLength(3);
  submit();
  await waitFor(() => expect(location.pathname).toBe("/tasks/alpha"));
  expect(writes[0]).toMatchObject({ key: expect.stringMatching(/^[0-9a-f-]{36}$/), body: { title: "月报" } });
  expect(writes[1]).toEqual(writes[0]);
  expect(writes[2]).toMatchObject({
    key: expect.stringMatching(/^[0-9a-f-]{36}$/),
    body: { text: "检查月报", priority: 2 },
  });
  expect(writes[3]).toEqual(writes[2]);
  expect(writes[0].key).not.toBe(writes[2].key);
  expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toMatch(/私人对话|月报/);
});

it("follows sparse cursors and deduplicates results, reconciles a retired batch", async () => {
  let retired = false;
  const s = start((path) => {
    if (path === "/api/tasks") return ok({ tasks: [], nextCursor: "opaque=/" });
    if (path === "/api/tasks?cursor=opaque%3D%2F") return ok({ tasks: [task, task] });
    if (path === "/api/threads/status") return retired ? ok({}, 404) : ok({ threads: [task] });
  }, "/tasks");
  fireEvent.click(await s.findByText("加载更多任务"));
  await within(s.getByRole("navigation")).findByText("月报");
  expect(s.getAllByText("月报")).toHaveLength(2); // Once in the sidebar and once in the center.
  retired = true;
  fireEvent(document, new Event("visibilitychange"));
  await waitFor(() => expect(s.queryByText("月报")).toBeNull());
});

it("does not mark unseen revisions as read when history is outstanding or hidden", async () => {
  const pending = Promise.withResolvers<Response>();
  const reads: unknown[] = [];
  let version = 7;
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  try {
    const s = start((path, init) => {
      if (path.endsWith("/alpha")) return ok({ ...task, version });
      if (path.includes("/messages")) return pending.promise;
      if (path.endsWith("/lifecycle")) {
        reads.push(JSON.parse(String(init?.body)));
        return ok({ ...task, version: 9, unread: false });
      }
    }, "/tasks/alpha");
    await act(async () => {});
    expect(reads).toEqual([]);
    await act(async () => pending.resolve(ok({ messages: historyRows })));
    expect(reads).toEqual([]);
    version = 8;
    visibility.mockReturnValue("visible");
    fireEvent(document, new Event("visibilitychange"));
    await waitFor(() => expect(reads).toEqual([{ action: "read", version: 8 }]));
    await s.findByText("任务详情");
  } finally {
    visibility.mockRestore();
  }
});

it("pins deletion to the displayed revision and refreshes on conflict", async () => {
  const writes: unknown[] = [];
  const s = start((path, init) => {
    if (path === "/api/tasks") return ok({ tasks: [{ ...task, unread: false }] });
    if (path.endsWith("/alpha")) return ok({ ...task, unread: false });
    if (path.includes("/messages")) return ok({ messages: historyRows });
    if (path.endsWith("/lifecycle")) {
      writes.push(JSON.parse(String(init?.body)));
      return ok({}, 409);
    }
  }, "/tasks/alpha");
  fireEvent.click(await s.findByRole("button", { name: "删除任务" }));
  expect(writes).toEqual([]);
  fireEvent.click(within(s.getByRole("dialog")).getByText("确认删除"));
  await s.findByText(/状态已变化/);
  expect(writes).toEqual([{ action: "delete", version: 7, confirm: true }]);
  expect(location.pathname).toBe("/tasks/alpha");
});

it("resets pagination immediately on a query change, ignoring a late page for the old filter", async () => {
  const pending = Promise.withResolvers<Response>();
  const urls: string[] = [];
  const s = start((path) => {
    if (path.startsWith("/api/tasks")) {
      urls.push(path);
      if (path.includes("cursor")) return pending.promise;
      if (path.includes("?q=")) return ok({ tasks: [task] });
      return ok({ tasks: [], nextCursor: "before" });
    }
  }, "/tasks");
  const more = await s.findByText("加载更多任务");
  const search = s.getByRole("searchbox");
  fireEvent.click(more);
  fireEvent.change(search, { target: { value: "月" } });
  expect(s.queryByText("加载更多任务")).toBeNull();
  await within(s.getByRole("navigation")).findByText("月报");
  await act(async () => pending.resolve(ok({ tasks: [{ ...task, title: "另一个月", threadId: "beta" }] })));
  expect(s.queryByText("另一个月")).toBeNull();
  expect(urls).toEqual(["/api/tasks", "/api/tasks?cursor=before", "/api/tasks?q=%E6%9C%88"]);
});

it("withholds lifecycle actions while the current group needs a decision", async () => {
  const s = start((path) => {
    if (path.endsWith("/abc")) return ok({ ...task, threadId: "abc", kind: "chat", unread: false });
    if (path.includes("/messages")) return ok({ messages: historyRows });
    if (path.endsWith("/dags"))
      return ok({
        dags: [
          {
            turnId: "one",
            version: 1,
            title: "审核计划",
            status: "awaiting_confirmation",
            expiresAt: Date.now() + 60000,
            nodes: [{ id: "a", title: "节点", task: "检查", status: "pending", dependsOn: [] }],
          },
        ],
      });
  });
  await s.findByText("确认执行");
  expect(s.queryByText("删除对话")).toBeNull();
  expect(s.queryByText("归档对话")).toBeNull();
});

it("does not acknowledge a newer version from the status batch before its history arrives", async () => {
  const history = Promise.withResolvers<Response>();
  const writes: number[] = [];
  let count = 0;
  const s = start((path, init) => {
    if (path === "/api/tasks") return ok({ tasks: [{ ...task, version: 8 }] });
    if (path.endsWith("/alpha")) return ok({ ...task, version: ++count === 1 ? 7 : 8 });
    if (path.includes("/messages")) return count === 1 ? ok({ messages: historyRows }) : history.promise;
    if (path.endsWith("/lifecycle")) {
      writes.push(JSON.parse(String(init?.body)).version);
      return ok({ ...task, version: 8, unread: false });
    }
  }, "/tasks/alpha");
  await s.findByText("任务详情");
  await waitFor(() => expect(count).toBeGreaterThan(1));
  expect(writes).toEqual([]);
  await act(async () => history.resolve(ok({ messages: historyRows })));
  await waitFor(() => expect(writes).toEqual([8]));
});

it("does not submit a task after the user leaves while reservation is pending", async () => {
  const creating = Promise.withResolvers<Response>();
  const keys: string[] = [];
  let submitted = 0;
  const s = start((path, init) => {
    if (path === "/api/tasks" && init?.method === "POST") {
      keys.push(new Headers(init.headers).get("Idempotency-Key")!);
      return creating.promise;
    }
    if (path.endsWith("/submit")) submitted++;
  }, "/tasks");
  fireEvent.change(await s.findByLabelText("任务要求"), { target: { value: "保存待提交" } });
  fireEvent.click(s.getByRole("button", { name: "提交任务" }));
  fireEvent.click(s.getByText("返回聊天"));
  await act(async () => creating.resolve(ok(task, 201)));
  expect(keys).toHaveLength(1);
  expect(submitted).toBe(0);
  expect(location.pathname).toBe("/");
  fireEvent.click(s.getByText("任务中心"));
  expect(((await s.findByLabelText("任务要求")) as HTMLTextAreaElement).value).toBe("保存待提交");
  expect(submitted).toBe(0);
});

it("rechecks a stale active primary before exposing its final files and follow-up composer together", async () => {
  let finished = false;
  const paths: string[] = [];
  const s = start((path, init) => {
    if (path === "/api/threads/abc")
      return ok({
        ...task,
        threadId: "abc",
        kind: "chat",
        unread: false,
        version: finished ? 2 : 1,
        status: finished ? "succeeded" : "running",
        activeTurnId: finished ? null : "one",
      });
    if (path.includes("/messages")) {
      finished = true;
      return ok({ messages: historyRows });
    }
    if (init?.method === "POST") {
      paths.push(path);
      return ok({ ...row, turnId: "next" });
    }
  });
  vi.stubGlobal(
    "WebSocket",
    class extends EventTarget {
      close() {}
    },
  );
  const input = await s.findByLabelText("消息");
  fireEvent.change(input, { target: { value: "单独处理" } });
  fireEvent.click(s.getByLabelText("发送"));
  expect(paths).toEqual(["/api/threads/abc/turns"]);
});

it("reconciles a selected task retired elsewhere without poisoning future status batches", async () => {
  let retired = false;
  const s = start((path) => {
    if (path === "/api/tasks") return ok({ tasks: retired ? [] : [task] });
    if (path.endsWith("/alpha")) return retired ? ok({}, 404) : ok({ ...task, unread: false });
    if (path.includes("/messages")) return ok({ messages: historyRows });
    if (path.endsWith("/status")) return ok({}, 404);
  }, "/tasks/alpha");
  await s.findByText("任务详情");
  retired = true;
  fireEvent(document, new Event("visibilitychange"));
  await s.findByText("未找到任务");
  await waitFor(() => expect(s.queryByText("月报")).toBeNull());
});
it("leaves priority to the account if its read is still in flight", async () => {
  let sent: unknown;
  const pending = Promise.withResolvers<Response>();
  const s = start((path, init) => {
    if (path.endsWith("/priority")) return pending.promise;
    if (path === "/api/tasks" && init?.method === "POST") return ok(task, 201);
    if (path.endsWith("/submit")) {
      sent = JSON.parse(String(init?.body));
      return ok({}, 503);
    }
  }, "/tasks");
  fireEvent.change(await s.findByLabelText("任务要求"), { target: { value: "普通要求" } });
  fireEvent.click(s.getByRole("button", { name: "提交任务" }));
  await s.findByRole("alert");
  expect(sent).toEqual({ text: "普通要求", attachmentIds: [] });
});

it("keeps result, group, graph and progress on the representative root after an applied steer", async () => {
  const displayed = { ...task, unread: false, subtasks: { finished: 1, total: 1, succeeded: 1, failed: 0 } };
  const paths: string[] = [];
  const s = start((path) => {
    if (path === "/api/tasks/alpha") return ok(displayed);
    if (path.includes("/messages"))
      return ok({
        messages: [
          ...historyRows,
          { ...row, role: "assistant", text: "交付完成", status: "succeeded" },
          { ...row, turnId: "steer", text: "只追加", status: "cancelled" },
        ],
      });
    if (path.endsWith("/control"))
      return ok({
        phase: "running",
        epoch: 1,
        inbox: [{ kind: "steer", id: "steer", status: "applied" }],
        cards: [],
      });
    if (path.endsWith("/dags"))
      return ok({
        dags: [
          {
            turnId: "one",
            version: 1,
            status: "completed",
            title: "主流程",
            nodes: [{ id: "node", status: "succeeded", title: "整理材料", task: "整理", dependsOn: [] }],
          },
        ],
      });
    if (path.endsWith("/execution")) {
      paths.push(path);
      return ok({}, 503);
    }
  }, "/tasks/alpha");
  await s.findByText("已追加到当前任务");
  expect(paths[0]).toBe("/api/threads/alpha/turns/one/execution");
  expect(document.querySelector(".task-group")?.textContent).toContain("整理材料");
  const [root, steer] = Array.from(document.querySelectorAll("article"));
  root.scrollIntoView = vi.fn();
  steer.scrollIntoView = vi.fn();
  fireEvent.click(s.getByText(/查看结果/));
  expect(root.scrollIntoView).toHaveBeenCalledOnce();
  expect(steer.scrollIntoView).not.toHaveBeenCalled();
  fireEvent.click(s.getByLabelText("打开执行进度"));
  const picker = s.getByLabelText("查看任务") as HTMLSelectElement;
  expect(picker.value).toBe("one");
  fireEvent.change(picker, { target: { value: "steer" } });
  expect(picker.value).toBe("steer");
  fireEvent.click(s.getByRole("button", { name: "运行图" }));
  const graph = within(s.getByRole("dialog", { name: "运行图" }));
  expect((graph.getByLabelText("查看任务") as HTMLSelectElement).value).toBe("one");
});

it("never lets a cancelled late reservation replace a new draft or its upload destination", async () => {
  const old = Promise.withResolvers<Response>();
  const keys: string[] = [];
  const writes: string[] = [];
  const file = { id: "f", name: "新.txt", size: 0, partSize: 8388608, parts: [] };
  const s = start((path, init) => {
    if (init?.method !== "POST") return;
    if (path === "/api/tasks") {
      keys.push(new Headers(init.headers).get("Idempotency-Key")!);
      return keys.length === 1 ? old.promise : ok({ threadId: "new" }, 201);
    }
    writes.push(path);
    if (path.endsWith("/files")) return ok({ ...file, status: "pending" });
    if (path.endsWith("/complete")) return ok({ ...file, status: "ready" });
    if (path.endsWith("/submit")) return ok({}, 503);
  }, "/tasks");
  const input = await s.findByLabelText("任务要求");
  const add = (name: string) => {
    fireEvent.change(s.getByLabelText("任务标题（可选）"), { target: { value: name } });
    fireEvent.paste(input, { clipboardData: { files: [new File([], name + ".txt")] } });
  };
  fireEvent.change(input, { target: { value: "核对材料" } });
  add("旧");
  await waitFor(() => expect(keys).toHaveLength(1));
  fireEvent.click(s.getByLabelText("取消上传 旧.txt"));
  add("新");
  await s.findByLabelText("移除 新.txt");
  await act(async () => old.resolve(ok({ threadId: "old" }, 201)));
  expect(keys[1]).not.toBe(keys[0]);
  fireEvent.click(s.getByRole("button", { name: "提交任务" }));
  await s.findByRole("alert");
  expect(writes).toEqual([
    "/api/threads/new/files",
    "/api/threads/new/files/f/complete",
    "/api/tasks/new/submit",
  ]);
});

it("hides inaccessible content and rechecks a temporarily missing task by explicit retry and same-row click", async () => {
  let missing = true;
  const s = start((path) => {
    if (path === "/api/tasks") return ok({ tasks: [{ ...task, unread: false }] });
    if (path.endsWith("/alpha")) return missing ? ok({}, 404) : ok({ ...task, unread: false });
    if (path.includes("/messages")) return ok({ messages: historyRows });
    if (path.endsWith("/status"))
      return missing ? ok({}, 404) : ok({ threads: [{ ...task, unread: false }] });
  }, "/tasks/alpha");
  await s.findByText("未找到任务");
  expect(s.queryByLabelText("消息")).toBeNull();
  missing = false;
  fireEvent.click(s.getByText("重新读取"));
  fireEvent.change(await s.findByLabelText("消息"), { target: { value: "未提交的草稿" } });
  missing = true;
  fireEvent(document, new Event("visibilitychange"));
  await s.findByText("未找到任务");
  expect(s.queryByLabelText("消息")).toBeNull();
  missing = false;
  const sidebar = within(s.getByRole("navigation"));
  fireEvent.click(await sidebar.findByText("月报"));
  expect(((await s.findByLabelText("消息")) as HTMLTextAreaElement).value).toBe("未提交的草稿");
});

it("keeps page two and samples its active tasks across navigation and another completion", async () => {
  const first = Array.from({ length: 20 }, (_, i) => ({
    ...task,
    threadId: "report" + i,
    title: "报告" + i,
    updatedAt: 100 - i,
    unread: false,
  }));
  const pending = { ...task, idle: false, unread: false, status: "queued" };
  const another = { ...pending, threadId: "beta", title: "季报" };
  const batches: string[][] = [];
  let done = "";
  const s = start((path, init) => {
    if (path === "/api/tasks") return ok({ tasks: first, nextCursor: "second" });
    if (path === "/api/tasks?cursor=second") return ok({ tasks: [pending, another], nextCursor: "third" });
    if (path === "/api/tasks?cursor=third")
      return ok({ tasks: [{ ...task, threadId: "last", title: "年报" }] });
    if (path === "/api/threads/status") {
      const ids: string[] = JSON.parse(String(init?.body)).threadIds;
      batches.push(ids);
      return ok({
        threads: ids.map((id) => {
          const current = [pending, another, ...first].find((t) => t.threadId === id)!;
          return id === done
            ? { ...current, version: 8, idle: true, status: "succeeded", unread: true }
            : current;
        }),
      });
    }
  }, "/tasks");
  fireEvent.click(await s.findByText("加载更多任务"));
  await within(s.getByRole("navigation")).findByText("季报");
  fireEvent.click(s.getByText("返回聊天"));
  await s.findByLabelText("消息");
  await act(async () => {});
  expect(s.queryByText("季报")).toBeTruthy();
  done = "alpha";
  await act(async () => {
    fireEvent(document, new Event("visibilitychange"));
  });
  expect(s.getByRole("button", { name: /月报.*未读/ })).toBeTruthy();
  expect(s.getByRole("button", { name: /季报.*排队中/ })).toBeTruthy();
  done = "beta";
  await act(async () => {
    fireEvent(document, new Event("visibilitychange"));
  });
  expect(s.getByRole("button", { name: /季报.*未读/ })).toBeTruthy();
  expect(batches.every((batch) => batch.length <= 20)).toBe(true);
  expect(batches).toHaveLength(2);
  fireEvent.click(s.getByText("加载更多任务"));
  await s.findByText("年报");
});

it.each([false, true])("syncs a late default priority unless edited (%s)", async (edited) => {
  const pending = Promise.withResolvers<Response>();
  const s = start((path) => (path.endsWith("/priority") ? pending.promise : undefined), "/");
  fireEvent.click(await s.findByLabelText("账号设置"));
  const select = s.getByLabelText("默认任务优先级") as HTMLSelectElement;
  if (edited) fireEvent.change(select, { target: { value: "3" } });
  await act(async () => pending.resolve(ok({ defaultPriority: 2 })));
  expect(select.value).toBe(edited ? "3" : "2");
});

it("isolates a deleted second-page task without losing the other active rows", async () => {
  const first = { ...task, unread: false };
  const missing = { ...first, threadId: "gone", title: "已删除", idle: false, status: "running" };
  const waiting = { ...first, threadId: "waiting", title: "仍在等待", idle: false, status: "queued" };
  const s = start((path, init) => {
    if (path === "/api/tasks") return ok({ tasks: [first], nextCursor: "tail" });
    if (path === "/api/tasks?cursor=tail") return ok({ tasks: [waiting, missing] });
    if (path === "/api/threads/status") {
      const ids: string[] = JSON.parse(String(init?.body)).threadIds;
      if (ids.includes("gone")) return ok({}, 404);
      return ok({
        threads: ids.map((id) => (id === first.threadId ? first : { ...waiting, status: "running" })),
      });
    }
  }, "/tasks");
  fireEvent.click(await s.findByText("加载更多任务"));
  await within(s.getByRole("navigation")).findByText("已删除");
  await act(async () => {
    fireEvent(document, new Event("visibilitychange"));
  });
  expect(s.queryByText("已删除")).toBeNull();
  expect(s.getAllByText("仍在等待")).toHaveLength(2);
  await act(async () => {
    fireEvent(document, new Event("visibilitychange"));
  });
  expect(s.getAllByRole("button", { name: /仍在等待.*执行中/ })).toHaveLength(2);
});

it("rechecks the selected task before hiding it after a transient status miss", async () => {
  const s = start((path) => {
    if (path === "/api/tasks") return ok({ tasks: [{ ...task, unread: false }] });
    if (path.endsWith("/alpha")) return ok({ ...task, unread: false });
    if (path.includes("/messages")) return ok({ messages: historyRows });
    if (path.endsWith("/status")) return ok({}, 404);
  }, "/tasks/alpha");
  await s.findByText("任务详情");
  await act(async () => {
    fireEvent(document, new Event("visibilitychange"));
  });
  expect(s.queryByText("未找到任务")).toBeNull();
  expect(s.getByText("任务详情")).toBeTruthy();
});

it("shows recent work without sidebar filters, skips server drafts and chat rows, and follows sparse pages", async () => {
  const s = start((path) => {
    if (path === "/api/tasks")
      return ok({
        tasks: [task, { ...task, threadId: "private", status: "draft", title: "待提交内容" }],
        nextCursor: "older",
      });
    if (path === "/api/tasks?cursor=older")
      return ok({ tasks: [{ ...task, threadId: "older", title: "旧版试运行", status: "failed" }] });
    if (path === "/api/threads")
      return ok({ threads: [{ ...task, kind: "chat", threadId: "chat", title: "普通聊天" }] });
  }, "/");
  await s.findByLabelText("消息");
  fireEvent.change(s.getByRole("searchbox"), { target: { value: "其他内容" } });
  fireEvent.click(s.getByText("任务中心"));
  const center = within(await s.findByRole("region", { name: "最近任务" }));
  expect((s.getByRole("searchbox") as HTMLInputElement).value).toBe("");
  await center.findByRole("button", { name: /月报.*已完成/ });
  expect(center.queryByText(/待提交内容|普通聊天/)).toBeNull();
  fireEvent.click(center.getByText("查看更多任务"));
  fireEvent.click(await center.findByRole("button", { name: /旧版试运行.*执行失败/ }));
  expect(location.pathname).toBe("/tasks/older");
});

it("distinguishes a local task draft after returning to chat", async () => {
  const s = start(() => undefined, "/tasks");
  fireEvent.change(await s.findByLabelText("任务要求"), { target: { value: "未提交的内容" } });
  await s.findByText(/刷新.*丢失/);
  fireEvent.click(s.getByText("返回聊天"));
  fireEvent.click(await s.findByText("继续编辑任务草稿"));
  expect(((await s.findByLabelText("任务要求")) as HTMLTextAreaElement).value).toBe("未提交的内容");
  expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain("未提交的内容");
});

it("shows the same safe reason and action in the task overview and history", async () => {
  const failure = { code: "plan_invalid_tools", message: "unsafe-body", guidance: "do not display" };
  const s = start(path => {
    if (path.endsWith("/alpha")) return ok({ ...task, status: "failed", failure, unread: false });
    if (path.includes("/messages")) return ok({ messages: [{ ...row, status: "failed", failure }] });
  }, "/tasks/alpha");
  await s.findByText(/工具清单.*重新规划.*plan_invalid_tools/, { selector: ".task-overview p" });
  expect(s.getByText(/工具清单.*重新规划.*plan_invalid_tools/, { selector: "article p" })).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/unsafe-body|do not display/);
  expect(s.getByLabelText("消息")).toBeTruthy();
});
