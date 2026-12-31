import { examplePlan } from "../../src/contracts/examples";
import { legacyTrialPrompt, trials } from "../src/trials/examples";
import { draft } from "../../src/contracts/dag";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { File as WebFile } from "node:buffer";
import { webcrypto } from "node:crypto";
import { ok, row, start, turn } from "./fixture";
import { trialPromptBytes } from "../../src/contracts/trial-prompt";

const preview = "预览附件和分工 · 对比渠道转化";
const run = "一键试运行 · 对比渠道转化";

function trialPage(intercept?: Parameters<typeof start>[0], path = "/") {
  vi.stubGlobal("File", WebFile);
  vi.stubGlobal("crypto", webcrypto);
  const writes: { url: string; key: string | null; body: any }[] = [];
  const reservations: { name: string; id: string; size: number }[] = [];
  const screen = start((url, init) => {
    if (url.endsWith("/trial"))
      return ok({ threadId: "trial", kind: "chat", status: "running", activeTurnId: turn.turnId });
    if (init?.method !== "POST" && init?.method !== "PUT") return;
    const body =
      init.method === "PUT"
        ? new TextDecoder().decode(init.body as ArrayBuffer)
        : JSON.parse(String(init.body));
    writes.push({ url, key: new Headers(init.headers).get("Idempotency-Key"), body });
    const response = intercept?.(url, init);
    if (response) return response;
    if (url === "/api/threads") return ok({ threadId: "trial" }, 201);
    if (url.endsWith("/files")) {
      const file = {
        ...body,
        id: "file" + reservations.length,
        partSize: 8388608,
        parts: [],
        status: "pending",
      };
      reservations.push(file);
      return ok(file, 201);
    }
    const file = reservations.find((f) => url.includes("/files/" + f.id + "/"));
    if (file) return ok({ ...file, status: url.endsWith("/complete") ? "ready" : "pending" });
    if (url.endsWith("/turns")) return ok(turn, 201);
  }, path);
  return { screen, writes, reservations };
}

it("previews real sample data and submits it in path order once without changing the landing draft", async () => {
  const { screen, writes, reservations } = trialPage();
  fireEvent.change(await screen.findByLabelText("消息"), { target: { value: "保留草稿" } });
  fireEvent.click(screen.getByText("已归档对话"));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "旧搜索" } });
  expect(screen.getAllByLabelText(/^一键试运行 · /)).toHaveLength(4);
  fireEvent.click(screen.getByLabelText(preview));
  const files = [...screen.getByRole("dialog").querySelectorAll("pre")].map((p) => p.textContent);
  expect(files).toHaveLength(2);
  expect(files[0]).toContain("搜索");
  expect(files[1]).toContain("推荐");
  expect(writes).toEqual([]);
  fireEvent.click(screen.getByLabelText("关闭预览"));
  const button = screen.getByLabelText(run);
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(location.pathname).toBe("/threads/trial"));
  expect(writes.filter((w) => w.url === "/api/threads")).toHaveLength(1);
  expect(writes[0].body).toEqual({});
  expect(screen.getByText("已归档对话").getAttribute("aria-pressed")).toBe("false");
  expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("");
  expect(writes.some((w) => w.url.startsWith("/api/tasks"))).toBe(false);
  expect(writes.filter((w) => w.url.endsWith("/files")).map((w) => w.url)).toEqual([
    "/api/threads/trial/files",
    "/api/threads/trial/files",
  ]);
  expect(writes.filter((w) => w.url.endsWith("/parts/1")).map((w) => w.body)).toEqual(files);
  expect(reservations.map((f) => f.size)).toEqual(files.map((s) => new TextEncoder().encode(s).length));
  const submits = writes.filter((w) => w.url.endsWith("/turns"));
  expect(submits).toHaveLength(1);
  expect(submits[0].body).toEqual({ attachmentIds: ["file0", "file1"], exampleId: "conversion-v1", firstTurnOnly: true, text: trials[0].summary });
  expect(submits[0].body.text).not.toContain("保留草稿");
  await screen.findByLabelText("消息");
  history.replaceState(null, "", "/");
  fireEvent(window, new PopStateEvent("popstate"));
  expect(((await screen.findByLabelText("消息")) as HTMLTextAreaElement).value).toBe("保留草稿");
});

