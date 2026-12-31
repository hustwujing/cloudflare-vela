import { fireEvent, waitFor, act } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { start, ok, row } from "./fixture";

const file = {
  id: "f",
  name: "新.txt",
  size: 0,
  partSize: 8388608,
  parts: [],
  expiresAt: Date.now() + 600_000,
  status: "ready",
};
const pinned = { version: 6, path: "材料/新.txt" };

it("allows title edits after upload, then locks the entire submit body across lost acknowledgements", async () => {
  const writes: { key: string | null; body: unknown }[] = [];
  const s = start((path, init) => {
    if (init?.method !== "POST") return;
    if (path === "/api/tasks") return ok({ threadId: "new" }, 201);
    if (path.endsWith("/files")) return ok({ ...file, status: "pending" });
    if (path.endsWith("/complete")) return ok(file);
    if (path.endsWith("/submit")) {
      writes.push({
        body: JSON.parse(String(init.body)),
        key: new Headers(init.headers).get("Idempotency-Key"),
      });
      return ok({}, writes.length === 1 ? 503 : 404);
    }
  }, "/tasks");
  const title = (await s.findByLabelText("任务标题（可选）")) as HTMLInputElement;
  fireEvent.change(title, { target: { value: "之前" } });
  fireEvent.paste(s.getByLabelText("任务要求"), { clipboardData: { files: [new File([], file.name)] } });
  await s.findByLabelText("移除 新.txt");
  expect(title.disabled).toBe(false);
  fireEvent.change(title, { target: { value: "之后" } });
  fireEvent.change(s.getByLabelText("任务要求"), { target: { value: "核对" } });
  const submit = () => fireEvent.click(s.getByRole("button", { name: "提交任务" }));
  submit();
  await s.findByRole("alert");
  expect(title.disabled).toBe(true);
  submit();
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[0]).toMatchObject({ body: { title: "之后", text: "核对", attachmentIds: ["f"] } });
  expect(writes[1]).toEqual(writes[0]);
  await s.findByRole("alert");
  expect(title.disabled).toBe(true);
  submit();
  await waitFor(() => expect(writes[2]).toEqual(writes[0]));
});

it.each([true, false])(
  "previews, edits and applies examples without submission and restores the first draft (task %s)",
  async (task) => {
    const writes: string[] = [];
    const s = start(
      (path, init) => {
        if (init?.method === "POST") writes.push(path);
        return undefined;
      },
      task ? "/tasks" : "/",
    );
    const area = (await s.findByLabelText(task ? "任务要求" : "消息")) as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: "原本的草稿" } });
    if (task) fireEvent.change(s.getByLabelText("任务标题（可选）"), { target: { value: "原始标题" } });
    fireEvent.click(s.getByText("全部示例"));
    fireEvent.click(s.getByText("数据分析"));
    fireEvent.click(s.getByText("核对两份清单"));
    const preview = s.getByLabelText("编辑示例") as HTMLTextAreaElement;
    expect(preview.value).toContain("差异");
    fireEvent.change(preview, { target: { value: "修改后的要求" } });
    expect(area.value).toBe("原本的草稿");
    fireEvent.click(s.getByText(task ? "填入任务" : "填入对话"));
    expect(area.value).toBe("修改后的要求");
    fireEvent.click(s.getByLabelText("试试检查代码 · 填入示例"));
    expect(area.value).toContain("边界条件");
    fireEvent.click(s.getByText("恢复原草稿"));
    expect(area.value).toBe("原本的草稿");
    if (task) expect((s.getByLabelText("任务标题（可选）") as HTMLInputElement).value).toBe("原始标题");
    expect(writes).toEqual([]);
  },
);

