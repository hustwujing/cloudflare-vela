import { stopTestThread } from "./stop-thread";
import { expect, test } from "@playwright/test";
import { crc32, deflateRawSync } from "node:zlib";
import { readFile } from "node:fs/promises";

function fixture(name: string, content: string | Buffer) {
  return { name, mimeType: "application/octet-stream", buffer: Buffer.from(content) };
}

// A single compressed OOXML part, optionally understating its size.
function office(path: string, text: string, size = Buffer.byteLength(text)) {
  const data = deflateRawSync(text);
  const common = Buffer.alloc(22);
  common.writeUInt16LE(20);
  common.writeUInt16LE(8, 4);
  common.writeUInt32LE(crc32(text), 10);
  common.writeUInt32LE(data.length, 14);
  common.writeUInt32LE(size, 18);
  const name = Buffer.from(path);
  const local = Buffer.concat([Buffer.from([80, 75, 3, 4]), common, Buffer.alloc(4), name, data]);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.concat([Buffer.from([80, 75, 1, 2, 20, 0]), common, Buffer.alloc(18), name]);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, central, end]);
}

function pdf() {
  const stream = "0 0.5 0 rg 0 0 200 200 re f";
  const objects = [
    "/Type /Catalog /Pages 2 0 R",
    "/Type /Pages /Kids [3 0 R] /Count 1",
    "/Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << >> /Contents 4 0 R",
    "/Length " + stream.length + " >>\nstream\n" + stream + "\nendstream",
  ];
  let result = "%PDF-1.4\n";
  let table = "xref\n0 5\n0000000000 65535 f \n";
  objects.forEach((object, i) => {
    table += String(result.length).padStart(10, "0") + " 00000 n \n";
    result += i + 1 + " 0 obj\n<< " + object + (i < 3 ? " >>" : "") + "\nendobj\n";
  });
  return result + table + "trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n" + result.length + "\n%%EOF";
}

