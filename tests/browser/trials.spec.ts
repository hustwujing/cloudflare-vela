import { randomBytes } from "node:crypto";
import type { ExecutionView } from "../../src/contracts/execution";
import { expect, test } from "@playwright/test";
import { startServer } from "./server.mjs";
import { trialPromptBytes } from "../../src/contracts/trial-prompt";

test("launches the four parallel trials with only the two previewed attachments", async ({ page }, info) => {
  test.setTimeout(180000);
  page.setDefaultTimeout(8000);
  const gate = randomBytes(24).toString("hex");
  const server = await startServer(gate);
  if (info.project.name === "mobile") await page.setViewportSize({ width: 360, height: 800 });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const capture = async (name: string) => {
    expect(
      await page.evaluate(() =>
        Array.from(document.querySelectorAll(
          "html,.landing,.trials,.trial-card,dialog,.prompt,article > .response,article > details[open]",
        ))
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => el.className),
      ),
    ).toEqual([]);
    await page.screenshot({ path: ".data/web/trials-" + info.project.name + "-" + name + ".png" });
  };
  try {
    await page.goto((await server.ready).href);
    await page.getByLabel("测试访问码").fill(gate);
    await page.getByRole("button", { name: "进入" }).click();
    await button("注册").click();
    await page.getByLabel("用户名").fill("parallel");
    await page.getByLabel("密码").fill("browser-test-only");
    await button("注册").click();
    const input = page.getByLabel("消息", { exact: true });
    await expect(input).toBeVisible();
    const cards = page.getByRole("button", { name: /^一键试运行 · / });
    await expect(cards).toHaveCount(4);
    await expect(cards.last()).toBeInViewport({ ratio: 1 });
    await capture("home");
    await input.fill("保留的草稿");
    const draft = page.getByLabel("选择本地文件");
    await draft.setInputFiles({ name: "search.csv", mimeType: "text/csv", buffer: Buffer.from("draft") });
    await expect(button("移除 search.csv")).toBeVisible();
    await expect(cards.first()).toBeEnabled();
    const ids = new Set();
    const submissions: string[] = [];
    const tasks: string[] = [];
    page.on("request", (request) => {
      if (request.method() !== "POST") return;
      if (request.url().includes("/api/tasks")) tasks.push(request.url());
      if (request.url().endsWith("/turns") && request.postDataJSON().attachmentIds)
        submissions.push(request.headers()["idempotency-key"]);
    });
    for (const title of ["对比渠道转化", "梳理用户反馈", "评估版本发布", "比较扩容方案"]) {
      await button("预览附件和分工 · " + title).click();
      const dialog = page.getByRole("dialog", { name: title });
      await expect(dialog).toBeVisible();
      const previews = await dialog.locator("pre").allTextContents();
      expect(previews).toHaveLength(2);
      if (!ids.size) await capture("preview");
      await page.keyboard.press("Escape");
      await button("一键试运行 · " + title).click();
      await expect(page.locator(".history-files")).toBeVisible();
      await expect(page).toHaveURL(/\/threads\/[\w-]+$/);
      await expect(button("返回聊天")).toHaveCount(0);
      const id = page.url().split("/").at(-1)!;
      ids.add(id);
      const article = page.locator("article").first();
      await expect(article.locator(".history-files .file-card")).toHaveCount(2);
      const message = await page.evaluate(
        async (id) => (await (await fetch("/api/threads/" + id + "/messages?cursor=0")).json()).messages[0],
        id,
      );
      expect(trialPromptBytes(message.text)).toBeLessThanOrEqual(2048);
      expect(message.text).not.toMatch(/prepare_dag|read_file|确认后执行/);
      expect(message.text).not.toContain("保留的草稿");
      expect(message.attachments).toHaveLength(2);
      for (const [i, file] of message.attachments.entries()) {
        const response = await page.evaluate(
          async (url) => (await fetch(url)).text(),
          "/api/threads/" + id + "/files/" + file.id + "/content",
        );
        expect(response).toBe(previews[i]);
        const task = article.locator(".dag-board button").nth(i);
        await task.click();
        await expect(article.locator(".dag-detail")).toContainText("inbox/current/0" + (i + 1) + "/" + file.name);
        await task.click();
      }
      await expect(article.locator(".prompt")).toContainText(title);
      const read = (): Promise<ExecutionView> => page.evaluate(async path => (await fetch(path)).json(),
        "/api/threads/" + id + "/turns/" + message.turnId + "/execution");
      await expect(article.locator(".dag-heading")).toContainText("示例计划");
      await expect(article.locator(".plan-scope")).toContainText("不读写文件");
      await expect(button("确认执行")).toBeVisible();
      const initial = await read();
      expect(initial.rounds).toHaveLength(0);
      expect(initial.nodes.map(n => n.role)).toEqual(["decision", "worker", "worker", "worker"]);
      if (ids.size === 1) await capture("chat");
      await button("确认执行").click();
      for (const file of previews) {
        const label = file.split("\n")[1].split(/[, ]/)[0];
        await expect(article.locator(".response")).toContainText(label, { timeout: 35000 });
      }
      // A streamed answer precedes terminal collection and the next DAG tick.
      await expect(article.locator(".dag-heading")).toContainText("已完成", { timeout: 20000 });
      const done = await read();
      expect(done.versions[0].status).toBe("completed");
      expect(done.truncated).toBe(false);
      expect(done.nodes.filter(n => n.role === "primary")).toMatchObject([{ mode: "summary", state: "succeeded" }]);
      expect(done.rounds.map(r => r.action).sort()).toEqual(["message", "message", "message", "message", "read_file", "read_file"]);
      expect(done.rounds.every(r => r.adapter === "accepted")).toBe(true);
      const reads = done.rounds.filter(r => r.action === "read_file");
      expect(reads.map(r => r.nodeId).sort()).toEqual(["alpha", "beta"]);
      expect(Math.max(...reads.map(r => r.startedAt))).toBeLessThanOrEqual(Math.min(...reads.map(r => r.endedAt!)));
      const disclosure = article.locator("details").filter({ hasText: "查看原始回复" });
      if (ids.size === 1) {
        await expect(disclosure).toBeVisible();
        const raw = disclosure.locator("code");
        await expect(raw).toBeHidden();
        const original = await raw.textContent();
        const envelope = JSON.parse(original!);
        expect(envelope.title).toBe(title);
        expect(envelope.results.map((r: { id: string }) => r.id)).toEqual(["alpha", "beta", "join"]);
        const answer = envelope.results[2].output;
        expect(answer).toBe("搜索 16 ÷ 200 = 8%，推荐 15 ÷ 300 = 5%");
        await expect(article.locator(".response")).toHaveText(answer);
        await capture("result");
        await disclosure.locator("summary").click();
        await expect(raw).toBeVisible();
        await capture("original");
        await disclosure.locator("summary").click();
        // Reopen in a fresh page so the unsent landing draft remains in the first tab.
        const reopened = await page.context().newPage();
        try {
          await reopened.goto(page.url());
          await reopened.reload();
          await expect(reopened.locator("article > .response")).toHaveText(answer);
          expect(await reopened.locator("article > details code").textContent()).toBe(original);
        } finally {
          await reopened.close();
        }
        await input.fill("请说明计算过程");
        await button("发送").click();
        const reply = page.locator("article").nth(1);
        await expect(reply.locator(".prompt")).toHaveText("请说明计算过程");
        await expect(reply.locator(".response")).toContainText("下单人数", { timeout: 15000 });
        expect(page.url().endsWith("/threads/" + id)).toBe(true);
        await expect(article.locator(".response")).toHaveText(answer);
        await capture("followup");
      } else {
        await expect(disclosure).toHaveCount(0);
      }
      await page.goBack();
      await expect(input).toHaveValue("保留的草稿");
      await expect(button("移除 search.csv")).toBeVisible();
    }
    expect(tasks).toEqual([]);
    const directory = await page.evaluate(async () => ({
      tasks: (await (await fetch("/api/tasks")).json()).tasks.length,
      chats: (await (await fetch("/api/threads")).json()).threads
        .filter((t: { kind: string }) => t.kind === "chat")
        .map((t: { threadId: string }) => t.threadId),
    }));
    expect(directory.tasks).toBe(0);
    expect(directory.chats).toEqual(expect.arrayContaining([...ids]));
    expect(ids.size).toBe(4);
    expect(submissions).toHaveLength(4);
    expect(new Set(submissions).size).toBe(4);
  } finally {
    await server.dispose();
  }
});

