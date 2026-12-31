import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { it, expect, vi } from "vitest";
import { start, Socket, row, ok } from "./fixture";
import { state, category, current, stage } from "../src/execution/model";
import { nodeStatus } from "../src/sessions/Dag";
import {
  single,
  branching,
  historicalUsage,
  plan,
  snapshot,
  primary,
  round,
  startTime,
} from "./execution-fixture";

const history = { ...row, status: "succeeded" };
const run = "/api/threads/abc/turns/one/execution";
const panel = "执行进度";
it("polls a single primary from model wait through tool, streaming and settlement, freezing the final elapsed time", async () => {
  let step = 0,
    reads = 0,
    done = false;
  const s = start((path) => {
    if (path.includes("/messages")) return ok({ messages: [done ? history : row] });
    if (path === run) {
      reads++;
      return ok(single(step));
    }
  });
  const pane = within(await s.findByRole("region", { name: panel }));
  await pane.findByText(/等待模型响应/, { selector: "summary *" });
  step = 1;
  await pane.findByText(/读取文件/, { selector: "li strong" }, { timeout: 3000 });
  step = 2;
  const third = await pane.findByText(/正在生成/, { selector: "summary *" }, { timeout: 3000 });
  const details = third.closest("details")!;
  fireEvent.click(details.querySelector("summary")!);
  expect(details.textContent).toContain("预留 2,800");
  done = true;
  act(() => Socket.current.emit({ cursor: 1, turnId: "one", event: { type: "execution_terminal" } }));
  await s.findByText("已完成", { selector: ".meta small" });
  step = 3;
  await waitFor(() => expect(details.textContent).toContain("原始 1,335"), { timeout: 3500 });
  expect(details.open).toBe(true);
  expect(details.textContent).toContain("加权 1,070");
  expect(details.textContent).toContain("缓存读取 300");
  expect(details.textContent).toContain("$0.000083");
  expect(details.textContent).toContain("9 秒");
  const count = reads;
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 2300)));
  expect(reads).toBe(count);
  expect(details.textContent).toContain("9 秒");
}, 14000);

it("merges pages, separates provisional failure from cost and renders unknown measurements and zero", async () => {
  const first = round(1, 1, 5, "message", { adapter: "rejected", microUsd: 0 });
  const last = round(2, 6, null, null, {
    status: "interrupted",
    elapsedMs: null,
    settlement: "provisional",
    simulated: null,
  });
  const view = snapshot([primary("failed")], [first, last], { truncated: true });
  const s = start((path) => {
    if (path.includes("messages")) return ok({ messages: [{ ...row, status: "failed" }] });
    if (path === run) return ok({ ...view, rounds: [first], nextCursor: "1" });
    if (path === run + "?cursor=1") return ok(view);
  });
  const pane = within(await s.findByRole("region", { name: panel }));
  await pane.findByText(/部分记录/);
  expect(pane.getAllByText(/第 \d+ 轮/, { selector: "summary strong" })).toHaveLength(2);
  expect(pane.getByText(/适配器拒绝/)).toBeTruthy();
  expect(pane.getByText(/暂估预留 2,800/)).toBeTruthy();
  expect(pane.getByText(/耗时未知/)).toBeTruthy();
  expect(pane.getByText(/已中断/, { selector: "summary *" })).toBeTruthy();
  expect(pane.getByText(/\$0.000000/, { selector: ".round-details *" })).toBeTruthy();
});

