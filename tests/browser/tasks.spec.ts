import { test, expect, type Page } from "@playwright/test";
import { startServer } from "./server.mjs";

test("independent owner tasks, approvals, recovery, unread, archiving and retirement", async ({
  page,
  browser,
}, info) => {
  test.setTimeout(100000);
  page.setDefaultTimeout(12000);
  const server = await startServer("", true);
  const other = await browser.newPage();
  const mobile = info.project.name === "mobile";
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const openNav = async () => {
    if (mobile) await button("对话列表").click();
  };
  const capture = async (name: string) => {
    expect(
      await page.evaluate(() =>
        [
          document.documentElement,
          ...Array.from(
            document.querySelectorAll(
              ".task-heading,.task-page,.task-card,.timeline,.dock,.interaction,.task-overview,.sidebar",
            ),
          ),
        ]
          .filter((e) => e.scrollWidth > e.clientWidth + 1)
          .map((e) => e.className),
      ),
    ).toEqual([]);
    await page.screenshot({ path: ".data/web/tasks-" + info.project.name + "-" + name + ".png" });
  };
  async function register(tab: Page, username: string) {
    await tab.goto((await server.ready).href);
    await tab.getByText("注册", { exact: true }).click();
    await tab.getByLabel("用户名").fill(username);
    await tab.getByLabel("密码").fill("browser-test-only");
    await tab.getByText("注册", { exact: true }).click();
    await tab.getByLabel("消息", { exact: true }).waitFor();
  }
  const field = (name: string) => page.getByLabel(name, { exact: true });
  const submit = async (name: string) => {
    await field("任务标题（可选）").fill("核对" + name);
    await field("任务要求").fill("检查数据" + name);
    if (name === "甲") {
      await field("选择本地文件").setInputFiles({
        name: "notes.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("notes"),
      });
      await button("移除 notes.txt").waitFor();
    }
    await button("提交任务").click();
    await page.waitForURL(/\/tasks\/[\w-]+$/);
    await page.locator(".interaction summary").click();
    await expect(page.locator(".interaction pre")).toHaveText("echo " + name);
    return page.url().split("/").at(-1)!;
  };
  try {
    await register(page, "owner");
    await openNav();
    await button("账号设置").click();
    await page.getByRole("combobox", { name: "默认任务优先级" }).selectOption("2");
    await button("保存设置").click();
    await page.getByRole("dialog", { name: "账号设置" }).waitFor({ state: "hidden" });
    await button("任务中心").click();
    await expect(page.getByRole("combobox", { name: "任务优先级" })).toHaveValue("2");
    await capture("create");
    const a = await submit("甲");
    await button("新建任务").click();
    await page.getByRole("combobox", { name: "任务优先级" }).selectOption("3");
    const b = await submit("乙");
    expect(a).not.toBe(b);
    const status = await page.evaluate(
      async (threadIds) => {
        const res = await fetch("/api/threads/status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ threadIds }),
        });
        return (await res.json()).threads;
      },
      [a, b],
    );
    expect(status).toMatchObject([
      { threadId: a, priority: 2, status: "waiting", decisions: 1, admission: { status: "running" } },
      { threadId: b, priority: 3, status: "waiting", decisions: 1, admission: { status: "running" } },
    ]);
    const card = async (id: string) =>
      page.evaluate(
        async (id) => (await (await fetch("/api/threads/" + id + "/control")).json()).cards[0],
        id,
      );
    const first = await card(a),
      second = await card(b);
    expect(first.id).not.toBe(second.id);
    await expect(page.locator(".interaction code")).toHaveText(second.id);
    await capture("approval");
    await expect(button("删除任务")).toHaveCount(0);
    const wrong = await page.evaluate(
      async ({ b, id }) =>
        (
          await fetch("/api/threads/" + b + "/control", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
            body: JSON.stringify({ action: "approve", id }),
          })
        ).status,
      { b, id: first.id },
    );
    expect([404, 409]).toContain(wrong);
    await button("新建任务").click();
    // The isolated sandbox holds 18 extra primary reservations while 乙 awaits approval.
    await field("任务标题（可选）").fill("核对丙");
    await field("任务要求").fill("检查数据丙");
    await button("提交任务").click();
    await page.waitForURL(/\/tasks\/[\w-]+$/);
    const c = page.url().split("/").at(-1)!;
    await expect(page.locator(".task-metrics")).toContainText("队列第 1 位", { timeout: 12000 });
    const queued = await page.evaluate(async (id) => {
      const task = await (await fetch("/api/tasks/" + id)).json();
      return (await fetch("/api/threads/" + id + "/turns/" + task.turnId + "/execution")).json();
    }, c);
    expect(queued).toMatchObject({ nodes: [{ state: "active", startedAt: null }], rounds: [] });
    await expect(page.locator(".task-metrics b")).toHaveText("排队中");
    await expect(page.locator(".task-overview > p")).toHaveText("排队中");
    await expect(page.locator("article .meta")).toContainText("排队中");
    await button("运行图").click();
    await expect(page.locator(".graph-node")).toHaveAttribute("data-tone", "waiting");
    await expect(page.locator(".graph-state")).toContainText("排队中");
    await button("关闭运行图").click();
    await openNav();
    await expect(
      page.getByRole("navigation").getByRole("button", { name: /核对丙.*排队中 #1/ }),
    ).toBeVisible();
    if (mobile) await page.keyboard.press("Escape");
    await page.locator("article .meta").getByRole("button", { name: "停止", exact: true }).click();
    await expect(page.locator(".task-metrics b")).toHaveText("已停止");
    await openNav();
    await page
      .getByRole("navigation")
      .getByRole("button", { name: /核对乙/ })
      .click();
    await page.locator(".interaction summary").click();
    await expect(page.locator(".interaction code")).toHaveText(second.id);
    await button("拒绝本次").click();
    await page.getByText("确认乙的报告格式").waitFor();
    await field("回答").fill("乙表");
    await openNav();
    await page
      .getByRole("navigation")
      .getByRole("button", { name: /核对甲/ })
      .click();
    await page.locator(".interaction summary").click();
    await expect(page.locator(".interaction code")).toHaveText(first.id);
    await button("允许本次").click();
    await page.getByText("确认甲的报告格式").waitFor();
    await field("回答").fill("甲表");
    const answered = page.waitForResponse(
      (r) => r.url().endsWith("/control") && r.request().method() === "POST",
    );
    await button("提交回答").click();
    expect((await answered).ok()).toBe(true);
    await openNav();
    await page
      .getByRole("navigation")
      .getByRole("button", { name: /核对乙/ })
      .click();
    await expect(field("回答")).toHaveValue("乙表");
    await (await server.getR2Bucket("FILES")).put("fixture/release-first", "ready");
    await openNav();
    await expect(page.getByRole("navigation").getByRole("button", { name: /核对甲.*未读/ })).toBeVisible({
      timeout: 18000,
    });
    await capture("background");
    if (mobile) await page.keyboard.press("Escape");
    await button("提交回答").click();
    await expect(page.locator("article .response")).toContainText("乙表已生成");
    await expect(button("删除任务")).toBeVisible({ timeout: 16000 });
    await page.reload();
    await expect(page.locator("article .response")).toContainText("乙表已生成");
    await button("运行图").click();
    await expect(page.getByRole("dialog", { name: "运行图" })).toBeVisible();
    await capture("graph");
    await page.keyboard.press("Escape");
    await openNav();
    await page
      .getByRole("navigation")
      .getByRole("button", { name: /核对甲/ })
      .click();
    await expect(page.locator("article .response")).toContainText("甲表已生成");
    await expect
      .poll(async () =>
        page.evaluate(async (id) => (await (await fetch("/api/tasks/" + id)).json()).unread, a),
      )
      .toBe(false);
    await capture("result");
    await register(other, "stranger");
    await other.goto(page.url());
    await expect(other.getByText("未找到任务")).toBeVisible();
    await expect(other.getByText(/核对甲|甲表已生成/)).toHaveCount(0);
    await other.goto(new URL("/tasks", page.url()).href);
    const foreign = other.getByRole("region", { name: "最近任务" });
    await expect(foreign.getByText("提交后的任务会显示在这里。")).toBeVisible();
    await expect(foreign.getByRole("button", { name: /核对甲/ })).toHaveCount(0);
    await button("删除任务").click();
    await button("取消删除").click();
    await button("删除任务").click();
    await button("确认删除").click();
    await page.waitForURL(/\/tasks$/);
    expect(await page.evaluate(async (id) => (await fetch("/api/tasks/" + id)).status, a)).toBe(404);
    // An untitled standalone task reuses the real DAG and private file paths.
    await field("任务要求").fill("整理并汇总两组资料");
    await button("提交任务").click();
    await button("确认执行").waitFor();
    await expect(button("删除任务")).toHaveCount(0);
    await button("确认执行").click();
    await expect(page.locator(".task-group progress")).toHaveAttribute("max", "3");
    await expect(page.locator(".task-metrics b")).toHaveText("执行中");
    await page.locator(".timeline").evaluate((e) => (e.scrollTop = 0));
    await capture("group");
    await expect(page.locator("article")).toContainText("已汇总子任务结果", { timeout: 30000 });
    await page
      .getByRole("region", { name: "协作计划 V1" })
      .getByRole("button", { name: /收集甲/ })
      .click();
    await button("预览 hello.txt").click();
    await expect(page.getByRole("dialog").locator("pre")).toHaveText("hello");
    await button("关闭预览").click();
    await button("运行图").click();
    const graph = page.getByRole("dialog", { name: "运行图" });
    await expect(graph.getByRole("button", { name: /执行任务.*V1.*收集甲/ })).toBeVisible();
    await capture("dag");
    await button("关闭运行图").click();
    await button("返回聊天").click();
    await field("消息").fill("VELA_CANARY_FILE");
    await button("发送").click();
    await expect(button("归档对话")).toBeVisible({ timeout: 20000 });
    await button("归档对话").click();
    await button("恢复对话").waitFor();
    await expect(field("消息")).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("link", { name: /hello.txt/ })).toBeVisible();
    await openNav();
    await button("已归档对话").click();
    await page
      .getByRole("navigation")
      .getByRole("button", { name: /VELA_CANARY_FILE/ })
      .click();
    await button("恢复对话").click();
    await expect(field("消息")).toBeVisible();
  } finally {
    await other.close();
    await page.close();
    await server.dispose();
  }
});