test("an interrupted trial cannot be appended to a chat repurposed for another message", async ({
  page,
}, info) => {
  test.setTimeout(60000);
  const server = await startServer("", true);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const openNav = async () => {
    if (info.project.name === "mobile") await button("对话列表").click();
  };
  try {
    await page.goto((await server.ready).href);
    await button("注册").click();
    await page.getByLabel("用户名").fill("interrupted");
    await page.getByLabel("密码").fill("browser-test-only");
    await button("注册").click();
    const sample = " · 对比渠道转化";
    await page.route("**/api/threads/*/files", (route) => route.fulfill({ status: 503, json: {} }), {
      times: 1,
    });
    await button("一键试运行" + sample).click();
    await expect(button("重试" + sample)).toBeVisible();
    await openNav();
    await button("任务中心").click();
    await openNav();
    await page
      .getByRole("navigation")
      .getByRole("button", { name: /未命名对话/ })
      .click();
    await page.getByLabel("消息", { exact: true }).fill("独立的合成消息");
    await button("发送").click();
    await expect(page.locator("article .response")).toContainText("已收到模拟任务", { timeout: 15000 });
    const privateId = page.url().split("/").at(-1)!;
    await button("示例库").click();
    await button("并行试运行").click();
    const result = page.waitForResponse((r) => r.url().endsWith("/turns") && r.request().method() === "POST");
    await button("重试" + sample).click();
    expect((await result).status()).toBe(409);
    await expect(page.getByRole("dialog")).toContainText("新对话");
    await button("放弃本次准备" + sample).click();
    await button("一键试运行" + sample).click();
    await expect(page.locator(".history-files .file-card")).toHaveCount(2);
    expect(page.url().endsWith("/threads/" + privateId)).toBe(false);
    const counts = await page.evaluate(async (id) => {
      const previous = await (await fetch("/api/threads/" + id + "/messages?cursor=0")).json();
      return previous.messages.filter((m: { role: string }) => m.role === "user").length;
    }, privateId);
    expect(counts).toBe(1);
    await expect(page.locator(".prompt")).not.toContainText("独立的合成消息");
  } finally {
    await page.close();
    await server.dispose();
  }
});