it("locks the submit body and both keys after lost acknowledgements, even across navigation", async () => {
  let creates = 0,
    submits = 0;
  const { screen, writes } = trialPage((url) => {
    if (url === "/api/threads" && ++creates === 1) return ok({}, 503);
    if (url.endsWith("/turns") && ++submits === 1) return ok({}, 503);
  });
  fireEvent.click(await screen.findByLabelText(run));
  await screen.findByRole("alert");
  fireEvent.click(screen.getByLabelText("重试 · 对比渠道转化"));
  await screen.findByText(/提交结果尚未确认/);
  fireEvent.click(screen.getByText("任务中心"));
  fireEvent.click(await screen.findByText("返回聊天"));
  fireEvent.click(await screen.findByLabelText("重试 · 对比渠道转化"));
  await waitFor(() => expect(location.pathname).toBe("/threads/trial"));
  for (const url of ["/api/threads", "/api/threads/trial/turns"]) {
    const attempts = writes.filter((w) => w.url === url);
    expect(attempts).toHaveLength(2);
    expect(attempts[0].key).toBeTruthy();
    expect(attempts[0]).toEqual(attempts[1]);
  }
  expect(writes.filter((w) => w.url.endsWith("/files"))).toHaveLength(2);
});

it.each(["expired", "navigate", "cancel"])(
  "stops the upload chain on %s before submission",
  async (reason) => {
    const late = Promise.withResolvers<Response>();
    const { screen, writes } = trialPage((url) => (url.endsWith("/complete") ? late.promise : undefined));
    fireEvent.click(await screen.findByLabelText(run));
    await waitFor(() => expect(writes.at(-1)?.url).toMatch(/complete$/));
    if (reason === "expired") fireEvent(window, new Event("expired"));
    if (reason === "navigate") fireEvent.click(screen.getByText("任务中心"));
    if (reason === "cancel") fireEvent.click(screen.getByText("取消准备"));
    await act(async () => late.resolve(ok({ id: "file0", status: "ready" })));
    expect(writes.at(-1)?.url).toMatch(/complete$/);
    expect(location.pathname).not.toBe("/threads/trial");
  },
);

it("can discard a cancelled preparation locally and edit the summary before a fresh run", async () => {
  const late = Promise.withResolvers<Response>();
  const { screen, writes } = trialPage((url) =>
    url.endsWith("/file0/complete") ? late.promise : undefined,
  );
  fireEvent.click(await screen.findByLabelText(preview));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.click(dialog.getByLabelText(run));
  await waitFor(() => expect(writes.at(-1)?.url).toMatch(/complete$/));
  expect(dialog.queryByText("放弃本次准备")).toBeNull();
  fireEvent.click(dialog.getByText("取消准备"));
  const before = writes.length;
  fireEvent.click(dialog.getByText("放弃本次准备"));
  await act(async () => late.resolve(ok({ id: "file0", status: "ready" })));
  expect(writes).toHaveLength(before);
  const summary = dialog.getByLabelText("汇总要求") as HTMLTextAreaElement;
  expect(summary.disabled).toBe(false);
  fireEvent.change(summary, { target: { value: "按转化率排序" } });
  fireEvent.click(dialog.getByLabelText(run));
  await waitFor(() => expect(location.pathname).toBe("/threads/trial"));
  expect(writes.filter(w => w.url.endsWith("/turns")).map(w => w.body)).toMatchObject([
    { text: "按转化率排序", attachmentIds: ["file1", "file2"] },
  ]);
});

