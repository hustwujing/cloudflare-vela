import { expect, test } from "@playwright/test";
import { startServer } from "./server.mjs";

for (const task of [false, true]) {
  test(
    (task ? "task" : "chat") + " inspects grants and verified repair through the Worker",
    async ({ page }, info) => {
      test.setTimeout(75000);
      const mobile = info.project.name === "mobile";
      if (task && mobile) await page.setViewportSize({ width: 360, height: 800 });
      const server = await startServer("", true);
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const capture = async (name: string) => {
        expect(
          await page.evaluate(() =>
            [
              document.documentElement,
              ...Array.from(
                document.querySelectorAll<HTMLElement>(
                  ".timeline,.dag,.dag-row button,.dag-detail,.dag-actions,.task-overview,.node-contract,.node-inspection,.graph-tools,.graph-bottom,.graph-role span",
                ),
              ),
            ]
              .filter((el) => el.scrollWidth > el.clientWidth + 1)
              .map((el) => el.className),
          ),
        ).toEqual([]);
        await page.screenshot({
          path: ".data/web/contract-" + (task ? "task-" : "chat-") + info.project.name + "-" + name + ".png",
        });
      };
      try {
        await page.goto((await server.ready).href);
        await page.getByText("注册", { exact: true }).click();
        await page.getByLabel("用户名").fill("delivery");
        await page.getByLabel("密码").fill("browser-test-only");
        await page.getByText("注册", { exact: true }).click();
        await page.getByLabel("消息", { exact: true }).waitFor();
        if (task) {
          if (mobile) await button("对话列表").click();
          await button("任务中心").click();
          await page.getByLabel("任务要求").fill("VELA_DELIVERY");
          await button("提交任务").click();
        } else {
          await page.getByLabel("消息", { exact: true }).fill("VELA_DELIVERY");
          await button("发送").click();
        }
        const dag = page.getByRole("region", { name: "协作计划 V1" });
        await expect(dag).toContainText("交付校验", { timeout: 15000 });
        await dag.locator(".dag-actions").scrollIntoViewIfNeeded();
        await capture("decisions");
        const multiline = await dag
          .locator(".dag-actions small")
          .evaluateAll((items) =>
            items
              .filter((el) => el.clientHeight > Math.ceil(parseFloat(getComputedStyle(el).lineHeight)))
              .map((el) => el.textContent),
          );
        expect(multiline).toEqual([]);
        await dag.getByRole("button", { name: /汇总/ }).click();
        const detail = dag.locator(".dag-detail");
        await expect(detail).toContainText("upstream:build");
        await expect(detail).toContainText("upstream:other");
        await expect(detail).toContainText("write_output");
        await expect(detail).toContainText("hello.txt");
        await expect(detail).toContainText("必需");
        await expect(detail).toContainText("2,000,000");
        await detail.scrollIntoViewIfNeeded();
        await capture("scope");
        await dag.getByRole("button", { name: /整理甲组/ }).click();
        await expect(detail).toContainText("无额外材料");
        await button("确认执行").click();
        await expect(page.locator("article")).toContainText("已汇总子任务结果", { timeout: 30000 });
        await page.reload();
        await dag.getByRole("button", { name: /整理甲组/ }).click();
        await expect(detail).toContainText("第 2 次");
        await expect(detail).toContainText("自动纠正");
        await expect(detail).toContainText("交付校验通过");
        await expect(detail.getByRole("link", { name: "hello.txt" })).toHaveAttribute("href", /\?attempt=2$/);
        const history = detail.getByRole("button", { name: /历史.*第 1 次/ });
        await history.click();
        await expect(detail).toContainText("缺少必需文件");
        await expect(detail).not.toContainText("仅有文字声明");
        await history.scrollIntoViewIfNeeded();
        await capture("repair");
        if (task) await expect(page.locator(".task-overview")).toContainText("自动纠正");
        await button(task ? "运行图" : "查看任务 1 的运行图").click();
        const graph = page.getByRole("dialog", { name: "运行图" });
        await button("适应画布").click();
        const infoPane = graph.getByRole("region", { name: "节点详情" });
        await graph.getByRole("button", { name: /历史.*整理甲组.*失败/ }).click();
        await expect(infoPane).toContainText("执行成功，交付校验失败");
        await expect(infoPane).toContainText("缺少必需文件");
        await expect(infoPane.getByRole("link")).toHaveCount(0);
        await expect(infoPane.locator(".event-line > strong").first()).toHaveCSS(
          "color",
          await infoPane
            .locator("p.event-warning")
            .first()
            .evaluate((el) => getComputedStyle(el).color),
        );
        await graph.getByRole("button", { name: "定位所选节点" }).click();
        await capture("failure");
        await button("适应画布").click();
        await graph.getByRole("button", { name: /第 2 次.*整理甲组.*已完成/ }).click();
        await expect(infoPane).toContainText("交付校验通过");
        await expect(infoPane).toContainText("自动纠正");
        await expect(infoPane).toContainText("write_output");
        await expect(infoPane.getByRole("link")).toHaveAttribute("href", /\?attempt=2$/);
        await graph.getByRole("button", { name: "定位所选节点" }).click();
        await capture("verified");
      } finally {
        await server.dispose();
      }
    },
  );
}