it("pins a searched immutable version, retries only its key, and recovers after navigation or stale submission", async () => {
  const attempts: { key: string | null; body: unknown }[] = [];
  const turns: unknown[] = [];
  const s = start((path, init) => {
    if (path.endsWith("/project"))
      return ok({
        revision: 7,
        files: [
          { ...pinned, size: 0 },
          { path: "另一份", version: 7, size: 1 },
        ],
      });
    if (path.endsWith("/reference")) {
      attempts.push({
        key: new Headers(init?.headers).get("Idempotency-Key"),
        body: JSON.parse(String(init?.body)),
      });
      return attempts.length === 1 ? ok({}, 503) : ok({ ...file, project: pinned });
    }
    if (path.endsWith("/turns")) {
      turns.push(JSON.parse(String(init?.body)));
      return ok({}, 404);
    }
  });
  fireEvent.change(await s.findByLabelText("消息"), { target: { value: "核对" } });
  fireEvent.click(s.getByLabelText("引用项目文件"));
  await s.findByText("另一份");
  fireEvent.change(s.getByLabelText("搜索项目文件"), { target: { value: "材料" } });
  expect(s.queryByText("另一份")).toBeNull();
  const add = () => fireEvent.click(s.getByLabelText("引用 材料/新.txt V6"));
  add();
  await s.findByRole("alert");
  add();
  await s.findByLabelText("移除 新.txt");
  expect(attempts[0]).toMatchObject({ key: expect.any(String), body: pinned });
  expect(attempts[1]).toEqual(attempts[0]);
  fireEvent.click(s.getByText("任务中心"));
  fireEvent.click(await s.findByText("返回聊天"));
  await s.findByText(/V6 · 材料\/新.txt/);
  fireEvent.click(s.getByLabelText("发送"));
  await s.findByText(/附件可能已过期/);
  expect(turns).toEqual([{ text: "核对", attachmentIds: ["f"] }]);
  expect((s.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("核对");
  s.getByLabelText("移除 新.txt");
});

it("drops deleted and expired versions, mismatched replies and late references on session switch", async () => {
  const pending = Promise.withResolvers<Response>();
  let count = 0;
  const s = start((path) => {
    if (path.endsWith("/history"))
      return ok({
        versions: [
          { ...pinned, size: 0 },
          { version: 1, deleted: true, path: "deleted" },
          { version: 2, expiresAt: 1, path: "expired" },
        ],
      });
    if (path.endsWith("/reference"))
      return ++count === 1 ? ok({ ...file, project: { ...pinned, version: 7 } }) : pending.promise;
  });
  fireEvent.click(await s.findByLabelText("引用项目文件"));
  fireEvent.click(s.getByText("历史版本"));
  const add = await s.findByLabelText("引用 材料/新.txt V6");
  expect(s.queryByText("deleted")).toBeNull();
  expect(s.queryByText("expired")).toBeNull();
  fireEvent.click(add);
  await s.findByRole("alert");
  expect(s.queryByLabelText("移除 新.txt")).toBeNull();
  fireEvent.click(add);
  fireEvent(window, new Event("expired"));
  await act(async () => pending.resolve(ok({ ...file, project: pinned })));
  await s.findByLabelText("用户名");
  expect(s.queryByText(/材料/)).toBeNull();
});

it("never assigns misleading generated media or oversized videos to decoders", async () => {
  const reads: string[] = [];
  const s = start((path) => {
    if (path.includes("messages"))
      return ok({
        messages: [
          {
            ...row,
            artifacts: [
              { name: "fake.mp4", size: 6, artifactId: "bad" },
              { name: "huge.webm", size: 536870912, artifactId: "large" },
            ],
          },
        ],
      });
    if (path.includes("/artifacts/")) {
      reads.push(path);
      return new Response("<svg/>");
    }
  });
  await s.findByText("huge.webm");
  expect(s.queryByLabelText("预览 huge.webm")).toBeNull();
  fireEvent.click(s.getByLabelText("预览 fake.mp4"));
  await s.findByText(/无法安全预览/);
  expect(document.querySelector("video")).toBeNull();
  expect(reads).toEqual(["/api/artifacts/bad"]);
});

it("loads only visible, bounded media and revokes private thumbnails after logout", async () => {
  const data = Uint8Array.from(
    atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/w8AAgMBApWl9C8AAAAASUVORK5CYII="),
    (c) => c.charCodeAt(0),
  );
  const observe = vi.fn();
  let visible!: () => void;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(fn: (entries: { isIntersecting: boolean }[]) => void) {
        visible = () => fn([{ isIntersecting: true }]);
      }
      observe = observe;
      disconnect() {}
    },
  );
  const revoke = vi.fn();
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = () => "blob:test";
      static revokeObjectURL = revoke;
    },
  );
  const reads: string[] = [];
  const s = start((path) => {
    if (path.includes("messages"))
      return ok({
        messages: [{ ...row, artifacts: [{ name: "图.png", size: data.length, artifactId: "out" }] }],
      });
    if (path.includes("/artifacts/")) {
      reads.push(path);
      return new Response(data);
    }
  });
  await s.findByText("图.png");
  expect(observe).toHaveBeenCalled();
  expect(reads).toEqual([]);
  await act(async () => visible());
  expect(document.querySelector(".file-card img")?.getAttribute("src")).toBe("blob:test");
  expect(reads).toEqual(["/api/artifacts/out"]);
  fireEvent(window, new Event("expired"));
  await s.findByLabelText("用户名");
  expect(revoke).toHaveBeenCalledWith("blob:test");
});

