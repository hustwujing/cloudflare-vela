import { expect, it, vi } from "vitest";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { ok, row, start, turn } from "./fixture";

const base = "/api/threads/abc/files";
const file = {
  name: "一.txt",
  size: 0,
  id: "one",
  status: "ready",
  mime: "application/octet-stream",
  parts: [],
  partSize: 8388608,
  context: "none",
};

it("keeps attachment order and retries only the identical turn with the same key", async () => {
  const posts: { body: unknown; key: string | null }[] = [];
  const s = start((url, init) => {
    if (url === base) return ok({ ...file, status: "pending" });
    if (url === base + "/one/complete") return ok(file);
    if (url.endsWith("/turns")) {
      posts.push({
        body: JSON.parse(String(init?.body)),
        key: new Headers(init?.headers).get("Idempotency-Key"),
      });
      return posts.length < 3 ? ok({}, 500) : ok(turn);
    }
  });
  const input = await s.findByLabelText("消息");
  fireEvent.change(input, { target: { value: "处理" } });
  fireEvent.paste(input, { clipboardData: { files: [new File([], file.name)] } });
  await s.findByLabelText("预览 一.txt");
  const send = s.getByLabelText("发送");
  fireEvent.click(send);
  await s.findByRole("alert");
  fireEvent.click(send);
  await s.findByRole("alert");
  fireEvent.click(s.getByLabelText("移除 一.txt"));
  fireEvent.click(send);
  await s.findByText("执行中");
  expect(posts[0].body).toEqual({ text: "处理", attachmentIds: ["one"] });
  expect(posts[0].key).toBeTruthy();
  expect(posts[1]).toEqual(posts[0]);
  expect(posts[2].body).toEqual({ text: "处理" });
  expect(posts[2].key).not.toBe(posts[0].key);
});

it("blocks sends during failed or pending uploads and aborts the reservation on removal", async () => {
  let starts = 0;
  let signal: AbortSignal | null | undefined;
  const deletes: string[] = [];
  const s = start((url, init) => {
    if (url === base)
      return ++starts === 1 ? ok({ message: "private" }, 429) : ok({ ...file, status: "pending" });
    if (url.endsWith("/complete")) {
      signal = init?.signal;
      return new Promise(() => {});
    }
    if (init?.method === "DELETE") {
      deletes.push(url);
      return new Response(null, { status: 204 });
    }
  });
  const input = await s.findByLabelText("消息");
  fireEvent.change(input, { target: { value: "处理" } });
  fireEvent.drop(input, { dataTransfer: { files: [new File([], file.name)] } });
  await s.findByText(/额度/);
  expect(s.queryByText("private")).toBeNull();
  expect(s.getByLabelText("发送").hasAttribute("disabled")).toBe(true);
  fireEvent.click(s.getByLabelText("重试 一.txt"));
  await waitFor(() => expect(signal).toBeTruthy());
  s.getByRole("progressbar");
  fireEvent.click(s.getByLabelText("取消上传 一.txt"));
  expect(signal?.aborted).toBe(true);
  await waitFor(() => expect(deletes).toEqual([base + "/one"]));
  expect(s.getByLabelText("发送").hasAttribute("disabled")).toBe(false);
});

it("restores private files in history and renders code as text, with download only for active formats", async () => {
  const attachments = [
    { ...file, size: 35, context: "excerpt" },
    { ...file, id: "two", name: "test.svg", mime: "image/svg+xml", context: "metadata" },
    { ...file, id: "html", name: "test.html" },
  ];
  let range = "";
  const s = start((url, init) => {
    if (url.includes("messages")) return ok({ messages: [{ ...row, attachments }], nextCursor: null });
    if (url === base + "/one/content") {
      range = new Headers(init?.headers).get("range")!;
      return new Response("<img src=x onerror=alert(1)>", { status: 206 });
    }
  });
  await s.findByText(/已提供文本片段/);
  s.getByText(/已附文件路径/);
  s.getByText(/未附文件路径/);
  expect(s.queryByLabelText("预览 test.svg")).toBeNull();
  expect(s.queryByLabelText("预览 test.html")).toBeNull();
  expect(s.getByRole("link", { name: /test.svg/ }).getAttribute("href")).toBe(
    base + "/two/content?download=1",
  );
  fireEvent.click(s.getByLabelText("预览 一.txt"));
  await s.findByText("<img src=x onerror=alert(1)>");
  expect(range).toMatch(/^bytes=0-\d+$/);
  expect(document.querySelector("img")).toBeNull();
});

