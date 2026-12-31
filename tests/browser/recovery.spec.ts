import { expect, test } from "@playwright/test";
import { startServer } from "./server.mjs";

const prompt = "VELA_RETRY_AUDIT\nbatch,count\nS-16,9";
for (const task of [false, true]) {
  test(
    (task ? "task with competing retry" : "chat graph retry") + " rejoins only blocked work",
    async ({ page }, info) => {
      test.setTimeout(90000);
      const server = await startServer("", true);
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const capture = async (state: string) => {
        expect(
          await page.evaluate(() =>
            [
              document.documentElement,
              ...Array.from(
                document.querySelectorAll(
                  ".dag,.dag-detail,.timeline,.node-inspection,.run-modal,.task-overview",
                ),
              ),
            ]
              .filter((el) => el.scrollWidth > el.clientWidth + 1)
              .map((el) => el.className),
          ),
        ).toEqual([]);
        await page.screenshot({ path: ".data/web/recovery-" + info.project.name + "-" + state + ".png" });
      };
      try {
        await page.goto((await server.ready).href);
        await page.getByText("注册", { exact: true }).click();
        await page.getByLabel("用户名").fill("recovery");
        await page.getByLabel("密码").fill("browser-test-only");
        await page.getByText("注册", { exact: true }).click();
        await page.getByLabel("消息", { exact: true }).waitFor();
        if (task) {
          if (info.project.name === "mobile") await button("对话列表").click();
          await button("任务中心").click();
          await page.getByLabel("任务要求").fill(prompt);
          await button("提交任务").click();
        } else {
          await page.getByLabel("消息", { exact: true }).fill(prompt);
          await button("发送").click();
        }
        const dag = page.locator(".dag");
        const bank = dag.getByRole("button", { name: /Bank/ });
        const detail = dag.locator(".dag-detail");
        await bank.click({ timeout: 15000 });
        await expect(detail).toContainText("本轮原始消息");
        await button("确认执行").click();
        await expect(bank).toContainText("失败", { timeout: 30000 });
        await expect(detail).toContainText("内部错误");
        await expect(detail.getByText("重试子任务")).toBeVisible({ timeout: 30000 });
        if (task) await expect(page.locator(".task-overview")).toContainText("已跳过");
        await dag.getByRole("button", { name: /Auditor/ }).click();
        await expect(detail).toContainText(/未执行.*Bank.*失败/);
        await expect(detail.getByText("重试子任务")).toHaveCount(0);
        await detail.scrollIntoViewIfNeeded();
        await capture(task ? "task-skipped" : "chat-skipped");
        const base = "/api/threads/" + page.url().split("/").at(-1);
        const plan = () =>
          page.evaluate(async (path) => (await (await fetch(path + "/dags")).json()).dags[0], base);
        const before = await plan();
        const graph = page.getByRole("dialog", { name: "运行图" });
        const inspector = graph.getByRole("region", { name: "节点详情" });
        if (task) {
          await bank.click();
          // A second owner tab wins between the fresh read and POST. Both requests go to the Worker.
          await page.route(
            "**/dags/retry",
            async (route) => {
              const request = route.request();
              const other = await page.evaluate(
                async ({ url, body }) =>
                  (
                    await fetch(url, {
                      headers: { "Content-Type": "application/json", "Idempotency-Key": "other-tab" },
                      method: "POST",
                      body,
                    })
                  ).status,
                { url: request.url(), body: request.postData() },
              );
              expect(other).toBe(200);
              await route.continue();
            },
            { times: 1 },
          );
        } else {
          await button("查看任务 1 的运行图").click();
          await graph.getByRole("button", { name: "适应画布" }).click();
          await graph.getByRole("button", { name: /执行任务.*Bank.*失败/ }).click();
          await expect(inspector).toContainText("内部错误");
          await expect(inspector).toContainText("本轮原始消息");
        }
        const scope = task ? detail : inspector;
        await scope.getByText("重试子任务").click();
        await expect(scope).toContainText(/重试.*Bank.*Auditor.*额度.*副作用/);
        await scope.getByText("暂不重试").click();
        expect((await plan()).run).toBe(1);
        await scope.getByText("重试子任务").click();
        await scope.getByText("确认重试").scrollIntoViewIfNeeded();
        await capture(task ? "task-confirm" : "graph-confirm");
        const response = page.waitForResponse(
          (r) => r.url().endsWith("/dags/retry") && r.request().headers()["idempotency-key"] !== "other-tab",
        );
        await scope.getByText("确认重试").click();
        const result = await response;
        expect(result.status()).toBe(task ? 409 : 200);
        expect(result.request().postDataJSON()).toEqual({
          turnId: before.turnId,
          version: 1,
          digest: before.digest,
          nodeId: "Bank",
          attempt: 1,
        });
        if (task) await expect(page.getByText(/计划状态已变化/).first()).toBeVisible();
        else {
          await expect(inspector).toContainText("历史", { timeout: 15000 });
          await expect(inspector.getByText("重试子任务")).toHaveCount(0);
          await button("关闭运行图").click();
        }
        await expect.poll(async () => (await plan()).status, { timeout: 30000 }).toBe("completed");
        const after = await plan();
        expect(after.run).toBe(2);
        expect(after.nodes.map((n: { status: string; attempt: number }) => [n.status, n.attempt])).toEqual([
          ["succeeded", 2],
          ["succeeded", 1],
          ["succeeded", 2],
        ]);
        await page.reload();
        await bank.click();
        await expect(page.getByText("历史回复", { exact: true })).toBeVisible();
        await expect(page.getByText("本次回复", { exact: true })).toBeVisible();
        await expect(detail).toContainText("第 1 次 · 失败");
        await expect(detail).toContainText("第 2 次 · 已完成");
        await expect(detail.getByRole("link")).toHaveAttribute("href", /\/artifacts\/0\?attempt=2$/);
        await detail.scrollIntoViewIfNeeded();
        await capture(task ? "task-recovered" : "chat-recovered");
        await button("查看任务 1 的运行图").click();
        await graph.getByRole("button", { name: "适应画布" }).click();
        await expect(graph.getByRole("button", { name: /执行任务.*Checker/ })).toHaveCount(1);
        await expect(graph.getByRole("button", { name: /主任务.*汇总任务结果/ })).toHaveCount(2);
        await graph.getByRole("button", { name: /执行任务.*Bank.*失败/ }).click();
        await expect(inspector).toContainText("历史");
        await expect(inspector.getByRole("link")).toHaveCount(0);
        await graph.getByRole("button", { name: /执行任务.*Bank.*已完成/ }).click();
        await expect(inspector.getByRole("link")).toHaveAttribute("href", /\?attempt=2$/);
        await capture(task ? "task-graph" : "chat-graph");
      } finally {
        await server.dispose();
      }
    },
  );
}