it("runs an edited example in a separate chat from the library while keeping task editor text", async () => {
  const { screen, writes } = trialPage(undefined, "/tasks");
  fireEvent.change(await screen.findByLabelText("任务要求"), { target: { value: "原任务" } });
  fireEvent.click(screen.getByText("全部示例"));
  fireEvent.click(screen.getByText("并行试运行"));
  fireEvent.change(screen.getByLabelText("汇总要求"), { target: { value: "按渠道排序" } });
  fireEvent.click(screen.getByText("一键试运行"));
  await waitFor(() => expect(location.pathname).toBe("/threads/trial"));
  const text = writes.find((w) => w.url.endsWith("/turns"))!.body.text;
  expect(writes.some((w) => w.url.startsWith("/api/tasks"))).toBe(false);
  expect(text.split("\n")[0]).toContain("按渠道排序");
  expect(text).toBe("按渠道排序");
  expect(text).not.toContain("原任务");
  expect(trialPromptBytes(text)).toBeLessThanOrEqual(2048);
  await screen.findByLabelText("消息");
  fireEvent.click(screen.getByText("继续编辑任务草稿"));
  expect(((await screen.findByLabelText("任务要求")) as HTMLTextAreaElement).value).toBe("原任务");
});

it("stops waiting during submission without treating the run as cancelled or starting a second chat", async () => {
  const late = Promise.withResolvers<Response>();
  let submissions = 0;
  const { screen, writes } = trialPage((url) =>
    url.endsWith("/turns") && ++submissions === 1 ? late.promise : undefined,
  );
  fireEvent.click(await screen.findByLabelText(run));
  fireEvent.click(await screen.findByText("停止等待"));
  await act(async () => late.resolve(ok(turn, 201)));
  expect(location.pathname).toBe("/");
  await screen.findByText(/提交结果尚未确认/);
  fireEvent.click(screen.getByLabelText(preview));
  expect(screen.queryByText("放弃本次准备")).toBeNull();
  expect((screen.getByLabelText("汇总要求") as HTMLTextAreaElement).disabled).toBe(true);
  fireEvent.click(within(screen.getByRole("dialog")).getByLabelText("重试 · 对比渠道转化"));
  await waitFor(() => expect(location.pathname).toBe("/threads/trial"));
  const attempts = writes.filter((w) => w.url.endsWith("/turns"));
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toEqual(attempts[1]);
  expect(writes.filter((w) => w.url === "/api/threads")).toHaveLength(1);
});

it("resumes the same file after a lost complete response and submits only after both receipts", async () => {
  let completes = 0;
  const { screen, writes } = trialPage((url) =>
    url.endsWith("/complete") && ++completes === 1 ? ok({}, 503) : undefined,
  );
  fireEvent.click(await screen.findByLabelText(run));
  await screen.findByRole("alert");
  expect(writes.some((w) => w.url.endsWith("/turns"))).toBe(false);
  fireEvent.click(screen.getByLabelText("重试 · 对比渠道转化"));
  await waitFor(() => expect(location.pathname).toBe("/threads/trial"));
  expect(writes.filter((w) => w.url.endsWith("/files"))).toHaveLength(2);
  expect(writes.filter((w) => w.url.endsWith("/file0/complete"))).toHaveLength(2);
  expect(writes.filter((w) => w.url.endsWith("/turns")).map((w) => w.body.attachmentIds)).toEqual([
    ["file0", "file1"],
  ]);
});

it.each(["/complete", "/turns"])("offers a local reset after a definitive first 404 at %s", async (step) => {
  let attempts = 0;
  const { screen, writes, reservations } = trialPage((url) =>
    url.endsWith(step) && ++attempts === 1 ? ok({ code: "not_found" }, 404) : undefined,
  );
  fireEvent.click(await screen.findByLabelText(run));
  const reset = await screen.findByLabelText("放弃本次准备 · 对比渠道转化");
  const before = writes.length;
  fireEvent.click(reset);
  expect(writes).toHaveLength(before);
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByLabelText(preview));
  const summary = screen.getByLabelText("汇总要求") as HTMLTextAreaElement;
  expect(summary.disabled).toBe(false);
  fireEvent.change(summary, { target: { value: "重新按渠道排序" } });
  fireEvent.click(within(screen.getByRole("dialog")).getByLabelText(run));
  await waitFor(() => expect(location.pathname).toBe("/threads/trial"));
  const keys = writes.filter((w) => w.url === "/api/threads").map((w) => w.key);
  expect(new Set(keys).size).toBe(2);
  const submits = writes.filter((w) => w.url.endsWith("/turns"));
  expect(submits.at(-1)!.body.text).toContain("重新按渠道排序");
  expect(submits.at(-1)!.body.attachmentIds).toEqual(reservations.slice(-2).map((file) => file.id));
  if (step === "/turns") expect(submits[0].key).not.toBe(submits[1].key);
});