it("rejects too many files and oversized reservations before network writes", async () => {
  const writes: string[] = [];
  const s = start((url, init) => {
    if (init?.method === "POST") writes.push(url);
    return undefined;
  });
  const picker = await s.findByLabelText("选择本地文件");
  fireEvent.change(picker, { target: { files: Array(11).fill(new File([], "a")) } });
  expect(s.getByRole("alert").textContent).toContain("10");
  fireEvent.change(picker, { target: { files: [{ name: "a", size: 536870913 }] } });
  expect(s.getByRole("alert").textContent).toContain("512");
  expect(writes).toEqual([]);
});

it("does not advertise oversized local previews or render arbitrary image declarations", async () => {
  const attachments = [
    { ...file, id: "big", name: "大文件.docx", size: 8388609 },
    { ...file, id: "pdf", name: "大文件.pdf", mime: "application/pdf", size: 16777217 },
    { ...file, id: "other", name: "未知.jpg", mime: "image/svg+xml" },
  ];
  const s = start((url) =>
    url.includes("messages") ? ok({ messages: [{ ...row, attachments }], nextCursor: null }) : undefined,
  );
  await s.findByText("大文件.docx");
  expect(s.queryAllByLabelText(/^预览 /)).toHaveLength(0);
  expect(s.getAllByRole("link")).toHaveLength(3);
  expect(s.getAllByText(/仅下载/)).toHaveLength(3);
});

it("does not issue a new reservation after switching accounts with uploads queued", async () => {
  const requests: RequestInit[] = [];
  const s = start((url, init) => {
    if (url === base && init?.method === "POST") {
      requests.push(init);
      return new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(Error())));
    }
  });
  const picker = await s.findByLabelText("选择本地文件");
  fireEvent.change(picker, { target: { files: [new File([], "a"), new File([], "b")] } });
  await waitFor(() => expect(requests.length).toBe(1));
  fireEvent(window, new Event("expired"));
  await s.findByLabelText("用户名");
  expect(requests[0].signal?.aborted).toBe(true);
  expect(requests.length).toBe(1);
});

it("shows cached spreadsheet values without merging formulas or columns outside the preview", async () => {
  const { office } = await import("../src/components/office");
  // ZIP_STORED worksheet with A1 formula 1+2 (cached value 3) and Y1 value 100.
  const archive = Uint8Array.from(
    atob(
      "UEsDBBQAAAAAAA5hnV1j4Z7QWgAAAFoAAAAYAAAAeGwvd29ya3NoZWV0cy9zaGVldDEueG1sPHdvcmtzaGVldD48cm93PjxjIHI9IkExIj48Zj4xKzI8L2Y+PHY+Mzwvdj48L2M+PGMgcj0iWTEiPjx2PjEwMDwvdj48L2M+PC9yb3c+PC93b3Jrc2hlZXQ+UEsBAhQDFAAAAAAADmGdXWPhntBaAAAAWgAAABgAAAAAAAAAAAAAAIABAAAAAHhsL3dvcmtzaGVldHMvc2hlZXQxLnhtbFBLBQYAAAAAAQABAEYAAACQAAAAAAA=",
    ),
    (c) => c.charCodeAt(0),
  );
  expect((await office(archive, "xlsx")).trim()).toBe("工作表 1\n3");
});

function fromHex(hex: string) {
  return Uint8Array.from(hex.match(/../g)!, (part) => parseInt(part, 16));
}

it("keeps oversized image uploads and generated images download-only without fetching their contents", async () => {
  const attachments = [{ ...file, size: 536870912, mime: "image/png", name: "大图.png" }];
  const artifacts = [{ artifactId: "out", size: 16777217, name: "生成.jpg" }];
  const reads: string[] = [];
  const s = start((url) => {
    if (url.endsWith("/content") || url.endsWith("/out")) reads.push(url);
    if (url.includes("messages"))
      return ok({ messages: [{ ...row, attachments, artifacts }], nextCursor: null });
  });
  await s.findByText("大图.png");
  expect(reads).toEqual([]);
  expect(s.queryAllByLabelText(/^预览 /)).toHaveLength(0);
  expect(s.getAllByRole("link")).toHaveLength(2);
});

