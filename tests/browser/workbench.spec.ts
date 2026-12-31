import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";

test("project changes, live controls and concurrent reviewed plans", async ({ page }, info) => {
  test.setTimeout(120000);
  page.setDefaultTimeout(15000);
  const width = info.project.name;
  await page.goto("/");
  await page.getByText("注册", { exact: true }).click();
  await page.getByLabel("用户名").fill("workbench_" + width);
  await page.getByLabel("密码").fill("browser-test-only");
  await page.getByText("注册", { exact: true }).click();
  await page.getByText("模拟模型").waitFor();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const input = page.getByLabel("消息", { exact: true });
  const create = async () => {
    if (width === "mobile" && page.url().includes("/threads/")) await button("对话列表").click();
    const previous = page.url();
    await button("新建对话").click();
    await expect.poll(() => page.url()).not.toBe(previous);
    await page.getByText("开始新对话").waitFor();
  };
  const send = async (text: string) => {
    await input.fill(text);
    await button("发送").click();
  };
  const capture = async (name: string) => {
    expect(
      await page.evaluate(() =>
        [
          document.documentElement,
          ...Array.from(document.querySelectorAll(".timeline,.dock,dialog,.dag,.toolbar,.requests")),
        ].every((el) => el.scrollWidth <= el.clientWidth),
      ),
    ).toBe(true);
    await page.screenshot({ path: ".data/web/workbench-" + width + "-" + name + ".png" });
  };
  const file = (name: string, text: string) => ({
    name,
    mimeType: "application/octet-stream",
    buffer: Buffer.from(text),
  });
  await create();
  await test.step("retry a lost steer against the original primary after a queued task takes over", async () => {
    const created = page.waitForResponse(
      (r) => r.url().endsWith("/turns") && r.request().method() === "POST",
    );
    await send("first primary");
    await page.getByText("执行中", { exact: true }).waitFor();
    const { turnId: activeTurnId } = await (await created).json();
    expect(activeTurnId).toBeTruthy();
    await button("排队发送").click();
    await send("next primary");
    await button("即时追加").click();
    const attempts: { key: string; body: { targetTurnId: string } }[] = [];
    await page.route("**/control", async (route) => {
      const request = route.request();
      if (request.method() === "POST" && request.postDataJSON().action === "steer") {
        attempts.push({ key: request.headers()["idempotency-key"], body: request.postDataJSON() });
        if (attempts.length === 1) return route.abort();
      }
      return route.continue();
    });
    await send("only for first");
    await page.getByText(/网络异常，请重试/).waitFor();
    await button("停止").first().click();
    await page.locator("article").filter({ hasText: "next primary" }).getByText("执行中").waitFor();
    await button("发送").click();
    await expect.poll(() => attempts.length).toBe(2);
    expect(attempts[0].body.targetTurnId).toBe(activeTurnId);
    expect(attempts[1]).toEqual(attempts[0]);
    await page.getByText(/状态已变化/).waitFor();
    await expect(input).toHaveValue("only for first");
    await page.unroute("**/control");
    await button("停止").click();
    await button("即时追加").waitFor({ state: "hidden" });
    await create();
  });
  await test.step("manage project files and download a recovered version", async () => {
    await capture("empty");
    await button("项目文件").click();
    await page.getByText("项目中还没有文件").waitFor();
    await page.getByLabel("选择项目文件").setInputFiles(file("main.ts", "<script>bad()</script>"));
    await page.getByLabel("项目路径").fill("src/main.ts");
    await button("写入项目").click();
    await button("main.ts").click();
    await expect(page.getByText("src", { exact: true })).toBeVisible();
    await button("预览 main.ts").click();
    await expect(page.getByRole("dialog").locator("pre")).toHaveText("<script>bad()</script>");
    await button("关闭预览").click();
    await button("重命名").click();
    await page.getByLabel("新路径").fill("src/test.ts");
    await button("保存路径").click();
    await button("test.ts").click();
    await capture("tree");
    await button("删除文件").click();
    await button("确认删除").click();
    await page.getByText("项目中还没有文件").waitFor();
    await button("版本历史").click();
    await button("V2 src/test.ts").click();
    await button("恢复此版本").click();
    // Commit on the real Worker, drop just the HTTP reply, then remount the original panel.
    await page.route(
      "**/project",
      async (route) => {
        const result = await route.fetch();
        expect(result.status()).toBe(200);
        await route.abort();
      },
      { times: 1 },
    );
    await button("确认恢复").click();
    await page.getByText(/保存失败/).waitFor();
    await (width === "mobile" ? button("关闭项目") : page.getByRole("tab", { name: "进度" })).click();
    await create();
    await page.goBack();
    await button("项目文件").click();
    await button("版本历史").click();
    await button("V2 src/test.ts").click();
    await button("恢复此版本").click();
    await button("确认恢复").click();
    await button("test.ts").click();
    await expect(page.getByText("修订 4", { exact: true })).toBeVisible();
    const download = page.waitForEvent("download");
    await page.getByRole("link", { name: "test.ts" }).click();
    expect(await readFile(await (await download).path(), "utf8")).toBe("<script>bad()</script>");
    await (width === "mobile" ? button("关闭项目") : page.getByRole("tab", { name: "进度" })).click();
    await input.fill("保留草稿");
    await button("引用项目文件").click();
    await button("历史版本").click();
    await page.getByLabel("搜索项目文件").fill("main");
    await button("引用 src/main.ts V1").waitFor();
    await capture("reference");
    await button("引用 src/main.ts V1").click();
    await expect(page.locator(".file-tray")).toContainText("V1 · src/main.ts");
    await button("预览 main.ts").click();
    await expect(page.getByRole("dialog").locator("pre")).toHaveText("<script>bad()</script>");
    await button("关闭预览").click();
    await expect(input).toHaveValue("保留草稿");
  });
  await test.step("approve exact operation, steer with an attachment, queue, answer and pause", async () => {
    await page.getByLabel("选择本地文件").setInputFiles(file("code.zip", "PK\u0005\u0006" + "\0".repeat(18)));
    await send("VELA_WORKBENCH");
    await expect(page.getByText("运行命令", { exact: true }).first()).toBeVisible({ timeout: 15000 });
    await expect(button("允许本次")).toHaveCount(0);
    await expect(page.locator("article .history-files")).toContainText("V1 · src/main.ts");
    await page.locator(".interaction summary").click();
    expect(await page.getByText(/node --test/).textContent()).toBe("cd project\n  node --test");
    await capture("approval");
    await page.locator(".progress summary").click();
    await expect(page.locator(".progress")).toContainText("准备文件 100%");
    await page.locator(".progress summary").click();
    await button("允许本次").click();
    await page.getByLabel("选择本地文件").setInputFiles(file("more.txt", "extra"));
    await send("补充参考");
    await page.getByText(/已追加到当前任务/).waitFor();
    await page.locator(".interaction summary").filter({ hasText: "安装软件包" }).click();
    await expect(page.getByText("is-number@7.0.0")).toBeVisible();
    await button("拒绝本次").click();
    await page.getByText("选择输出格式").waitFor();
    await button("排队发送").click();
    await send("之后再执行");
    await page
      .getByText(/等待执行/)
      .first()
      .waitFor();
    await capture("queue");
    await button("Markdown").click();
    await create();
    await page.goBack();
    await expect(page.getByLabel("回答", { exact: true })).toHaveValue("Markdown");
    await button("提交回答").click();
    await page.getByText("回答已收到").waitFor();
    await button("暂停").click();
    await button("继续执行").waitFor({ timeout: 15000 });
    const viewport = page.viewportSize()!;
    if (width === "desktop") await page.setViewportSize({ width: 1024, height: 760 });
    await expect(page.getByText("消息将排队，恢复后执行")).toBeInViewport();
    await expect(button("发送")).toBeInViewport({ ratio: 1 });
    if (width === "desktop") await page.setViewportSize(viewport);
    await page.reload();
    await button("继续执行").click();
    await expect(page.getByText("队列任务已完成")).toBeVisible({ timeout: 20000 });
    await expect(page.locator("article").last().getByText("已完成", { exact: true })).toBeVisible();
    await button("项目文件").click();
    await button("test.ts").click();
    await button("对比版本").click();
    await expect(page.getByText("+hello")).toBeVisible();
    await expect(page.getByText("-<script>bad()</script>")).toBeVisible();
    await capture("diff");
    await button("从对话文件添加").click();
    await button("添加 more.txt").click();
    await page.getByLabel("项目路径").fill("docs/more.txt");
    await button("写入项目").click();
    await expect(button("more.txt")).toBeVisible();
    await (width === "mobile" ? button("关闭项目") : page.getByRole("tab", { name: "进度" })).click();
  });
  await test.step("independent revisions, review feedback, individual cancel and thread stop", async () => {
    await create();
    await send("VELA_CANARY_DAG");
    await button("确认执行").waitFor({ timeout: 15000 });
    await send("VELA_REVIEW");
    await expect(button("确认执行")).toHaveCount(2, { timeout: 15000 });
    const first = page.locator("article").first();
    const second = page.locator("article").nth(1);
    await input.fill("保留草稿");
    await button("提出修改").first().click();
    await input.fill("待确认意见");
    const other = await page.context().newPage();
    try {
      await other.goto(page.url());
      await create();
      await other.getByRole("button", { name: "提出修改" }).first().click();
      await other.getByLabel("消息", { exact: true }).fill("增加汇总");
      await other.getByRole("button", { name: "发送", exact: true }).click();
      await expect(other.getByText("调整后的资料对比", { exact: true })).toBeVisible({ timeout: 15000 });
      await page.goBack();
    } finally {
      await other.close();
    }
    await expect(first.getByText("调整后的资料对比", { exact: true })).toBeVisible({ timeout: 15000 });
    await page.getByText(/已失效的修改草稿/).click();
    await expect(page.getByLabel("历史修改意见")).toHaveValue("待确认意见");
    await page.getByText(/已失效的修改草稿/).click();
    await expect(input).toHaveValue("保留草稿");
    await first.getByRole("button", { name: "停止本组", exact: true }).click();
    await second.getByText("确认执行").click();
    await second.getByRole("button", { name: /额外检查/ }).click();
    await second.getByText("停止子任务").click();
    await expect(second.getByRole("button", { name: /额外检查/ })).toContainText("已停止", {
      timeout: 15000,
    });
    await second.getByRole("button", { name: /检查交付文件/ }).click();
    await expect(second).toContainText("内容符合要求", { timeout: 25000 });
    await expect(second).toContainText("50,000");
    await expect(second).toContainText("gpt-oss-20b");
    await capture("review");
    await second.getByText("子任务用量").click();
    await expect(second).toContainText("尚无用量记录");
    await second.getByRole("button", { name: /撰写说明/ }).click();
    await expect(second.getByRole("link", { name: "hello.txt" })).toBeVisible();
    // A review can publish files while the summary primary still owns the thread.
    // Wait for that handoff before starting a separate turn.
    await expect(second).toContainText("已汇总子任务结果", { timeout: 25000 });
    await expect(button("即时追加")).toHaveCount(0);
    await send("VELA_CANARY_SLOW");
    await page.locator("article").last().getByText("执行中").waitFor();
    await button("停止全部").click();
    await button("确认停止全部").click();
    await button("重新开启").waitFor({ timeout: 20000 });
    await button("重新开启").click();
    await expect(button("重新开启")).toHaveCount(0);
    await input.fill("新要求");
    await expect(button("发送")).toBeEnabled();
  });
});