it("refuses excess bytes or a mismatched private range and keeps a working download link", async () => {
  const data = Uint8Array.from(
    atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/w8AAgMBApWl9C8AAAAASUVORK5CYII="),
    (c) => c.charCodeAt(0),
  );
  const create = vi.fn(() => "blob:test");
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = create;
      static revokeObjectURL = vi.fn();
    },
  );
  const s = start((path) => {
    if (path.includes("messages"))
      return ok({
        messages: [
          {
            ...row,
            attachments: [{ ...file, name: "错位.png", size: data.length, mime: "image/png" }],
            artifacts: [{ name: "溢出.png", size: data.length - 1, artifactId: "out" }],
          },
        ],
      });
    if (path.includes("/artifacts/")) return new Response(data);
    if (path.endsWith("/content"))
      return new Response(data, { status: 206, headers: { "content-range": "bytes 1-68/69" } });
  });
  for (const name of ["错位.png", "溢出.png"]) {
    fireEvent.click(await s.findByLabelText("预览 " + name));
    await s.findByText(/无法安全预览/);
    s.getByText("下载原文件");
    fireEvent.click(s.getByLabelText("关闭预览"));
  }
  expect(create).not.toHaveBeenCalled();
});

it("keeps history draft undo through navigation but never after sending", async () => {
  const s = start((path) => {
    if (path.includes("messages")) return ok({ messages: [{ ...row, status: "succeeded" }] });
    if (path.endsWith("/turns")) return ok({ ...row, turnId: "next" });
  });
  fireEvent.change(await s.findByLabelText("消息"), { target: { value: "先前的文字" } });
  fireEvent.click(s.getByLabelText("示例库"));
  fireEvent.click(s.getByText("填入对话"));
  fireEvent.click(s.getByText("任务中心"));
  fireEvent.click(await s.findByText("返回聊天"));
  fireEvent.click(await s.findByText("恢复原草稿"));
  expect((s.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("先前的文字");
  fireEvent.click(s.getByLabelText("示例库"));
  fireEvent.click(s.getByText("填入对话"));
  fireEvent.click(s.getByLabelText("发送"));
  await waitFor(() => expect(s.queryByText("恢复原草稿")).toBeNull());
  expect((s.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");
});

it("skips expired attachments in history without loading their thumbnails", async () => {
  const reads: string[] = [];
  const s = start((path) => {
    if (path.includes("messages"))
      return ok({
        messages: [
          { ...row, attachments: [{ ...file, name: "旧图.png", size: 66, mime: "image/png", expiresAt: 1 }] },
        ],
      });
    if (path.endsWith("/content")) reads.push(path);
  });
  await s.findByText("旧图.png");
  expect(s.queryByLabelText("预览 旧图.png")).toBeNull();
  expect(document.querySelector(".file-thumbnail")).toBeNull();
  s.getByText(/已过期/);
  expect(reads).toEqual([]);
});

it("isolates file paste and drop in the task example dialog before draft creation", async () => {
  const writes: string[] = [];
  const s = start((path, init) => {
    if (init?.method !== "POST") return;
    writes.push(path);
    if (path === "/api/tasks") return ok({ threadId: "new" }, 201);
    if (path.endsWith("/files")) return ok({ ...file, status: "pending" });
    if (path.endsWith("/complete")) return ok(file);
  }, "/tasks");
  fireEvent.click(await s.findByLabelText("示例库"));
  const edit = s.getByLabelText("编辑示例");
  const transfer = { types: ["Files"], files: [new File([], "截图.png")] };
  expect(fireEvent.paste(edit, { clipboardData: { files: [] } })).toBe(true);
  fireEvent.paste(edit, { clipboardData: transfer });
  expect(fireEvent.dragOver(edit, { dataTransfer: transfer })).toBe(false);
  expect(fireEvent.drop(edit, { dataTransfer: transfer })).toBe(false);
  await act(async () => {});
  expect(writes).toEqual([]);
  fireEvent.click(s.getByLabelText("关闭示例"));
  fireEvent.drop(s.getByLabelText("任务要求"), { dataTransfer: { files: [new File([], file.name)] } });
  await s.findByLabelText("移除 新.txt");
  expect(writes).toEqual(["/api/tasks", "/api/threads/new/files", "/api/threads/new/files/f/complete"]);
});

it("stops video preview if a later resize exceeds the decode limit", async () => {
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = () => "blob:test";
      static revokeObjectURL = vi.fn();
    },
  );
  const video = "....ftypisom";
  const s = start((path) => {
    if (path.includes("messages"))
      return ok({
        messages: [{ ...row, artifacts: [{ name: "demo.mp4", size: video.length, artifactId: "vid" }] }],
      });
    if (path.includes("/artifacts/")) return new Response(video);
  });
  fireEvent.click(await s.findByLabelText("预览 demo.mp4"));
  await waitFor(() => expect(document.querySelector("video")).toBeTruthy());
  const player = document.querySelector("video")!;
  Object.defineProperties(player, {
    videoWidth: { value: 640, configurable: true },
    videoHeight: { value: 480 },
  });
  fireEvent.loadedMetadata(player);
  expect(player.isConnected).toBe(true);
  Object.defineProperty(player, "videoWidth", { value: 8193 });
  fireEvent(player, new Event("resize"));
  expect(player.isConnected).toBe(false);
  expect(s.getByRole("alert").textContent).toContain("无法安全预览");
});
