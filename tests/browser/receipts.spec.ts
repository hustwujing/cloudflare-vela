import { randomBytes } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { startServer } from "./server.mjs";
import type { ExecutionView } from "../../src/contracts/execution";

test("confirmed workflows expose concurrent permits, node activities and settled rounds", async ({
  page,
  browser,
}, info) => {
  test.setTimeout(90000);
  const accessCode = randomBytes(24).toString("hex");
  const server = await startServer(accessCode);
  try {
    const mobile = info.project.name === "mobile";
    if (!mobile) await page.setViewportSize({ width: 1728, height: 960 });
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const register = async (tab: Page, name: string) => {
      await tab.goto((await server.ready).href);
      await tab.getByLabel("测试访问码").fill(accessCode);
      await tab.getByRole("button", { name: "进入" }).click();
      await tab.getByText("注册", { exact: true }).click();
      await tab.getByLabel("用户名").fill(name);
      await tab.getByLabel("密码").fill("browser-test-only");
      await tab.getByText("注册", { exact: true }).click();
      await expect(tab.getByLabel("消息", { exact: true })).toBeVisible();
    };

    await register(page, "studio");
    if (mobile) await button("对话列表").click();
    await button("退出登录").click();
    await page.getByLabel("用户名").fill("studio");
    await page.getByLabel("密码").fill("browser-test-only");
    await button("登录").click();

    const initial = page.waitForResponse(/\/turns\/[^/]+\/execution$/);
    await page.getByLabel("消息", { exact: true }).fill("检查发布准备情况，分别核对测试和文档，再汇总建议。");
    await button("发送").click();
    const url = (await initial).url();
    const read = async (target = url): Promise<ExecutionView> => {
      return page.evaluate(async (url) => {
        const response = await fetch(url);
        if (!response.ok || response.headers.get("cache-control") !== "no-store")
          throw Error("execution_read_failed");
        return response.json();
      }, target);
    };
    await expect(button("确认执行")).toBeVisible({ timeout: 12000 });
    const proposed = await read();
    expect(proposed.rounds.map((r) => r.action)).toEqual(["list_files", "prepare_dag"]);
    expect(proposed.versions[0].status).toBe("awaiting_confirmation");

    await button("确认执行").click();
    const pane = page.getByRole("region", { name: "执行进度" });
    if (mobile) await button("打开执行进度").click();
    const capture = async (name: string) => {
      await page.screenshot({ path: ".data/web/receipts-" + info.project.name + "-" + name + ".png" });
    };
    // The first list_files requests can overlap too. Wait for both tool continuations.
    await expect(pane.locator(".run-call")).toHaveCount(6, { timeout: 20000 });
    await expect(pane.locator(".run-call").filter({ hasText: "等待模型响应" })).toHaveCount(2);
    const live = await read();
    const pending = live.rounds.filter((r) => r.status === "running");
    expect(pending.map((r) => r.nodeId).sort()).toEqual(["docs", "tests"]);
    expect(live.usage.pending).toBeGreaterThan(0);
    expect(live.nodes.find((n) => n.nodeId === "report")?.state).toBe("pending");
    for (const round of pending) {
      expect(round).toMatchObject({ settlement: "pending", endedAt: null, ordinary: null, output: null });
      expect(round.heldTokens).toBeGreaterThan(0);
    }
    await capture("timeline");
    if (mobile) await button("关闭执行进度").click();

    await button("运行图").click();
    const graph = page.getByRole("dialog", { name: "运行图" });
    const details = graph.getByRole("region", { name: "节点详情" });
    const node = (name: string) => graph.getByRole("button", { name: new RegExp("执行任务.*" + name) });
    await button("适应画布").click();
    await node("核对测试记录").click();
    await expect(details).toContainText("等待模型响应");
    await expect(details.locator(".run-call")).toHaveCount(2);
    if (mobile) await button("定位所选节点").click();
    await capture("live");

    await (await server.getR2Bucket("FILES")).put("test/release", "ok");
    await expect(details.locator(".run-call").filter({ hasText: "响应完成" })).toHaveCount(2, {
      timeout: 10000,
    });
    await expect(graph.getByRole("button", { name: /全部调用.*10 轮/ })).toBeVisible({ timeout: 30000 });
    await expect.poll(async () => (await read()).versions[0].status, { timeout: 10000 }).toBe("completed");
    const settled = await read();
    expect(settled.usage).toMatchObject({ requests: 10, pending: 0, consumed: 3555 });
    expect(settled.truncated).toBe(false);
    expect(settled.rounds).toHaveLength(10);
    expect(new Set(settled.rounds.map((r) => r.id)).size).toBe(10);
    for (const [i, r] of settled.rounds.entries()) {
      expect(r).toMatchObject({
        index: i + 1,
        transport: "native",
        status: "completed",
        settlement: "verified",
        adapter: "accepted",
        heldTokens: 0,
        endedAt: expect.any(Number),
      });
      expect(r.endedAt!).toBeGreaterThanOrEqual(r.startedAt);
    }
    for (const { id, startedAt, segmentId } of pending) {
      expect(settled.rounds.find((r) => r.id === id)).toMatchObject({
        startedAt,
        segmentId,
        action: "message",
      });
    }
    const report = settled.nodes.find((n) => n.nodeId === "report")!;
    for (const id of ["tests", "docs", "report"]) {
      const worker = settled.nodes.find((n) => n.nodeId === id)!;
      const calls = settled.rounds.filter((r) => r.segmentId === worker.id);
      expect(calls).toMatchObject([
        { nodeId: id, action: "list_files" },
        { nodeId: id, action: "message" },
      ]);
      expect(worker.activities).toMatchObject([{ label: "Listing files", status: "completed" }]);
      if (worker !== report) {
        expect(settled.edges).toContainEqual({ kind: "dependency", from: worker.id, to: report.id });
        expect(report.startedAt!).toBeGreaterThanOrEqual(worker.endedAt!);
      }
    }
    const summary = settled.nodes.find((n) => n.mode === "summary")!;
    expect(settled.rounds.slice(-2)).toMatchObject([
      { segmentId: summary.id, action: "get_dag_results" },
      { segmentId: summary.id, action: "message", continuation: "get_dag_results" },
    ]);
    expect(JSON.stringify(settled)).not.toMatch(
      /检查发布准备情况|vela-input|暂缓发布|call_id|Bearer|browser-test/,
    );

    await page.reload();
    await button("查看任务 1 的运行图").click();
    await button("适应画布").click();
    await expect(graph.locator(".graph-lines [data-kind=dependency]")).toHaveCount(2);
    await node("检查发布文档").click();
    const docs = settled.rounds.filter((r) => r.nodeId === "docs");
    await expect(details.locator(".run-call")).toHaveCount(2);
    for (const r of docs) await expect(details).toContainText("第 " + r.index + " 轮");
    await expect(details.locator(".run-event")).toContainText("列出文件");
    if (mobile) await button("定位所选节点").click();
    await capture("settled");
    await graph.getByRole("button", { name: /全部调用.*10 轮/ }).click();
    const all = graph.getByRole("region", { name: "全部调用" });
    await expect(all.locator(".run-call")).toHaveCount(10);
    await all.locator(".run-call summary").first().click();
    await expect(all.locator("details[open]")).toContainText("读取协作结果后续调用");
    await expect(all.locator("details[open]")).toContainText("原始 368 · 加权 368 Token");
    await button("关闭运行图").click();

    const followup = page.waitForResponse(
      (r) => r.url() !== url && /\/turns\/[^/]+\/execution$/.test(r.url()),
    );
    await page.getByLabel("消息", { exact: true }).fill("还缺哪些材料？");
    await button("发送").click();
    const second = (await followup).url();
    await expect(page.getByText("缺少测试记录和回滚说明。", { exact: true })).toBeVisible({ timeout: 15000 });
    expect((await read(second)).rounds.map((r) => r.action)).toEqual(["list_files", "message"]);
    expect((await read()).rounds).toEqual(settled.rounds);

    const result = new URL(report.resultUrl!, url).href;
    expect(await page.evaluate(async (endpoint) => (await fetch(endpoint)).status, result)).toBe(200);
    const other = await browser.newPage();
    try {
      await register(other, "visitor");
      for (const endpoint of [url, second, result]) {
        expect(await other.evaluate(async (endpoint) => (await fetch(endpoint)).status, endpoint)).toBe(404);
      }
      await other.goto(page.url());
      await expect(other.getByText("未找到对话")).toBeVisible();
      await expect(other.getByText("发布前检查")).toHaveCount(0);
    } finally {
      await other.close();
    }
  } finally {
    await server.dispose();
  }
});
