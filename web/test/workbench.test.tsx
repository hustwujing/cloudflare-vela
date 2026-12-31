import { expect, it } from "vitest";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { row, Socket, start, ok } from "./fixture";

const control = { phase: "running", epoch: 0, inbox: [], cards: [] };
const base = "/api/threads/abc";
const pending = { status: "pending", expiresAt: Date.now() + 60000 };

it("renders exact npm_ci arguments and command whitespace before a one-card decision", async () => {
  const args = { path: "project/锁/package-lock.json", sha256: "1".repeat(64), packageCount: "12" };
  const command = "  printf '<img src=a>'\n  node --test  ";
  const cards = [
    { ...pending, id: "one", request: { name: "npm_ci", arguments: args } },
    { ...pending, id: "two", request: { name: "run_shell", arguments: { command } } },
  ];
  const posts: unknown[] = [];
  const s = start((p, i) => {
    if (p !== base + "/control") return;
    if (i?.method === "POST") posts.push(JSON.parse(String(i.body)));
    return ok({ ...control, cards: posts.length ? cards.slice(1) : cards });
  });
  fireEvent.click(await s.findByText("安装锁定依赖"));
  fireEvent.click(s.getByText("运行命令"));
  await s.findByText(args.path);
  for (const value of Object.values(args)) s.getByText(value);
  expect(s.getByText(/printf/).textContent).toBe(command);
  expect(document.querySelector("img")).toBeNull();
  fireEvent.click(s.getAllByText("允许本次")[0]);
  await waitFor(() => expect(s.queryByText(args.path)).toBeNull());
  expect(posts).toEqual([{ action: "approve", id: "one" }]);
});

it("preserves a failed live send key after the active turn changes, and hides fallback cancellation", async () => {
  const writes: unknown[] = [];
  let active = true;
  const s = start((p, i) => {
    if (p === base) return ok({ activeTurnId: active ? "one" : null });
    if (p.includes("messages"))
      return ok({
        messages: [
          { ...row, status: active ? "running" : "succeeded" },
          { ...row, turnId: "two", text: "其他要求", status: "cancelled" },
        ],
      });
    if (i?.method === "POST") {
      writes.push([p, JSON.parse(String(i.body)), new Headers(i.headers).get("Idempotency-Key")]);
      if (writes.length === 1) return ok({}, 500);
    }
    if (p.endsWith("/control"))
      return ok({ ...control, inbox: [{ id: "two", status: "unknown", kind: "steer" }] });
  });
  await s.findByText(/送达未确认/);
  expect(s.queryByText("已停止")).toBeNull();
  const input = s.getByLabelText("消息");
  fireEvent.change(input, { target: { value: "补充" } });
  fireEvent.click(s.getByLabelText("发送"));
  await s.findByRole("alert");
  active = false;
  act(() => Socket.current.emit({ cursor: 1, turnId: "one", event: { type: "execution_terminal" } }));
  await s.findByText("已完成");
  fireEvent.click(s.getByLabelText("发送"));
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[0]).toEqual([base + "/control", { action: "steer", targetTurnId: "one", text: "补充" }, expect.any(String)]);
  expect(writes[1]).toEqual(writes[0]);
});

it("refreshes stale project revisions without replaying writes or dropping the chosen path", async () => {
  let rev = 1;
  const writes: unknown[] = [];
  const s = start((p, i) => {
    if (p === base + "/project/history")
      return ok({
        revision: rev,
        versions: [{ path: "a.ts", version: 1, size: 3, author: "owner", createdAt: 0, expiresAt: null }],
      });
    if (p === base + "/project") {
      if (i?.method === "POST") {
        writes.push(JSON.parse(String(i.body)));
        rev++;
        return ok({}, 409);
      }
      return ok({
        revision: rev,
        files: [{ path: "a.ts", version: 1, size: 3, author: "owner", createdAt: 0, expiresAt: null }],
      });
    }
  });
  fireEvent.click(await s.findByLabelText("项目文件"));
  fireEvent.click(await s.findByRole("button", { name: "a.ts" }));
  fireEvent.click(s.getByText("重命名"));
  const path = s.getByLabelText("新路径") as HTMLInputElement;
  fireEvent.change(path, { target: { value: "src/a.ts" } });
  fireEvent.click(s.getByText("保存路径"));
  await s.findByText(/项目已变化/);
  await s.findByText(/修订 2/);
  expect(path.value).toBe("src/a.ts");
  expect(writes).toEqual([{ base: 1, op: "rename", version: 1, path: "src/a.ts" }]);
});