it("never offers a reset on a 404 after a lost submission acknowledgement", async () => {
  let count = 0;
  const { screen, writes } = trialPage((url) => {
    if (!url.endsWith("/turns")) return;
    if (++count === 1) return ok({}, 503);
    if (count === 2) return ok({ code: "not_found" }, 404);
  });
  fireEvent.click(await screen.findByLabelText(run));
  await screen.findByText(/提交结果尚未确认/);
  fireEvent.click(screen.getByLabelText("重试 · 对比渠道转化"));
  await screen.findByText(/提交结果尚未确认/);
  expect(screen.queryByLabelText(/放弃本次准备/)).toBeNull();
  fireEvent.click(screen.getByLabelText("重试 · 对比渠道转化"));
  await waitFor(() => expect(location.pathname).toBe("/threads/trial"));
  const submits = writes.filter((w) => w.url.endsWith("/turns"));
  expect(submits).toEqual([submits[0], submits[0], submits[0]]);
  expect(writes.filter((w) => w.url === "/api/threads")).toHaveLength(1);
});

it.each([
  [0, "search.csv", "feed.csv"],
  [1, "tickets.txt", "reviews.txt"],
  [2, "qa.txt", "support.txt"],
  [3, "plan-a.csv", "plan-b.csv"],
] as const)("includes a complete valid plan for example %s", (i, a, b) => {
  const sample = trials[i];
  for (const summary of [
    sample.summary,
    '引用 "示例"\n另外写明\u2028依据',
    "𠮷".repeat(100),
    "\u0001".repeat(200),
  ]) {
    const plan = examplePlan(sample, summary);
    expect(draft.parse(plan)).toEqual(plan);
    expect(plan).toEqual({
      title: sample.title,
      summaryFile: "",
      nodes: [
        ...[a, b].map((filename, index) => ({
          id: index ? "beta" : "alpha",
          title: sample.branches[index].title,
          task: expect.stringContaining("inbox/current/0" + (index + 1) + "/" + filename),
          dependsOn: [],
          inputs: ["attachments"],
          tools: ["read_file"],
          outputs: [],
          role: "worker",
          tokenLimit: 50000,
        })),
        {
          id: "join",
          title: expect.any(String),
          task: expect.stringContaining(summary),
          dependsOn: ["alpha", "beta"],
          inputs: ["upstream:alpha", "upstream:beta"],
          tools: [],
          outputs: [],
          role: "worker",
          tokenLimit: 50000,
        },
      ],
    });
    expect(trialPromptBytes(summary)).toBeLessThanOrEqual(2048);
  }
});