test("finds submitted tasks immediately after back and refresh with the sidebar closed", async ({
  page,
}, info) => {
  test.setTimeout(80000);
  page.setDefaultTimeout(9000);
  const server = await startServer("", true);
  const mobile = info.project.name === "mobile";
  if (mobile) await page.setViewportSize({ width: 360, height: 800 });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const recent = page.getByRole("region", { name: "最近任务" });
  const field = page.getByLabel("任务要求");
  try {
    await page.goto((await server.ready).href);
    await button("注册").click();
    await page.getByLabel("用户名").fill("returning");
    await page.getByLabel("密码").fill("browser-test-only");
    await button("注册").click();
    await page.getByLabel("消息", { exact: true }).waitFor();
    if (mobile) await button("对话列表").click();
    await button("任务中心").click();
    if (!mobile) await button("对话列表").click();
    for (const [name, body, status] of [
      ["查看月报", "VELA_CANARY_FILE", "已完成"],
      ["对比渠道转化", "VELA_FIXTURE_ERROR", "执行失败"],
      ["待确认的材料", "整理并汇总两组资料", "待处理"],
    ]) {
      await page.getByLabel("任务标题（可选）").fill(name);
      await field.fill(body);
      await button("提交任务").click();
      await page.waitForURL(/\/tasks\/[\w-]+$/);
      const url = page.url();
      await page.goBack();
      await expect(page).toHaveURL(/\/tasks$/);
      await expect(page.getByRole("navigation")).toHaveCount(0);
      const link = recent.getByRole("button", { name: new RegExp(name) });
      await expect(link).toBeInViewport();
      await link.click();
      await expect(page).toHaveURL(url);
      await expect(page.locator(".prompt")).toHaveText(body);
      await page.goBack();
      await page.reload();
      await expect(link).toContainText(status, { timeout: 18000 });
    }
    await expect(recent).toContainText("查看月报");
    await expect(recent).toContainText("执行失败");
    expect(
      await page.evaluate(
        () =>
          Array.from(document.querySelectorAll("html,.task-page,.task-card,.recent-tasks")).filter(
            (el) => el.scrollWidth > el.clientWidth + 1,
          ).length,
      ),
    ).toBe(0);
    await page.screenshot({ path: ".data/web/tasks-" + info.project.name + "-recent.png" });
    await field.fill("保留草稿，不要提交");
    await button("返回聊天").click();
    await button("继续编辑任务草稿").click();
    await expect(field).toHaveValue("保留草稿，不要提交");
    await expect(recent).not.toContainText("保留草稿");
    await page.reload();
    await expect(field).toHaveValue("");
    await recent.getByRole("button", { name: /对比渠道转化/ }).click();
    await expect(page.locator(".task-metrics b")).toHaveText("执行失败");
  } finally {
    await page.close();
    await server.dispose();
  }
});
