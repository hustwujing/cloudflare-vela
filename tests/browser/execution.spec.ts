/// <reference lib="dom.asynciterable" />
import { test, expect } from "@playwright/test";
import { branching, historicalUsage, plan, single, snapshot } from "../../web/test/execution-fixture";

test("live progress, history and graph navigation with deterministic public receipts", async ({
  page,
}, info) => {
  test.setTimeout(50000);
  const mobile = info.project.name === "mobile";
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const capture = async (name: string) => {
    expect(
      await page.evaluate(() =>
        [
          document.documentElement,
          ...Array.from(
            document.querySelectorAll(
              ".run-panel,.run-progress,dialog,.run-chat,.graph-tools,.node-inspection",
            ),
          ),
        ].every((el) => el.scrollWidth <= el.clientWidth + 1),
      ),
    ).toBe(true);
    await page.screenshot({ path: ".data/web/run-" + info.project.name + "-" + name + ".png" });
  };
  const thread = {
    threadId: "abc",
    title: "城市夜跑活动上线准备",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    activeTurnId: "two",
  };
  let step = 2;
  let reviewing = true;
  let legacy = false;
  const messages = [
    {
      turnId: "one",
      role: "user",
      generation: 1,
      status: "succeeded",
      text: "准备城市夜跑活动材料，分别检查配色、撰写文案，独立审核后整理发布稿。",
      artifacts: [],
    },
    {
      turnId: "one",
      role: "assistant",
      generation: 1,
      status: "succeeded",
      text: "已拟定活动计划。",
      artifacts: [],
    },
    {
      turnId: "one",
      role: "assistant",
      generation: 1,
      status: "succeeded",
      text: "文案已通过独立审核。夜间场景建议采用深蓝底和薄荷绿文字。",
      artifacts: [],
    },
    {
      turnId: "two",
      role: "user",
      generation: 1,
      status: "running",
      text: "检查活动页面，运行测试并总结结果。",
      artifacts: [],
    },
  ];
  await page.routeWebSocket("**/events", () => {});
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    const group = legacy ? historicalUsage() : branching();
    if (reviewing) {
      group.asOf = group.rounds[4].startedAt + 2000;
      group.rounds = group.rounds.slice(0, 5);
      group.nodes = group.nodes.filter((n) => n.mode !== "summary");
      group.edges = group.edges.filter((e) => e.kind !== "resume");
      group.versions[0].status = "running";
      for (const n of group.nodes) {
        if (n.nodeId === "copy") {
          n.publication = "held";
          delete n.resultUrl;
        }
        if (n.role === "join" || n.nodeId === "pack" || n.role === "reviewer") {
          n.state = n.role === "reviewer" ? "running" : "pending";
          n.endedAt = null;
          if (n.nodeId === "pack") {
            n.startedAt = null;
            n.createdAt = null;
          }
          delete n.resultUrl;
          delete n.verdict;
        }
      }
      Object.assign(group.rounds[4], {
        action: null,
        status: "running",
        settlement: "pending",
        elapsedMs: 2000,
        endedAt: null,
        ordinary: null,
        output: null,
        weighted: null,
        cached: null,
        cacheWrite: null,
        microUsd: null,
        heldTokens: 2800,
        heldMicroUsd: 190,
      });
      group.usage = snapshot(group.nodes, group.rounds).usage;
    }
    const json = (
      {
        "/api/session": { username: "runner" },
        "/api/config": { model: "gpt-oss-20b", demo: true },
        "/api/threads": { threads: [thread] },
        "/api/threads/abc": thread,
        "/api/threads/abc/messages": { messages, nextCursor: null },
        "/api/threads/abc/events": { events: [], nextCursor: null },
        "/api/threads/abc/dags": { dags: [plan] },
        "/api/threads/abc/project": { revision: 0, files: [] },
        "/api/threads/abc/control": { phase: "running", epoch: 0, cards: [], inbox: [] },
        "/api/threads/abc/turns/one/execution": group,
        "/api/threads/abc/turns/two/execution": {
          ...single(step),
          turnId: "two",
          usage: { ...single(step).usage, turnId: "two" },
        },
      } as Record<string, unknown>
    )[path] ?? { activities: [], text: "", artifacts: [] };
    return route.fulfill({ json });
  });
  await page.goto("/threads/abc");
  const pane = page.getByRole("region", { name: "执行进度" });
  if (mobile) await button("打开执行进度").click();
  await expect(pane.locator("summary").filter({ hasText: "正在生成" })).toBeVisible({ timeout: 4500 });
  await capture("timeline");
  await pane.locator("summary").filter({ hasText: "第 3 轮" }).click();
  await capture("round");
  step = 3;
  await expect(pane.locator("details[open]")).toContainText("加权 1,070");
  if (mobile) await button("关闭执行进度").click();
  await page.reload();
  await button("查看任务 1 的运行图").click();
  const modal = page.getByRole("dialog", { name: "运行图" });
  const search = modal.getByLabel("定位节点");
  await search.fill("审核活动内容");
  await search.press("Enter");
  await search.clear();
  await search.blur();
  await expect(modal.getByRole("region", { name: "节点详情" })).toContainText("正在生成");
  await capture("reviewing");
  reviewing = false;
  await modal.getByLabel("刷新进度").click();
  await expect(modal.getByRole("region", { name: "节点详情" })).toContainText("路线与原稿一致");
  await expect(modal.getByRole("button", { name: /评审.*审核活动内容/, pressed: true })).toBeVisible();
  await capture("graph");
  await button("放大").click();
  const canvas = modal.getByLabel("运行图画布");
  const card = modal.getByRole("button", { name: /评审.*审核活动内容/, pressed: true });
  const before = await card.boundingBox();
  const box = (await canvas.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 80, box.y + 60, { steps: 5 });
  await page.mouse.up();
  expect((await card.boundingBox())!.x).toBeCloseTo(before!.x + 60, 0);
  await button("适应画布").click();
  await capture("fit");
  legacy = true;
  await modal.getByLabel("刷新进度").click();
  await expect(modal.getByText("结果未知")).toHaveCount(2);
  await modal.getByRole("button", { name: /全部调用.*7 轮/ }).click();
  const all = modal.getByRole("region", { name: "全部调用" });
  await expect(all.locator(".run-call")).toHaveCount(7);
  await expect(all.getByText("耗时未知")).toHaveCount(7);
  await expect(all.getByText(/节点未知/)).toBeVisible();
  await capture("history");
  const review = all.locator(".run-call").filter({ hasText: "第 4 轮" });
  await review.locator("summary").click();
  await expect(review).toContainText("原始 1,335 · 加权 1,070 Token");
  await review.getByRole("button", { name: "定位节点" }).click();
  await expect(card).toBeInViewport();
  await expect(modal.getByRole("region", { name: "节点详情" }).getByText("结果未知")).toHaveCount(2);
  await capture("history-node");
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);
  await expect(button("查看任务 1 的运行图")).toBeFocused();
});
