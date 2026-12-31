import { stopTestThread } from "./stop-thread";
import { expect, test } from "@playwright/test";

test("home, first send, inert Markdown, navigation and responsive workspace", async ({ page }, info) => {
  test.setTimeout(60000);
  page.setDefaultTimeout(9000);
  const mobile = info.project.name === "mobile";
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const input = page.getByLabel("消息", { exact: true });
  let threads = 0,
    sends = 0,
    sockets = 0,
    external = 0;
  page.on("websocket", () => sockets++);
  page.on("request", (request) => {
    if (request.url().includes("blocked.invalid")) external++;
    if (request.method() !== "POST") return;
    if (request.url().endsWith("/api/threads")) threads++;
    if (request.url().endsWith("/turns")) sends++;
  });
  const capture = async (name: string) => {
    const overflow = await page.evaluate(() =>
      [
        document.documentElement,
        ...Array.from(
          document.querySelectorAll(
            ".run-workspace,.timeline,.dock,.stage,.heading,.run-panel,.run-drawer,.run-progress,.progress-content,.examples,.project",
          ),
        ),
      ]
        .filter((el) => el.scrollWidth > el.clientWidth + 1)
        .map((el) => [el.className, el.scrollWidth, el.clientWidth]),
    );
    expect(overflow).toEqual([]);
    await page.screenshot({ path: ".data/web/shell-" + info.project.name + "-" + name + ".png" });
  };
  await page.goto("/");
  await button("注册").click();
  await page.getByLabel("用户名").fill("shell_" + info.project.name);
  await page.getByLabel("密码").fill("browser-test-only");
  await button("注册").click();
  await expect(input).toBeVisible();
  await capture("home");
  await button("试试检查代码 · 填入示例").click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(/边界条件/);
  expect([threads, sends, sockets]).toEqual([0, 0, 0]);
  const title = "整理上线检查清单，列出验证步骤";
  await input.fill(title);
  await input.press("Enter");
  await expect(page.locator("header strong")).toHaveText(title);
  await page.getByRole("cell", { name: "回归测试" }).waitFor();
  await expect(page.locator(".response img,.response a,.response script")).toHaveCount(0);
  expect([threads, sends, sockets, external]).toEqual([1, 1, 1, 0]);
  await input.fill("待补充事项");
  await capture("chat");
  await expect(page.getByText("无法追加时转为排队")).toBeInViewport();
  if (mobile) {
    await page.locator(".timeline").evaluate((el) => (el.scrollTop = 0));
    await button("回到最新").click();
    await expect(button("回到最新")).toHaveCount(0);
  }
  await button("对话列表").click();
  if (mobile) {
    await page.keyboard.press("Escape");
    await expect(button("对话列表")).toBeFocused();
  }
  await button("对话列表").click();
  const search = page.getByRole("searchbox", { name: "搜索对话" });
  await search.fill("找不到");
  await expect(page.getByText("没有匹配的对话")).toBeVisible();
  await search.fill("上线");
  await page
    .getByRole("navigation")
    .getByRole("button", { name: /整理上线/ })
    .click();
  if (mobile) {
    await button("打开执行进度").click();
    await expect(page.getByRole("dialog", { name: "工作区" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(button("打开执行进度")).toBeFocused();
  } else {
    const divider = page.getByRole("separator", { name: "调整工作区宽度" });
    await divider.press("ArrowLeft");
    await expect(divider).toHaveAttribute("aria-valuenow", "346");
    const box = (await divider.boundingBox())!;
    await page.mouse.move(box.x + 4, box.y + 20);
    await page.mouse.down();
    await page.mouse.move(box.x - 36, box.y + 20);
    await page.mouse.up();
    await expect(divider).toHaveAttribute("aria-valuenow", "386");
    await button("专注模式").click();
    await expect(divider).toBeHidden();
    await expect(search).toBeHidden();
    await button("退出专注模式").click();
    await expect(divider).toBeVisible();
    await button("收起执行进度").click();
    await expect(divider).toBeHidden();
    await button("打开执行进度").click();
    await page.getByRole("tab", { name: "进度" }).press("ArrowRight");
    await expect(page.getByRole("tab", { name: "文件" })).toBeFocused();
    await page.getByRole("tab", { name: "进度" }).click();
    await input.fill("长内容".repeat(1200));
    for (const [width, height] of [
      [320, 640],
      [390, 844],
      [768, 1024],
      [844, 390],
      [1024, 760],
      [1366, 860],
      [1440, 900],
    ]) {
      await page.setViewportSize({ width, height });
      await expect(input).toBeVisible();
      await expect(page.getByText("无法追加时转为排队")).toBeInViewport();
      await expect(button("发送")).toBeInViewport({ ratio: 1 });
      await capture(String(width));
      if (width <= 960) {
        await button("打开执行进度").click();
        await capture(width + "-sheet");
        await page.keyboard.press("Escape");
      }
    }
    await expect(divider).toHaveAttribute("aria-valuenow", "386");
    await expect(input).toHaveValue("长内容".repeat(1200));
    await input.fill("待补充事项");
  }
  await expect(input).toHaveValue("待补充事项");
  expect([threads, sends, sockets, external]).toEqual([1, 1, 1, 0]);
  expect(
    await page.evaluate(() => Object.values({ ...localStorage, ...sessionStorage }).join("")),
  ).not.toMatch(/待补充|检查清单/);
  await stopTestThread(page);
  await page.goto("/");
  await input.fill("带有附件的新请求");
  await input.evaluate((el) => {
    const data = new DataTransfer();
    data.items.add(new File(["item"], "清单.txt", { type: "text/plain" }));
    data.items.add(new File(["notes"], "备注.txt", { type: "text/plain" }));
    el.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
  });
  await button("移除 清单.txt").waitFor();
  await button("移除 备注.txt").waitFor();
  await expect(input).toHaveValue("带有附件的新请求");
  expect([threads, sends]).toEqual([2, 1]);
  await button("发送").click();
  await page.locator("article").getByText("清单.txt").waitFor();
  await page.locator("article").getByText("备注.txt").waitFor();
  expect([threads, sends]).toEqual([2, 2]);
  if (!mobile)
    await expect(page.getByRole("separator", { name: "调整工作区宽度" })).toHaveAttribute(
      "aria-valuenow",
      "386",
    );
  await stopTestThread(page);
});
