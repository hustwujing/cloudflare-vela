import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
test("assets respect cache and route priority", async ({ request }) => {
  const html = await request.get("/threads/example");
  expect(html.headers()["cache-control"]).toBe("no-store");
  const src = (await html.text()).match(/src="([^"]+\.js)"/)![1];
  expect((await request.get(src)).headers()["cache-control"]).toBe("public, max-age=31536000, immutable");
  for (const path of ["/api/missing", "/internal/missing", "/health"]) {
    const r = await request.get(path);
    expect(r.status()).toBe(path === "/health" ? 200 : 404);
    expect(r.headers()["cache-control"]).toBe("no-store");
    expect(r.headers()["content-type"]).toContain("application/json");
  }
});
test("register, stream, reconnect, download, cancel and switch accounts in two tabs", async ({
  page,
  context,
}, info) => {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.goto("/");
  await button("注册").click();
  await page.getByLabel("用户名").fill("demo_" + info.project.name);
  await page.getByLabel("密码").fill("browser-test-only");
  await button("注册").click();
  await page.getByText("模拟模型").waitFor();
  await page.getByText("gpt-6.3-astra").waitFor();
  await page.addInitScript(() => {
    window.WebSocket = class extends WebSocket {
      constructor(url: string | URL) {
        super(url);
        window.addEventListener("disconnect-test", () => this.close(), { once: true });
      }
    };
  });
  await button("新建对话").click();
  await page.getByText("已连接").waitFor();
  await page.reload();
  await page.getByText("已连接").waitFor();
  await page.getByText("模拟测试指令").click();
  await page.getByText("VELA_CANARY_FILE").click();
  await button("发送").click();
  await expect(page.getByText("已收到模拟任务", { exact: true })).toBeVisible({ timeout: 10000 });
  const next = page.waitForEvent("websocket");
  await page.evaluate(() => window.dispatchEvent(new Event("disconnect-test")));
  await next;
  await expect(page.getByText("已收到模拟任务，已生成 hello.txt", { exact: true })).toBeVisible({
    timeout: 10000,
  });
  await page.getByText("模型用量", { exact: true }).click();
  await expect(page.getByText(/剩余 2,000,000/)).toBeVisible();
  await expect(page.getByText(/缓存读取 0/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await page.getByText("模型用量", { exact: true }).click();
  await button("预览 hello.txt").click();
  await expect(page.getByRole("dialog").locator("pre")).toHaveText("hello");
  await button("关闭预览").click();
  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: "hello.txt" }).click();
  expect(await readFile(await (await download).path(), "utf8")).toBe("hello");
  await page.getByText("VELA_CANARY_SLOW").click();
  await button("发送").click();
  await expect(page.getByText("执行中")).toBeVisible({ timeout: 10000 });
  await button("停止").click();
  await expect(page.locator("article").getByText("已停止")).toBeVisible({ timeout: 10000 });
  await page.getByText("模拟测试指令").click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await page.screenshot({ path: ".data/web/" + info.project.name + ".png" });
  if (info.project.name === "mobile") await button("对话列表").click();
  await button("退出登录").click();
  await page.getByLabel("用户名").fill("demo_" + info.project.name);
  await page.getByLabel("密码").fill("browser-test-only");
  await button("登录").click();
  if (info.project.name === "mobile") await button("对话列表").click();
  await page
    .getByRole("navigation")
    .getByRole("button", { name: /VELA_CANARY_FILE/ })
    .click();
  await expect(page.getByRole("link", { name: "hello.txt" })).toBeVisible();
  await page.getByText("已连接").waitFor();
  const register = async (name: string) => {
    await page.getByText("注册", { exact: true }).click();
    await page.getByLabel("用户名").fill(name);
    await page.getByLabel("密码").fill("browser-test-only");
    await page.getByText("注册", { exact: true }).click();
    await page.getByText("模拟模型").waitFor();
  };
  const other = await context.newPage();
  const ws = other.waitForEvent("websocket");
  await other.goto(page.url());
  await other.getByText("已连接").waitFor();
  await other.getByLabel("消息").fill("private draft");
  const socket = await ws;
  if (info.project.name === "mobile") await page.getByLabel("对话列表").click();
  await page.getByLabel("退出登录").click();
  await expect(other.getByLabel("密码")).toBeVisible();
  await expect.poll(() => socket.isClosed()).toBeTruthy();
  const name = "second_" + info.project.name;
  await register(name);
  await expect(other.getByText("今天想完成什么？")).toBeVisible();
  if (info.project.name === "mobile") await other.getByLabel("对话列表").click();
  await expect(other.getByText(name)).toBeVisible();
  await expect(other.getByText("暂无对话")).toBeVisible();
});