it("makes invisible formatting in an untrusted shell command visible before approval", async () => {
  const command = "echo a\u202Eb\u200B";
  const s = start((p) =>
    p.endsWith("/control")
      ? ok({
          ...control,
          cards: [{ ...pending, id: "op", request: { name: "run_shell", arguments: { command } } }],
        })
      : undefined,
  );
  expect((await s.findByText(command)).textContent).toBe(command);
  expect(s.getByText(/\\u202e.*\\u200b/i)).toBeTruthy();
});

it("retains chat text and the ready attachment when leaving and returning to a thread", async () => {
  const file = { id: "1", name: "draft.txt", size: 0, status: "ready", context: "none", mime: "text/plain" };
  const s = start((p, i) => {
    if (p === "/api/threads")
      return ok({
        threads: [
          { threadId: "abc", title:"接口设计", createdAt: 0, updatedAt:0 },
          { threadId: "xyz", title:"查询数据", createdAt: 1, updatedAt:1 },
        ],
      });
    if (p.endsWith("/files") && i?.method === "POST")
      return ok({ ...file, status: "pending", parts: [], partSize: 8388608 });
    if (p.endsWith("/complete")) return ok(file);
  });
  const input = await s.findByLabelText("消息");
  fireEvent.change(input, { target: { value: "未提交内容" } });
  fireEvent.paste(input, { clipboardData: { files: [new File([], file.name)] } });
  await s.findByLabelText("移除 draft.txt");
  fireEvent.click(s.getByText("查询数据"));
  expect(((await s.findByLabelText("消息")) as HTMLTextAreaElement).value).toBe("");
  expect(s.queryByLabelText("移除 draft.txt")).toBeNull();
  fireEvent.click(s.getByText("接口设计"));
  expect(((await s.findByLabelText("消息")) as HTMLTextAreaElement).value).toBe("未提交内容");
  expect(s.getByLabelText("移除 draft.txt")).toBeTruthy();
});

it("retries an uncertain restore using the original base even if the first commit reached the server", async () => {
  const requests: unknown[] = [];
  const original = { path: "a.ts", version: 1, size: 3, author: "owner", createdAt: 0, expiresAt: 999 };
  const s = start((p, i) => {
    const revision = requests.length ? 3 : 2;
    const files = [{ ...original, version: revision, expiresAt: null }];
    if (p === base + "/project/history") return ok({ revision, versions: [...files, original] });
    if (p === base + "/project") {
      if (i?.method === "POST") {
        requests.push([JSON.parse(String(i.body)), new Headers(i.headers).get("Idempotency-Key")]);
        if (requests.length === 1) return ok({}, 500);
      }
      return ok({ revision, files });
    }
  });
  fireEvent.click(await s.findByLabelText("项目文件"));
  fireEvent.click(s.getByText("版本历史"));
  fireEvent.click(await s.findByText("V1 a.ts"));
  fireEvent.click(s.getByText("恢复此版本"));
  fireEvent.click(s.getByText("确认恢复"));
  await s.findByText(/修订 3/);
  fireEvent.click(s.getByText("确认恢复"));
  await s.findByText("a.ts", { selector: "strong" });
  expect(requests[0]).toEqual([{ op: "restore", base: 2, version: 1 }, expect.any(String)]);
  expect(requests[1]).toEqual(requests[0]);
});

const threads = {
  threads: [
    { threadId: "abc", title:"接口设计", createdAt: 0, updatedAt:0 },
    { threadId: "xyz", title:"查询数据", createdAt: 1, updatedAt:1 },
  ],
};

it("restores pending answers by thread and card ID, including a selected choice", async () => {
  const s = start((p) => {
    if (p === "/api/threads") return ok(threads);
    if (p.endsWith("/control"))
      return ok({
        ...control,
        cards: ["first", "second"].map((id) => ({
          ...pending,
          id,
          request: { name: "ask_user", arguments: { question: id, choices: [id + "!"] } },
        })),
      });
  });
  fireEvent.change((await s.findAllByLabelText("回答"))[0], { target: { value: "保留回答" } });
  fireEvent.click(s.getByText("second!"));
  const values = async () => (await s.findAllByLabelText("回答")).map((el) => (el as HTMLInputElement).value);
  fireEvent.click(s.getByText("查询数据"));
  expect(await values()).toEqual(["", ""]);
  fireEvent.click(s.getByText("接口设计"));
  expect(await values()).toEqual(["保留回答", "second!"]);
});