it("discards a late execution after selecting a past turn, rejects foreign pages and retries without leaking rows", async () => {
  let resolve!: (response: Response) => void,
    signal: AbortSignal | null | undefined,
    good = false;
  const s = start((path, init) => {
    if (path.includes("messages")) return ok({ messages: [{ ...history, turnId: "past" }, row] });
    if (path === run) {
      signal = init?.signal;
      return new Promise<Response>((r) => (resolve = r));
    }
    if (path.includes("past/execution"))
      return ok(snapshot([primary("cancelled")], [], { threadId: good ? "abc" : "foreign", turnId: "past" }));
  });
  const past = await s.findByRole("button", { name: "查看任务 1 的执行进度" });
  await waitFor(() => expect(signal).toBeTruthy());
  fireEvent.click(past);
  const pane = within(s.getByRole("region", { name: panel }));
  await pane.findByText(/暂时无法读取/);
  expect(signal?.aborted).toBe(true);
  await act(async () => resolve(ok(single(3))));
  expect(pane.queryByText(/第 3 轮/)).toBeNull();
  good = true;
  fireEvent.click(pane.getByLabelText("刷新进度"));
  await pane.findByText(/尚无模型调用/);
  expect(pane.getAllByText(/已取消/).length).toBeGreaterThan(0);
});