it("only collapses the exact technical appendix, keeping customized summaries and unrelated messages visible", async () => {
  const text = legacyTrialPrompt(trials[0], "自定义内容\n第二行");
  const attachments = ["search.csv", "feed.csv"].map((name, i) => ({
    id: String(i),
    name,
    size: 44,
    status: "ready",
    used: true,
  }));
  const screen = start((path) => {
    if (path.includes("/messages"))
      return ok({
        messages: [
          { ...row, text, attachments },
          { ...row, turnId: "two", text: text + "\n补充的私有内容", attachments },
          { ...row, turnId: "three", text, attachments: attachments.slice(1) },
          { ...row, turnId: "four", text, attachments: [{ ...attachments[0], size: 28 }, attachments[1]] },
          { ...row, turnId: "five", text: text.replace("read_file", "write_file"), attachments },
        ],
      });
  });
  await screen.findByText(/补充的私有内容/);
  const messages = document.querySelectorAll(".prompt");
  const details = messages[0].querySelector("details")!;
  expect(details).toBeTruthy();
  expect(details.open).toBe(false);
  expect(details.textContent).toContain("prepare_dag");
  expect(messages[0].firstChild?.textContent).toContain("自定义内容\n第二行");
  for (const message of Array.from(messages).slice(1)) {
    expect(message.querySelector("details")).toBeNull();
    expect(message.textContent).toContain("prepare_dag");
  }
});

it("pins first-turn-only on submission and offers explicit restart on a definitive occupied chat", async () => {
  let conflict = true;
  const { screen, writes } = trialPage((url) => {
    if (url.endsWith("/turns") && conflict) {
      conflict = false;
      return ok({ code: "stale_generation" }, 409);
    }
    if (url === "/api/threads" && !conflict) return ok({ threadId: "fresh" }, 201);
  });
  fireEvent.click(await screen.findByLabelText(run));
  await screen.findByRole("alert");
  expect(writes.at(-1)?.body.firstTurnOnly).toBe(true);
  expect(screen.getByRole("alert").textContent).toContain("新对话");
  fireEvent.click(screen.getByLabelText("放弃本次准备 · 对比渠道转化"));
  fireEvent.click(screen.getByLabelText(run));
  await waitFor(() => expect(location.pathname).toBe("/threads/fresh"));
  const submits = writes.filter((w) => w.url.endsWith("/turns"));
  expect(submits.map((w) => w.url)).toEqual(["/api/threads/trial/turns", "/api/threads/fresh/turns"]);
  expect(submits[0].key).not.toBe(submits[1].key);
  expect(submits[1].body.attachmentIds).toEqual(["file2", "file3"]);
});

it("never unlocks a possible delivery on a later stale conflict", async () => {
  let count = 0;
  const { screen, writes } = trialPage((url) => {
    if (url.endsWith("/turns")) return ++count === 1 ? ok({}, 503) : ok({ code: "stale_generation" }, 409);
  });
  fireEvent.click(await screen.findByLabelText(run));
  await screen.findByText(/提交结果尚未确认/);
  fireEvent.click(screen.getByLabelText("重试 · 对比渠道转化"));
  await screen.findByText(/提交结果尚未确认/);
  expect(screen.queryByLabelText(/放弃本次准备/)).toBeNull();
  const submits = writes.filter((w) => w.url.endsWith("/turns"));
  expect(submits).toEqual([submits[0], submits[0]]);
  expect(submits[1].body.firstTurnOnly).toBe(true);
});

it.each(trials)("submits only a versioned example selection and synthesis request for $title", async sample => {
  const { screen, writes } = trialPage();
  fireEvent.click(await screen.findByLabelText("一键试运行 · " + sample.title));
  await waitFor(() => expect(location.pathname).toBe("/threads/trial"));
  expect(writes.at(-1)?.body).toEqual({
    exampleId: sample.exampleId, text: sample.summary, firstTurnOnly: true, attachmentIds: ["file0", "file1"],
  });
});

it("does not fall back to a regular model turn on an old server's invalid request response", async () => {
  const { screen, writes } = trialPage(url =>
    url.endsWith("/turns") ? ok({ code: "invalid_request" }, 400) : undefined);
  fireEvent.click(await screen.findByLabelText(run));
  expect((await screen.findByRole("alert")).textContent).toContain("刷新页面");
  expect(writes.filter(w => w.url.endsWith("/turns"))).toHaveLength(1);
  expect(writes.at(-1)?.body.exampleId).toBe("conversion-v1");
  fireEvent.click(screen.getByLabelText("放弃本次准备 · 对比渠道转化"));
  expect(screen.getByLabelText(run)).toBeTruthy();
});