it("replays a lost project put across thread changes without overwriting a later version", async () => {
  const posts: unknown[] = [];
  const upload = {
    id: "file-id",
    name: "draft.txt",
    size: 0,
    status: "ready",
    context: "none",
    mime: "text/plain",
  };
  const s = start((p, i) => {
    if (p === "/api/threads") return ok(threads);
    if (p === base + "/files") return ok({ files: [upload] });
    const revision = posts.length ? 5 : 3;
    const files = [
      { path: "src/draft.txt", version: revision, size: 0, expiresAt: null, createdAt: 0, author: "owner" },
    ];
    if (p === base + "/project/history") return ok({ revision, versions: files });
    if (p === base + "/project") {
      if (i?.method === "POST") {
        posts.push([JSON.parse(String(i.body)), new Headers(i.headers).get("Idempotency-Key")]);
        if (posts.length === 1) return ok({}, 500);
      }
      return ok({ revision, files });
    }
  });
  async function put() {
    fireEvent.click(await s.findByLabelText("项目文件"));
    await s.findByText("修订 " + (posts.length ? 5 : 3));
    fireEvent.click(s.getByText("从对话文件添加"));
    fireEvent.click(await s.findByLabelText("添加 draft.txt"));
    fireEvent.change(s.getByLabelText("项目路径"), { target: { value: "src/draft.txt" } });
    fireEvent.click(s.getByText("覆盖已有文件"));
  }
  await put();
  await s.findByRole("alert");
  fireEvent.click(s.getByRole("tab",{name:"进度"}));
  fireEvent.click(s.getByText("查询数据"));
  await s.findByText("开始新对话");
  fireEvent.click(s.getByText("接口设计"));
  await put();
  await waitFor(() => expect(posts.length).toBe(2));
  expect(posts[0]).toEqual([
    { op: "put", base: 3, fileId: "file-id", path: "src/draft.txt" },
    expect.any(String),
  ]);
  expect(posts[1]).toEqual(posts[0]);
});

it("identifies a child approval by node ID even when task titles match", async () => {
  const node = { turnId: "groupA", version: 2, id: "worker_b" };
  const nodes = ["worker_a", "worker_b"].map((id) => ({ id, title: "检查" }));
  const request = { name: "run_shell", arguments: { command: "pwd" } };
  const s = start((path) => {
    if (path.endsWith("/dags")) return ok({ dags: [{ ...node, title: "协作", nodes }] });
    if (path.endsWith("/control")) return ok({ ...control, cards: [{ ...pending, id: "c", node, request }] });
  });
  expect((await s.findByText(/协作 · groupA/)).textContent).toContain("检查 · worker_b");
});

it("retires an unsubmitted restore confirmation if the project changed while viewing progress", async () => {
  let revision = 2;
  const writes: unknown[] = [];
  const original = { path: "a.ts", version: 1, size: 3, author: "owner", createdAt: 0, expiresAt: 999 };
  const s = start((path, init) => {
    const files = [{ ...original, version: revision, expiresAt: null }];
    if (path === base + "/project/history") return ok({ revision, versions: [...files, original] });
    if (path === base + "/project" && init?.method === "POST") {
      writes.push(JSON.parse(String(init.body)));
      return ok({ revision, files });
    }
  });
  fireEvent.click(await s.findByLabelText("项目文件"));
  fireEvent.click(s.getByText("版本历史"));
  fireEvent.click(await s.findByText("V1 a.ts"));
  fireEvent.click(s.getByText("恢复此版本"));
  expect(s.getByText("确认恢复")).toBeTruthy();
  fireEvent.click(s.getByRole("tab", { name: "进度" }));
  revision = 3;
  fireEvent.click(s.getByRole("tab", { name: "文件" }));
  await s.findByText("修订 3");
  expect(s.queryByText("确认恢复")).toBeNull();
  expect(s.getByRole("alert").textContent).toContain("重新核对");
  expect(writes).toEqual([]);
  fireEvent.click(s.getByText("恢复此版本"));
  fireEvent.click(s.getByText("确认恢复"));
  await waitFor(() => expect(writes).toEqual([{ op: "restore", base: 3, version: 1 }]));
});