test("authenticated file picker, retry, preview, media seek, history, reuse and download", async ({
  page,
  request,
}, info) => {
  test.setTimeout(80000);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const capture = async (state: string) => {
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <= innerWidth &&
          Array.from(document.querySelectorAll(".timeline,.dock,dialog")).every(
            (el) => el.scrollWidth <= el.clientWidth,
          ),
      ),
    ).toBe(true);
    await page.screenshot({ path: ".data/web/files-" + info.project.name + "-" + state + ".png" });
  };
  const checkDialog = async (label: string) => {
    const writes: string[] = [];
    const track = (request: import("@playwright/test").Request) => {
      if (request.method() === "POST" && /\/(tasks|files)$/.test(request.url())) writes.push(request.url());
    };
    page.on("request", track);
    const cancelled = await page.getByLabel(label).evaluate((field) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(["fixture"], "截图.png", { type: "image/png" }));
      const options = { bubbles: true, cancelable: true, dataTransfer };
      field.dispatchEvent(new ClipboardEvent("paste", { ...options, clipboardData: dataTransfer }));
      return ["dragover", "drop"].map((type) => !field.dispatchEvent(new DragEvent(type, options)));
    });
    expect(cancelled).toEqual([true, true]);
    await expect(page.locator(".file-tray, .drop-active")).toHaveCount(0);
    page.off("request", track);
    expect(writes).toEqual([]);
  };
  await page.goto("/");
  await button("注册").click();
  await page.getByLabel("用户名").fill("files_" + info.project.name);
  await page.getByLabel("密码").fill("browser-test-only");
  await button("注册").click();
  const input = page.getByLabel("消息", { exact: true });
  await input.fill("先保留这段话");
  await button("全部示例").click();
  await button("数据分析").click();
  await button("核对两份清单").click();
  await capture("examples");
  await page.getByLabel("编辑示例").fill("附上差异明细");
  await button("填入对话").click();
  await expect(input).toHaveValue("附上差异明细");
  await button("恢复原草稿").click();
  await expect(input).toHaveValue("先保留这段话");
  await expect(page).toHaveURL("/");
  await button("新建对话").click();
  await page.getByText("已连接").waitFor();
  await button("引用项目文件").click();
  await checkDialog("搜索项目文件");
  await button("关闭项目文件选择").click();
  const picker = page.getByLabel("选择本地文件");
  await expect(picker).toHaveCount(1);
  const video = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d")!;
    const recorder = new MediaRecorder(canvas.captureStream(15), { mimeType: "video/webm" });
    const result = new Promise<number[]>(
      (resolve) =>
        (recorder.ondataavailable = async (e) =>
          resolve(Array.from(new Uint8Array(await e.data.arrayBuffer())))),
    );
    recorder.start();
    for (let i = 0; i < 20; i++) {
      ctx.fillStyle = "rgb(20, 120, " + i * 10 + ")";
      ctx.fillRect(0, 0, 300, 150);
      ctx.fillStyle = "#49b7a6";
      ctx.beginPath();
      ctx.arc(95 + i * 4, 40, 68, 0, Math.PI * 2);
      ctx.fill();
      await new Promise((resolve) => setTimeout(resolve, 90));
    }
    recorder.stop();
    return result;
  });
  const audio = Buffer.alloc(32044, 128);
  audio.write("RIFF");
  audio.writeUInt32LE(audio.length - 8, 4);
  audio.write("WAVEfmt ", 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(8000, 24);
  audio.writeUInt32LE(8000, 28);
  audio.writeUInt16LE(1, 32);
  audio.writeUInt16LE(8, 34);
  audio.write("data", 36);
  audio.writeUInt32LE(audio.length - 44, 40);
  await page.route("**/parts/2", (route) => route.abort(), { times: 1 });
  const large = Buffer.alloc(8388609, 97);
  await picker.setInputFiles(fixture("记录.bin", large));
  await button("重试 记录.bin").click();
  await button("移除 记录.bin").waitFor();
  const privatePath = await page.getByRole("link", { name: /记录.bin/ }).getAttribute("href");
  expect((await request.get(privatePath!)).status()).toBe(401);
  await expect(button("预览 记录.bin")).toHaveCount(0);
  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: /记录.bin/ }).click();
  expect((await readFile(await (await download).path())).equals(large)).toBeTruthy();
  await button("移除 记录.bin").click();
  await picker.setInputFiles([
    fixture("简报.pdf", pdf()),
    fixture("指标.csv", '地区,数量\n"上海,市",12'),
    fixture("方案.docx", office("word/document.xml", "<document><p><t>季度方案</t></p></document>")),
    fixture(
      "统计.xlsx",
      office("xl/worksheets/sheet1.xml", "<worksheet><row><c><v>12345</v></c></row></worksheet>"),
    ),
    fixture("演示.pptx", office("ppt/slides/slide1.xml", "<slide><p><t>示例标题</t></p></slide>")),
    fixture("录音.wav", audio),
    fixture("录像.webm", Buffer.from(video)),
    fixture("危险.docx", office("word/document.xml", "<p>" + " ".repeat(3000000) + "</p>", 50)),
    fixture("图形.svg", '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    fixture(
      "图片.png",
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/w8AAgMBApWl9C8AAAAASUVORK5CYII=",
        "base64",
      ),
    ),
  ]);
  await page.getByLabel("消息").fill("请整理这些资料");
  await expect(button("发送")).toBeEnabled({ timeout: 15000 });
  await capture("composer");
  await expect(button("预览 图形.svg")).toHaveCount(0);
  const close = button("关闭预览");
  for (const [name, text] of [
    ["方案.docx", "季度方案"],
    ["统计.xlsx", "12345"],
    ["演示.pptx", "示例标题"],
    ["指标.csv", "上海,市"],
    ["危险.docx", "无法安全预览"],
  ]) {
    await button("预览 " + name).click();
    await expect(page.getByRole("dialog")).toContainText(text);
    if (name === "指标.csv") await capture("csv");
    await close.click();
  }
  await button("预览 简报.pdf").click();
  await expect
    .poll(() =>
      page
        .locator("dialog canvas")
        .evaluate((el: HTMLCanvasElement) => el.getContext("2d")!.getImageData(40, 40, 1, 1).data[1]),
    )
    .toBe(128);
  await close.click();
  await button("预览 图片.png").click();
  await expect
    .poll(() => page.locator("dialog img").evaluate((el: HTMLImageElement) => el.naturalWidth))
    .toBe(1);
  await close.click();
  for (const [name, tag] of [
    ["录音.wav", "audio"],
    ["录像.webm", "video"],
  ]) {
    const range = page.waitForResponse(
      (r) => r.url().endsWith("/content") && r.request().headers().range !== undefined && r.status() === 206,
    );
    await button("预览 " + name).click();
    const media = page.locator("dialog " + tag);
    await media.evaluate(async (el: HTMLMediaElement) => {
      await el.play();
    });
    await expect.poll(() => media.evaluate((el: HTMLMediaElement) => el.currentTime)).toBeGreaterThan(0.1);
    await media.evaluate((el: HTMLMediaElement) => {
      el.pause();
      el.currentTime = 0.8;
    });
    await expect
      .poll(() =>
        media.evaluate((el: HTMLMediaElement) => !el.seeking && Math.abs(el.currentTime - 0.8) < 0.1),
      )
      .toBe(true);
    expect((await range).url()).toContain("/api/threads/");
    await capture(tag);
    await close.click();
  }
  await button("发送").click();
  await page
    .locator("article")
    .getByLabel("预览 指标.csv")
    .getByText(/已附文件路径/)
    .waitFor();
  await page.reload();
  await page.locator("article").getByText("简报.pdf").waitFor();
  await expect(page.locator("article .file-card b")).toHaveText([
    "简报.pdf",
    "指标.csv",
    "方案.docx",
    "统计.xlsx",
    "演示.pptx",
    "录音.wav",
    "录像.webm",
    "危险.docx",
    "图形.svg",
    "图片.png",
  ]);
  await expect(page.locator("article .file-thumbnail img")).toBeVisible();
  await expect(page.locator("article .file-thumbnail video")).toHaveJSProperty("videoWidth", 300);
  await capture("history");
  await button("对话文件").click();
  await button("添加 指标.csv").click();
  await expect(button("移除 指标.csv")).toBeVisible();
  await stopTestThread(page);
  if (info.project.name === "mobile") await button("对话列表").click();
  await button("任务中心").click();
  const title = page.getByLabel("任务标题（可选）");
  await button("示例库").click();
  await checkDialog("编辑示例");
  await button("关闭示例").click();
  await title.fill("初始标题");
  const image = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#d1eee9";
    ctx.fillRect(0, 0, 300, 150);
    ctx.fillStyle = "#097e73";
    for (let i = 0; i < 5; i++) ctx.fillRect(40 + 45 * i, 104 - i * 19, 28, 25 + i * 19);
    return canvas.toDataURL().split(",")[1];
  });
  await picker.setInputFiles([
    fixture("趋势.png", Buffer.from(image, "base64")),
    fixture("录像.webm", Buffer.from(video)),
  ]);
  await button("移除 录像.webm").waitFor();
  await title.fill("交付预览");
  await page.getByLabel("任务要求").fill("整理这两份素材，分别交付原图和录像。");
  await button("示例库").click();
  await button("填入任务").click();
  await button("恢复原草稿").click();
  await expect(title).toHaveValue("交付预览");
  // The recent list precedes the form on phones. Bring both lazy thumbnails into view.
  await page.locator(".file-tray").scrollIntoViewIfNeeded();
  await expect(page.locator(".file-tray img")).toHaveJSProperty("naturalWidth", 300);
  await expect(page.locator(".file-tray video")).toHaveJSProperty("videoWidth", 300);
  await capture("task-draft");
  await button("提交任务").click();
  await page.waitForURL(/\/tasks\/[\w-]+$/);
  await expect(page.locator(".task-overview")).toContainText("交付预览");
  await page.locator(".deliverables").waitFor({ timeout: 12000 });
  await page.reload();
  const gallery = page.locator(".deliverables");
  await gallery.scrollIntoViewIfNeeded();
  await expect(gallery.locator("img")).toHaveJSProperty("naturalWidth", 300);
  await expect(gallery.locator("video")).toHaveJSProperty("videoWidth", 300);
  await capture("task-media");
  await button("预览 交付-趋势.png").click();
  await expect(page.locator("dialog img")).toHaveJSProperty("naturalWidth", 300);
  await close.click();
  await button("预览 交付-录像.webm").click();
  await expect(page.locator("dialog video")).toHaveJSProperty("videoWidth", 300);
  await close.click();
  const link = await gallery.getByRole("link", { name: "交付-趋势.png" }).getAttribute("href");
  expect((await request.get(link!)).status()).toBe(401);
});
