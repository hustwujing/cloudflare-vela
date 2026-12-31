import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";

test("review, revise, confirm, inspect, reject and stop a group", async ({ page, browser }, info) => {
  test.setTimeout(90000);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const register = async (tab: typeof page, prefix: string) => {
    await tab.goto("/");
    await tab.getByText("注册", { exact: true }).click();
    await tab.getByLabel("用户名").fill(prefix + info.project.name);
    await tab.getByLabel("密码").fill("browser-test-only");
    await tab.getByText("注册", { exact: true }).click();
    await tab.getByText("模拟模型").waitFor();
  };
  const input = page.getByLabel("消息");
  const propose = async () => {
    await input.fill("VELA_CANARY_DAG");
    await button("发送").click();
    await button("确认执行").waitFor({ timeout: 15000 });
  };
  const capture = async (state: string) => {
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <= innerWidth &&
          Array.from(document.querySelectorAll(".timeline,.dag")).every(
            (el) => el.scrollWidth <= el.clientWidth,
          ),
      ),
    ).toBe(true);
    await page.screenshot({ path: ".data/web/dag-" + info.project.name + "-" + state + ".png" });
  };
  await register(page, "dag_");
  await button("新建对话").click();
  await page.getByRole("button", { name: /试试多 Agent 协作/ }).click();
  await expect(input).toHaveValue("VELA_CANARY_DAG");
  await button("发送").click();
  await button("确认执行").waitFor({ timeout: 15000 });
  await page.reload();
  await button("确认执行").waitFor();
  await expect(page.locator(".dag-lines path")).toHaveCount(2);
  await capture("review");
  const path = new URL(page.url()).pathname;
  const other = await browser.newPage();
  try {
    await register(other, "foreign_");
    await other.goto(path);
    await expect(other.getByText("未找到对话")).toBeVisible();
    expect(await other.evaluate(async () => (await fetch("/api" + location.pathname + "/dags")).status)).toBe(
      404,
    );
  } finally {
    await other.close();
  }
  const first = await page.evaluate(
    async () => (await (await fetch("/api" + location.pathname + "/dags")).json()).dags[0],
  );
  await button("提出修改").click();
  await input.fill("请补充总结");
  await input.press("Enter");
  await page.getByText("调整后的资料对比", { exact: true }).waitFor();
  await expect(button("确认执行")).toHaveCount(1);
  await expect(page.locator("article")).toHaveCount(1);
  const stale = await page.evaluate(
    async (first) =>
      (
        await fetch("/api" + location.pathname + "/dags/confirm", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": "stale-test" },
          body: JSON.stringify({ turnId: first.turnId, version: 1, digest: first.digest }),
        })
      ).status,
    first,
  );
  expect(stale).toBe(409);
  await page.getByText(/历史计划 V1/).click();
  await expect(page.getByText("修改意见 · 请补充总结")).toBeVisible();
  await expect(button("确认执行")).toHaveCount(1);
  await page.getByText(/历史计划 V1/).click();
  await button("确认执行").click();
  await page.getByText(/已汇总子任务结果/).waitFor({ timeout: 30000 });
  await page.reload();
  await button("查看任务 1 的运行图").click();
  const graph = page.getByRole("dialog", { name: "运行图" });
  await graph.getByRole("button", { name: "适应画布" }).click();
  await expect(graph.getByRole("button", { name: /执行任务.*V1.*收集甲/ })).toBeVisible();
  await graph.getByRole("button", { name: /执行任务.*V2.*收集甲/ }).click();
  await expect(graph.getByRole("link", { name: "hello.txt" })).toBeVisible();
  await button("关闭运行图").click();
  await page.getByRole("region", { name: "协作计划 V2" }).getByRole("button", { name: /收集甲/ }).click();
  await expect(page.getByText("子任务已完成")).toBeVisible();
  await expect(page.getByText(/写入文件/)).toBeVisible();
  const file = page.getByRole("link", { name: /hello.txt/ });
  await file.scrollIntoViewIfNeeded();
  await capture("detail");
  await button("预览 hello.txt").click();
  await expect(page.getByRole("dialog").locator("pre")).toHaveText("hello");
  await button("关闭预览").click();
  const download = page.waitForEvent("download");
  await file.click();
  expect(await readFile(await (await download).path(), "utf8")).toBe("hello");
  await propose();
  await input.fill("下一个任务的草稿");
  const last = page.locator("article").last();
  const decisions = last.locator(".dag-actions");
  await expect(decisions).toContainText("不再调用模型");
  await expect(decisions).toContainText("新计划需确认");
  await button("重新规划").click();
  await expect(last).toContainText("重新规划资料对比", { timeout: 15000 });
  await expect(last.getByRole("region", { name: "协作计划 V2" })).toContainText("待确认");
  await expect(button("确认执行")).toHaveCount(1);
  await expect(input).toHaveValue("下一个任务的草稿");
  await button("拒绝计划").click();
  await expect(page.locator("article").last()).toContainText("已拒绝", { timeout: 15000 });
  await expect(input).toHaveValue("下一个任务的草稿");
  await button("查看任务 2 的运行图").click();
  await graph.getByRole("button", { name: "适应画布" }).click();
  await expect(graph.getByRole("button", { name: /主任务.*重新规划/ })).toHaveCount(1);
  await expect(graph.getByRole("button", { name: /计划确认.*已拒绝/ })).toHaveCount(1);
  await expect(graph.getByRole("button", { name: /主任务.*重新考虑/ })).toHaveCount(0);
  await button("关闭运行图").click();
  await propose();
  await button("直接回答").click();
  await expect(last).toContainText("直接回答。", { timeout: 15000 });
  await button("查看任务 3 的运行图").click();
  await expect(graph.getByRole("button", { name: /主任务.*直接回答/ })).toHaveCount(1);
  await expect(graph.getByRole("button", { name: /执行任务.*已跳过/ })).toHaveCount(3);
  await button("关闭运行图").click();
  await propose();
  await page.locator("article").last().getByRole("button", { name: "停止本组", exact: true }).click();
  await expect(page.locator("article").last()).toContainText("已停止", { timeout: 15000 });
});