it("preserves node selection and review gates in the graph while refreshing, and searches dependency paths", async () => {
  const view = branching();
  const reads = vi.fn();
  const s = start((path) => {
    if (path.includes("messages")) return ok({ messages: [history] });
    if (path.endsWith("/dags")) return ok({ dags: [plan] });
    if (path === run) return ok(view);
    if (path.includes("/nodes/")) {
      reads(path);
      return ok({ text: "公开的文案", activities: [], artifacts: [] });
    }
  });
  fireEvent.click(await s.findByRole("button", { name: "运行图" }));
  const modal = within(await s.findByRole("dialog", { name: "运行图" }));
  fireEvent.click(await modal.findByRole("button", { name: /评审.*审核活动内容/ }));
  const info = within(modal.getByRole("region", { name: "节点详情" }));
  expect(info.getByText(/路线与原稿一致/)).toBeTruthy();
  expect(info.getAllByText(/第 \d+ 轮/, { selector: "summary strong" })).toHaveLength(2);
  expect(info.getByText(/检查候选文件后续调用/)).toBeTruthy();
  expect(modal.queryByText(/bbbbbbbb/)).toBeNull();
  view.nodes.find((n) => n.nodeId === "copy")!.publication = "held";
  fireEvent.click(modal.getByLabelText("刷新进度"));
  await waitFor(() =>
    expect(modal.getByRole("button", { name: /评审.*审核活动内容/ }).getAttribute("aria-pressed")).toBe(
      "true",
    ),
  );
  fireEvent.click(info.getByRole("button", { name: /上游.*撰写活动文案/ }));
  await modal.findByText(/文件暂未开放/);
  expect(reads.mock.calls.flat().some((p) => p.endsWith("/copy"))).toBe(false);
  const input = modal.getByLabelText("定位节点");
  fireEvent.change(input, { target: { value: "配色" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await modal.findByText("公开的文案");
  expect(reads).toHaveBeenCalledWith("/api/threads/abc/dags/one/1/nodes/color");
});

it("renders all directed review, join and continuation edges, with parallel siblings and separated dependent ranks", async () => {
  const view = branching();
  const s = start((path) => {
    if (path.includes("messages")) return ok({ messages: [history] });
    if (path.endsWith("/dags")) return ok({ dags: [plan] });
    if (path === run) return ok(view);
  });
  fireEvent.click(await s.findByRole("button", { name: "运行图" }));
  const modal = await s.findByRole("dialog", { name: "运行图" });
  await waitFor(() => expect(modal.querySelectorAll("path[marker-end]")).toHaveLength(12));
  const node = (pattern: RegExp) => within(modal).getByRole("button", { name: pattern });
  const copy = node(/执行任务.*撰写活动文案/);
  const color = node(/执行任务.*校对海报配色/);
  const review = node(/评审.*审核活动内容/);
  expect(copy.style.left).toBe(color.style.left);
  expect(copy.style.top).not.toBe(color.style.top);
  expect(parseFloat(copy.style.left)).toBeLessThan(parseFloat(review.style.left));
  expect(parseFloat(review.style.left)).toBeLessThan(parseFloat(node(/执行任务.*整理发布稿/).style.left));
  fireEvent.click(copy);
  expect(within(modal).getByRole("button", { name: /下游.*整理发布稿/ })).toBeTruthy();
  fireEvent.change(within(modal).getByLabelText("筛选状态"), { target: { value: "issue" } });
  expect(within(modal).getByText("无匹配节点")).toBeTruthy();
});

it("keeps an active reviewer pinned after completion and reports the upstream gate instead of claiming a tool ran", async () => {
  const pending = branching();
  const reviewer = pending.nodes.find((n) => n.role === "reviewer")!;
  reviewer.state = "running";
  reviewer.endedAt = null;
  reviewer.verdict = undefined;
  reviewer.waits = [
    {
      action: "ask_user",
      status: "pending",
      startedAt: pending.asOf,
      endedAt: null,
      parked: false,
      expiresAt: null,
    },
  ];
  const copy = pending.nodes.find((n) => n.nodeId === "copy")!;
  copy.publication = "held";
  const last = pending.rounds.find((r) => r.index === 5)!;
  last.adapter = "rejected";
  let settled = false;
  const s = start((path) => {
    if (path.includes("messages")) return ok({ messages: [history] });
    if (path.endsWith("/dags")) return ok({ dags: [plan] });
    if (path === run) return ok(settled ? branching() : pending);
  });
  fireEvent.click(await s.findByRole("button", { name: "运行图" }));
  const info = within(await s.findByRole("region", { name: "节点详情" }));
  await info.findByText(/等待回答/, { selector: ".node-summary *" });
  expect(info.getByText(/审批与问答/)).toBeTruthy();
  expect(info.getByText("适配器拒绝")).toBeTruthy();
  settled = true;
  fireEvent.click(within(s.getByRole("dialog")).getByLabelText("刷新进度"));
  await info.findByText(/路线与原稿一致/);
  expect(info.queryByText("适配器拒绝")).toBeNull();
});
it("distinguishes model-free task stages and interrupted activities from successful tool completions", async () => {
  const view = branching();
  view.rounds = [];
  view.nodes.find((n) => n.nodeId === "color")!.activities = [
    { label: "Tool", startedAt: null, endedAt: null, status: "interrupted" },
  ];
  const s = start((path) => {
    if (path.includes("messages")) return ok({ messages: [history] });
    if (path.endsWith("/dags")) return ok({ dags: [plan] });
    if (path === run) return ok(view);
  });
  const pane = within(await s.findByRole("region", { name: panel }));
  await pane.findByText(/尚无模型调用/);
  expect(pane.getByText(/校对海报配色/, { selector: "li strong" })).toBeTruthy();
  expect(pane.getByText("工具活动")).toBeTruthy();
  expect(pane.getByText(/已中断/)).toBeTruthy();
});

it("never regresses a completed turn when a refresh receives an older snapshot, and retires pending work on logout", async () => {
  let attempt = 0;
  let late!: (response: Response) => void, signal: AbortSignal | null | undefined;
  const s = start((path, init) => {
    if (path.includes("messages")) return ok({ messages: [history] });
    if (path === run) {
      attempt++;
      if (attempt === 1) return ok(single(3));
      if (attempt === 2) return ok(single(0));
      signal = init?.signal;
      return new Promise<Response>((r) => (late = r));
    }
  });
  const pane = within(await s.findByRole("region", { name: panel }));
  await pane.findByText("第 3 轮", { selector: "summary strong" });
  fireEvent.click(pane.getByLabelText("刷新进度"));
  await pane.findByText(/上次记录/);
  expect(pane.getByText("第 3 轮", { selector: "summary strong" })).toBeTruthy();
  fireEvent.click(pane.getByLabelText("刷新进度"));
  await waitFor(() => expect(signal).toBeTruthy());
  act(() => window.dispatchEvent(new Event("expired")));
  await s.findByLabelText("用户名");
  expect(signal?.aborted).toBe(true);
  await act(async () => late(ok(single(2))));
  expect(s.queryByText(/正在生成/)).toBeNull();
});

it("shows unlinked rounds when all graph segments are temporarily missing", async () => {
  const view = single(3);
  view.truncated = true;
  view.nodes = [];
  for (const r of view.rounds) r.segmentId = null;
  const s = start((path) => {
    if (path.includes("messages")) return ok({ messages: [history] });
    if (path === run) return ok(view);
  });
  fireEvent.click(await s.findByRole("button", { name: "运行图" }));
  const modal = within(await s.findByRole("dialog", { name: "运行图" }));
  await modal.findByText("暂无运行节点");
  expect(modal.getByText(/原始 4,625 · 加权 3,830 Token/, { selector: "summary" })).toBeTruthy();
  expect(modal.getByText("第 3 轮", { selector: "summary strong" })).toBeTruthy();
});

it("announces graph version to distinguish repeated task titles", async () => {
  const s = start((path) => {
    if (path.includes("messages")) return ok({ messages: [history] });
    if (path.endsWith("/dags")) return ok({ dags: [plan] });
    if (path === run) return ok(branching());
  });
  fireEvent.click(await s.findByRole("button", { name: "运行图" }));
  const modal = within(await s.findByRole("dialog", { name: "运行图" }));
  await modal.findByRole("button", { name: /执行任务.*V1.*撰写活动文案/ });
});

it("returns to the current group during parallel runs and follows a new submission after viewing history", async () => {
  const second = { ...history, turnId: "two", text: "第二组" };
  const fresh = { ...row, turnId: "three", text: "新任务" };
  let sent = false;
  const s = start((path, init) => {
    if (path.includes("messages")) return ok({ messages: [history, second, ...(sent ? [fresh] : [])] });
    if (path === "/api/threads/abc") return ok({ activeTurnId: sent ? "three" : null });
    if (path.endsWith("/dags"))
      return ok({
        dags: [
          { ...plan, status: "running" },
          { ...plan, turnId: "two", status: "running" },
        ],
      });
    if (path === run) return ok(branching());
    if (path.endsWith("two/execution"))
      return ok(snapshot([primary()], [round(1, 1, null, null)], { turnId: "two" }));
    if (path.endsWith("/turns") && init?.method === "POST") {
      sent = true;
      return ok(fresh);
    }
    if (path.endsWith("three/execution"))
      return ok(
        snapshot([primary()], [round(1, 1, null, null, { responseAt: startTime + 2000 })], {
          turnId: "three",
        }),
      );
  });
  const pane = within(await s.findByRole("region", { name: panel }));
  await pane.findByText(/等待模型响应/, { selector: "summary b" });
  fireEvent.click(s.getByLabelText("查看任务 1 的执行进度"));
  await pane.findByText("第 7 轮", { selector: "summary strong" });
  fireEvent.click(s.getByRole("button", { name: "返回当前任务 2" }));
  await pane.findByText(/等待模型响应/, { selector: "summary b" });
  fireEvent.click(s.getByLabelText("查看任务 1 的执行进度"));
  fireEvent.change(s.getByLabelText("消息"), { target: { value: "新任务" } });
  fireEvent.click(s.getByLabelText("发送"));
  await pane.findByText(/正在生成/, { selector: "summary b" });
  expect((pane.getByLabelText("查看任务") as HTMLSelectElement).value).toBe("three");
});

it("follows the latest primary after a decision was rejected and keeps the rejection in history", async () => {
  const view = branching();
  const reconsidered = { ...view.nodes.at(-1)!, mode: "reject" as const };
  const rejected = { ...view.nodes[1], state: "rejected" as const };
  view.nodes = [reconsidered, view.nodes[0], rejected];
  view.edges = [
    { from: "primary.1", to: "decision.1", kind: "proposal" },
    { from: "decision.1", to: "primary.2", kind: "resume" },
  ];
  view.versions[0].status = "rejected";
  view.rounds = [];
  const s = start((path) => {
    if (path.includes("messages")) return ok({ messages: [history] });
    if (path === run) return ok(view);
  });
  const pane = within(await s.findByRole("region", { name: panel }));
  await pane.findByText("已拒绝", { selector: "li small" });
  expect(pane.getByRole("status").textContent).toContain("已完成");
  expect(pane.getByText(/重新考虑/)).toBeTruthy();
});

it("keeps a failed branch visible without overriding a completed summary", async () => {
  const v = branching();
  v.nodes.find((n) => n.nodeId === "color")!.state = "failed";
  const s = start((path) => {
    if (path.includes("messages")) return ok({ messages: [history] });
    if (path === run) return ok(v);
  });
  const pane = within(await s.findByRole("region", { name: panel }));
  await pane.findByText("失败", { selector: "li small" });
  expect(pane.getByRole("status").textContent).toContain("已完成");
  expect(pane.getByText(/汇总任务结果/, { selector: "p" })).toBeTruthy();
});

it("clears timeline node focus across different turns with identical V1 node ids", async () => {
  const second = branching();
  second.usage.turnId = second.turnId = "two";
  second.nodes.find((n) => n.nodeId === "color")!.state = "running";
  second.nodes.find((n) => n.nodeId === "color")!.endedAt = null;
  const s = start((path) => {
    if (path.includes("messages")) return ok({ messages: [history, { ...history, turnId: "two" }] });
    if (path.endsWith("/dags")) return ok({ dags: [plan, { ...plan, turnId: "two" }] });
    if (path === run) return ok(branching());
    if (path.endsWith("two/execution")) return ok(second);
  });
  fireEvent.click(await s.findByLabelText("查看任务 1 的执行进度"));
  const pane = within(await s.findByRole("region", { name: panel }));
  fireEvent.click(await pane.findByRole("button", { name: /审核活动内容.*评审通过/ }));
  const modal = within(await s.findByRole("dialog", { name: "运行图" }));
  expect(modal.getByRole("region", { name: "节点详情" }).textContent).toContain("审核活动内容");
  const picker = modal.getByLabelText("查看任务");
  picker.focus();
  fireEvent.change(picker, { target: { value: "two" } });
  const info = await modal.findByRole("region", { name: "节点详情" });
  expect(document.activeElement).toBe(picker);
  expect(within(info).getByText("校对海报配色", { selector: ".node-title strong" })).toBeTruthy();
});

it("uses a summary with missing timestamps over its historical confirmation", async () => {
  const v = branching();
  const summary = v.nodes.find((n) => n.mode === "summary")!;
  summary.startedAt = summary.createdAt = summary.endedAt = null;
  summary.state = "failed";
  const s = start((path) => {
    if (path.includes("messages")) return ok({ messages: [{ ...history, status: "failed" }] });
    if (path === run) return ok(v);
  });
  const pane = within(await s.findByRole("region", { name: panel }));
  await pane.findByText("已确认", { selector: "li small" });
  expect(pane.getByRole("status").textContent).toContain("失败");
});

it("keeps unknown historical calls and nodes out of the failure category", async () => {
  const view = snapshot(
    [primary("succeeded")],
    [round(1, 1, null, null, { status: "unknown", adapter: null })],
  );
  view.nodes[0].state = "unknown";
  const s = start((path) => {
    if (path.includes("messages")) return ok({ messages: [history] });
    if (path === run) return ok(view);
  });
  const result = await s.findByText("结果未知");
  expect(result.closest("li")?.dataset.tone).toBe("unknown");
  fireEvent.click(s.getByRole("button", { name: "运行图" }));
  const modal = within(s.getByRole("dialog", { name: "运行图" }));
  fireEvent.change(modal.getByLabelText("筛选状态"), { target: { value: "issue" } });
  expect(modal.getByText("无匹配节点")).toBeTruthy();
});

it("opens historical usage across pages and locates linked rounds in the original DAG", async () => {
  const view = historicalUsage();
  const writes: string[] = [];
  const s = start((path, init) => {
    if (init?.method === "POST") writes.push(path);
    if (path.includes("messages")) return ok({ messages: [history] });
    if (path.endsWith("/dags")) return ok({ dags: [plan] });
    if (path === run) return ok({ ...view, rounds: view.rounds.slice(0, 3), nextCursor: "3" });
    if (path === run + "?cursor=3") return ok({ ...view, rounds: view.rounds.slice(3) });
  });
  const pane = within(await s.findByRole("region", { name: panel }));
  await pane.findByText("第 7 轮", { selector: "summary strong" });
  expect(pane.getAllByText("结果未知")).toHaveLength(7);
  expect(pane.getByText(/原始 9,345 · 加权 7,490 Token/, { selector: "summary" })).toBeTruthy();
  expect(s.getByLabelText("打开执行进度").textContent).toContain("7 轮");
  fireEvent.click(s.getByRole("button", { name: "运行图" }));
  const graph = within(s.getByRole("dialog", { name: "运行图" }));
  fireEvent.click(graph.getByRole("button", { name: /全部调用.*7 轮/ }));
  const all = within(graph.getByRole("region", { name: "全部调用" }));
  expect(all.getAllByText("结果未知")).toHaveLength(7);
  expect(all.getAllByText(/第 \d+ 轮/, { selector: "summary strong" }).map((el) => el.textContent)).toEqual([
    "第 7 轮",
    "第 6 轮",
    "第 5 轮",
    "第 4 轮",
    "第 3 轮",
    "第 2 轮",
    "第 1 轮",
  ]);
  expect(all.getAllByText("耗时未知")).toHaveLength(7);
  const item = (index: number) =>
    within(all.getByText("第 " + index + " 轮", { selector: "summary strong" }).closest("details")!);
  expect(item(1).getByText(/节点未知/)).toBeTruthy();
  fireEvent.click(item(1).getByText("第 1 轮"));
  expect(item(1).queryByRole("button", { hidden: true })).toBeNull();
  fireEvent.click(item(4).getByText("第 4 轮"));
  expect(item(4).getByText(/用量登记/)).toBeTruthy();
  expect(item(4).getByText(/原始 1,335 · 加权 1,070 Token/)).toBeTruthy();
  fireEvent.click(item(4).getByRole("button", { name: "定位节点" }));
  const node = within(graph.getByRole("region", { name: "节点详情" }));
  expect(node.getByText("审核活动内容")).toBeTruthy();
  expect(node.getAllByText("结果未知")).toHaveLength(2);
  expect(node.getByRole("button", { name: /上游.*撰写活动文案/ })).toBeTruthy();
  expect(writes).toEqual([]);
});

it.each([
  ["run_shell", "Running command", "命令请求"],
  ["https_get", "Fetching public data", "网络访问请求"],
  ["npm_ci", "Installing dependencies", "依赖安装请求"],
  ["npm_install", "Installing package", "依赖安装请求"],
] as const)(
  "separates pending and denied %s requests from execution in chat, timeline and DAG detail",
  async (action, label, request) => {
    const node = primary();
    const runningPlan = {
      ...plan,
      status: "running",
      nodes: plan.nodes.map((n) => (n.id === "color" ? { ...n, status: "running" } : n)),
    };
    const activities = [true, false].map((completed) => ({ completed, label }));
    const events = activities.flatMap(({ completed }, i) => {
      const activityId = String(i);
      const frames = [{ type: "activity_started", label, activityId }];
      if (completed) frames.push({ type: "activity_completed", label, activityId });
      return frames;
    });
    for (const { completed } of activities) {
      const startedAt = startTime + (completed ? 2000 : 5000);
      const endedAt = completed ? startTime + 3000 : null;
      node.activities.push({ label, startedAt, endedAt, status: completed ? "completed" : "running" });
      node.waits.push({
        action,
        startedAt,
        endedAt,
        status: completed ? "denied" : "pending",
        parked: false,
        expiresAt: null,
      });
    }
    const s = start((path) => {
      if (path.includes("messages")) return ok({ messages: [row] });
      if (path.includes("/events"))
        return ok({
          events: events.map((event, i) => ({ turnId: "one", cursor: i + 1, event })),
          nextCursor: null,
        });
      if (path.endsWith("/dags")) return ok({ dags: [runningPlan] });
      if (path.endsWith("/nodes/color")) return ok({ text: "公开输出", artifacts: [], activities });
      if (path === run) return ok(snapshot([node], []));
    });
    const pane = within(await s.findByRole("region", { name: panel }));
    await pane.findByText("等待审批", { selector: "li small" });
    expect(pane.getByText("已拒绝", { selector: "li small" })).toBeTruthy();
    fireEvent.click(s.getByRole("button", { name: /校对海报配色/ }));
    await s.findByText("公开输出");
    for (const status of ["进行中", "已结束"]) {
      expect.soft(s.queryByText(status + " · " + request, { selector: ".progress p" })).toBeTruthy();
      expect.soft(s.queryByText(status + " · " + request, { selector: ".dag-detail p" })).toBeTruthy();
      expect
        .soft(pane.getByText(status, { selector: "li small" }).closest("li")?.textContent)
        .toContain(request);
    }
  },
);

it("refreshes a selected live instruction from unknown to applied while its fallback stays cancelled", async () => {
  let delivery: "unknown" | "applied" = "unknown";
  const s = start((path) => {
    if (path.includes("messages"))
      return ok({ messages: [row, { ...row, status: "cancelled", turnId: "steer", text: "补充" }] });
    if (path === "/api/threads/abc") return ok({ activeTurnId: "one" });
    if (path.endsWith("/control"))
      return ok({
        phase: "running",
        epoch: 0,
        cards: [],
        inbox: [{ id: "steer", kind: "steer", status: delivery, createdAt: startTime }],
      });
    if (path === run) return ok(single(0));
    if (path.endsWith("steer/execution"))
      return ok(
        snapshot(
          [{ ...primary(delivery === "unknown" ? "unknown" : "succeeded"), live: true, delivery }],
          [],
          { turnId: "steer" },
        ),
      );
  });
  const pane = within(await s.findByRole("region", { name: panel }));
  fireEvent.click(await s.findByLabelText("查看任务 2 的执行进度"));
  await pane.findByText(/送达未确认/, { selector: "li small" });
  delivery = "applied";
  act(() => Socket.current.emit({ cursor: 1, turnId: "one", event: { type: "execution_terminal" } }));
  await s.findByText("已追加到当前任务", { selector: ".meta small" });
  await waitFor(() => expect(pane.getByRole("status").textContent).toContain("已追加到当前任务"));
  expect(pane.queryByText(/送达未确认/)).toBeNull();
});

it("describes observed round counts on the header and selected shortcut without renaming either", async () => {
  const s = start((path) => {
    if (path.includes("messages")) return ok({ messages: [history] });
    if (path === run) return ok(single(3));
  });
  await s.findByText("第 3 轮", { selector: "summary strong" });
  for (const name of ["打开执行进度", "查看任务 1 的执行进度"])
    expect.soft(s.queryByRole("button", { name, description: /3 轮/ })).toBeTruthy();
});

it.each(["active", "queued"] as const)(
  "shows physically %s workers as waiting and prioritizes running work",
  (physicalState) => {
    const queued = {
      ...primary(),
      role: "worker" as const,
      version: 1,
      nodeId: "copy",
      physicalState,
      startedAt: null,
    };
    const running = { ...primary(), id: "other", role: "worker" as const, physicalState: "running" as const };
    const view = snapshot([queued, running], []);
    expect(state(queued, view)).toBe("排队中");
    expect(nodeStatus(plan, { ...plan.nodes[0], status: "running" }, view)).toBe("排队中");
    expect(nodeStatus(plan, plan.nodes[0], view)).toBe("已完成");
    expect(category(queued)).toBe("waiting");
    expect(current(view)).toBe(running);
    expect(state({ ...queued, state: "succeeded" }, view)).toBe("已完成");
    running.waits.push({
      action: "run_shell",
      status: "pending",
      startedAt: 1,
      endedAt: null,
      expiresAt: null,
      parked: false,
    });
    expect(stage(view, running)).toContain("等待审批");
  },
);