it("checks bounded image headers before allowing the browser to decode uploads or artifacts", async () => {
  const attachments = [{ ...file, size: 100000, mime: "image/png", name: "地图.png" }];
  const artifacts = [{ artifactId: "out", size: 100000, name: "生成.jpg" }];
  const requests: string[] = [];
  const s = start((url, init) => {
    if (url.includes("messages"))
      return ok({ messages: [{ ...row, attachments, artifacts }], nextCursor: null });
    if (url.endsWith("/content") || url.endsWith("/out")) {
      requests.push(url + " " + new Headers(init?.headers).get("Range"));
      // A 6000 x 6000 PNG, or a generated file with a misleading extension.
      if (url.endsWith("/out")) return new Response("<svg/>");
      return new Response(fromHex("89504e470d0a1a0a0000000d494844520000177000001770"), { status: 206 });
    }
  });
  for (const name of ["地图.png", "生成.jpg"]) {
    fireEvent.click(await s.findByLabelText("预览 " + name));
    expect(s.queryByRole("img")).toBeNull();
    await s.findByText(/无法安全预览/);
    expect(s.queryByRole("img")).toBeNull();
    s.getByText("下载原文件");
    fireEvent.click(s.getByLabelText("关闭预览"));
  }
  expect(requests).toEqual([base + "/one/content bytes=0-65535", "/api/artifacts/out bytes=0-65535"]);
});

it.each([
  ["image/jpeg", "ffd8ffe000040000ffc2000b080100020001011100"],
  ["image/gif", "47494638396101000100800000000000ffffff21f90400000000002c000000000100010000"],
  ["image/webp", "5249464616000000574542505650384c050000002f0000000000"],
  ["image/webp", "524946461600000057454250565038200a0000001000009d012a01000100"],
] as const)("accepts %s only after reading a small header", async (mime, hex) => {
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = () => "blob:test";
    static revokeObjectURL = vi.fn();
  });
  const bytes = fromHex(hex);
  const attachments = [{ ...file, name: "样例", mime, size: bytes.length }];
  let read = false;
  const s = start((url) => {
    if (url.includes("messages")) return ok({ messages: [{ ...row, attachments }], nextCursor: null });
    if (url.endsWith("/content")) {
      read = true;
      return new Response(bytes);
    }
  });
  fireEvent.click(await s.findByLabelText("预览 样例"));
  await s.findByRole("img");
  expect(read).toBe(true);
});

it("rejects short headers, excessive axes and a GIF frame outside a small canvas", async () => {
  const { checkImageHeader } = await import("../src/components/image");
  for (const hex of [
    "89504e470d0a1a0a0000000d49484452",
    "ffd8ffc0000b080001ffff01011100",
    "474946383961010001000000002c00000000ffffffff00",
    "5249464616000000574542505650384c050000002fffffffff00",
  ])
    expect(() => checkImageHeader(fromHex(hex))).toThrow();
});

it("releases the queue on cancellation and discards a late reservation", async () => {
  let finish: ((response: Response) => void) | undefined;
  const next = { ...file, id: "two", name: "二.txt" };
  const deletes: string[] = [];
  const s = start((url, init) => {
    if (url === base && !finish) return new Promise<Response>(resolve => { finish = resolve; });
    if (url === base) return ok({ ...next, status: "pending" });
    if (url.endsWith("/two/complete")) return ok(next);
    if (init?.method === "DELETE") {
      deletes.push(url);
      return new Response(null, { status: 204 });
    }
  });
  fireEvent.drop(await s.findByLabelText("消息"), {
    dataTransfer: { files: [new File([], file.name), new File([], next.name)] },
  });
  await waitFor(() => expect(finish).toBeTruthy());
  fireEvent.click(s.getByLabelText("取消上传 一.txt"));
  await s.findByLabelText("预览 二.txt");
  finish!(ok({ ...file, status: "pending" }));
  await waitFor(() => expect(deletes).toEqual([base + "/one"]));
});

it("isolates file paste and drop in project search while keeping composer paste enabled", async () => {
  const writes: string[] = [];
  const s = start((path, init) => {
    if (init?.method !== "POST") return;
    writes.push(path);
    if (path === base) return ok({ ...file, status: "pending" });
    if (path.endsWith("/complete")) return ok(file);
  });
  fireEvent.click(await s.findByLabelText("引用项目文件"));
  const search = s.getByLabelText("搜索项目文件");
  const transfer = { files: [new File([], "截图.png")], types: ["Files"] };
  expect(fireEvent.paste(search, { clipboardData: { files: [] } })).toBe(true);
  fireEvent.paste(search, { clipboardData: transfer });
  expect(fireEvent.dragOver(search, { dataTransfer: transfer })).toBe(false);
  const active = document.querySelector(".drop-active");
  expect(fireEvent.drop(search, { dataTransfer: transfer })).toBe(false);
  await act(async () => {});
  expect(writes).toEqual([]);
  expect(active).toBeNull();
  fireEvent.click(s.getByLabelText("关闭项目文件选择"));
  fireEvent.paste(s.getByLabelText("消息"), { clipboardData: { files: [new File([], file.name)] } });
  await s.findByLabelText("移除 一.txt");
  expect(writes).toEqual([base, base + "/one/complete"]);
});
