import { expect, it } from "vitest";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import type { DagView } from "../src/api/client";
import { row, start, ok, Socket } from "./fixture";
import { primary, round, snapshot } from "./execution-fixture";
import { nodeStatus } from "../src/sessions/Dag";

const base = "/api/threads/abc/dags";
const id = { version: 1, digest: "d".repeat(64), turnId: "one" };
const plan: DagView = {
  ...id,
  run: 1,
  createdAt: 0,
  expiresAt: Date.now() + 60000,
  status: "completed",
  title: "批次核对",
  nodes: [
    {
      id: "Bank",
      title: "入账",
      task: "核对入账",
      dependsOn: [],
      source: "root_user",
      status: "failed",
      attempt: 1,
      error: "execution_failed",
      retryable: true,
    },
    {
      id: "Audit",
      title: "复核",
      task: "复核批次",
      dependsOn: ["Bank"],
      source: "candidates",
      role: "reviewer",
      status: "skipped",
      attempt: 1,
      error: "dependency_failed",
    },
  ],
};
const failed = {
  ...primary("failed"),
  role: "worker" as const,
  version: 1,
  attempt: 1,
  id: "old",
  nodeId: "Bank",
  resultUrl: undefined,
  error: "execution_failed",
};
const view = snapshot([failed], [round(1, 2, 3, "list_files", { segmentId: "old", adapter: "rejected" })]);
const path = base + "/one/1/nodes/Bank";
const detail = { text: "", activities: [], artifacts: [], nextCursor: null };
function open(get: () => DagView, handler?: Parameters<typeof start>[0]) {
  return start(
    (p, i) =>
      handler?.(p, i) ??
      (p.includes("/messages")
        ? ok({ messages: [{ ...row, status: "succeeded" }] })
        : p === base
          ? ok({ dags: [get()] })
          : p.endsWith("/execution")
            ? ok(view)
            : p.includes("/nodes/")
              ? ok(detail)
              : undefined),
  );
}

it("ties adapter evidence to the selected segment, keeping a missing reason unknown", async () => {
  const s = open(() => plan);
  fireEvent.click(await s.findByText("入账", { selector: ".dag-row b" }));
  const info = within(document.querySelector<HTMLElement>(".dag-detail")!);
  await info.findByText(/适配器拒绝.*list_files.*原因未记录/);
  expect(info.queryByText(/参数无效/)).toBeNull();
  expect(info.getByText(/输入来源.*本轮原始消息/)).toBeTruthy();
  fireEvent.click(s.getByText("复核", { selector: ".dag-row b" }));
  expect(info.getByText(/输入来源.*候选结果/)).toBeTruthy();
  expect(info.getByText(/未执行.*入账.*失败/)).toBeTruthy();
  expect(info.queryByText("重试子任务")).toBeNull();
});

it("reports a corrected call separately from the final outcome, with no retry on success", async () => {
  const current = { ...plan, nodes: [{ ...plan.nodes[0], status: "succeeded" as const, error: undefined }] };
  const data = snapshot(
    [{ ...failed, state: "succeeded", error: undefined }],
    [
      { ...view.rounds[0], reason: "invalid_tool_arguments" },
      round(2, 4, 5, "list_files", { segmentId: "old", adapter: "accepted", continuation: "correction" }),
    ],
  );
  const s = open(
    () => current,
    (p) => (p.endsWith("/execution") ? ok(data) : undefined),
  );
  fireEvent.click(await s.findByLabelText("查看任务 1 的运行图"));
  const panel = within(await s.findByRole("region", { name: "节点详情" }));
  expect(panel.getByText(/工具参数无效/)).toBeTruthy();
  expect(panel.getByText(/参数纠正/)).toBeTruthy();
  expect(panel.getByText("已完成")).toBeTruthy();
  expect(panel.queryByText("重试子任务")).toBeNull();
});

it("requires a new confirmation after conflict, preserves the key on uncertain delivery and serializes clicks", async () => {
  const keys: (string | null)[] = [];
  const requests: unknown[] = [];
  const s = open(
    () => plan,
    (p, i) => {
      if (i?.method !== "POST") return;
      keys.push(new Headers(i.headers).get("Idempotency-Key"));
      requests.push([p, JSON.parse(String(i.body))]);
      return keys.length === 1 ? Promise.reject(Error()) : ok({}, 409);
    },
  );
  fireEvent.click(await s.findByText("入账", { selector: ".dag-row b" }));
  const send = async () => {
    await waitFor(() => expect(s.getByText("重试子任务").hasAttribute("disabled")).toBe(false));
    fireEvent.click(s.getByText("重试子任务"));
    const confirm = s.getByText("确认重试");
    fireEvent.click(confirm);
    fireEvent.click(confirm);
  };
  await send();
  await s.findByText(/网络异常/);
  await send();
  await s.findByText(/计划状态已变化/);
  await send();
  await waitFor(() => expect(requests).toHaveLength(3));
  expect(requests).toEqual(Array(3).fill([base + "/retry", { ...id, nodeId: "Bank", attempt: 1 }]));
  expect(keys[0]).toMatch(/^[\w-]{36}$/);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
});

it("invalidates a displayed confirmation when the plan changes before posting", async () => {
  let current = plan;
  const writes: string[] = [];
  const s = open(
    () => current,
    (p, i) => {
      if (i?.method === "POST") writes.push(p);
      return undefined;
    },
  );
  fireEvent.click(await s.findByText("入账", { selector: ".dag-row b" }));
  fireEvent.click(s.getByText("重试子任务"));
  current = { ...plan, run: 2 };
  fireEvent.click(s.getByText("确认重试"));
  await s.findByText(/计划状态已变化/);
  expect(writes).toEqual([]);
  expect(s.queryByText("确认重试")).toBeNull();
  current = { ...current, nodes: [{ ...plan.nodes[0], retryable: false, retryDenied: "unsafe_attempt" }] };
  act(() => Socket.current.emit({ cursor: 1, turnId: "one", event: { type: "execution_terminal" } }));
  await s.findByText(/无法确认.*安全/);
  expect(s.queryByText("重试子任务")).toBeNull();
});

const replacement = {
  ...plan,
  run: 2,
  nodes: [
    {
      ...plan.nodes[0],
      attempt: 2,
      status: "succeeded" as const,
      retryable: false,
      error: undefined,
      history: [{ attempt: 1, status: "failed" as const, error: "execution_failed" }],
    },
  ],
};
it("pins history pages and gates downloads to the exact released attempt", async () => {
  const file = (attempt: number) => ({
    artifactId: "0",
    name: attempt + ".txt",
    url: path + "/artifacts/0?attempt=" + attempt,
    expiresAt: plan.expiresAt,
    size: 1,
  });
  const s = open(
    () => replacement,
    (p) => {
      if (p === path + "?attempt=1") return ok({ ...detail, text: "历史", nextCursor: "next/page" });
      if (p === path + "?attempt=1&cursor=next%2Fpage")
        return ok({ ...detail, text: "记录", artifacts: [file(1)] });
      if (p === path + "?attempt=2") return ok({ ...detail, text: "新输出", artifacts: [file(1), file(2)] });
    },
  );
  fireEvent.click(await s.findByText("入账", { selector: ".dag-row b" }));
  await s.findByText("新输出");
  fireEvent.click(s.getByText(/第 1 次 · 失败/, { selector: ".dag-detail button" }));
  await s.findByText("历史记录");
  expect(s.getByRole("link").getAttribute("href")).toBe(file(2).url);
  fireEvent.click(s.getByLabelText("查看任务 1 的运行图"));
  const panel = within(await s.findByRole("region", { name: "节点详情" }));
  await panel.findByText("历史记录", { selector: ".response" });
  expect(panel.queryByText("新输出")).toBeNull();
  expect(panel.queryByRole("link")).toBeNull();
});

it.each(["停止本组", "停止子任务"])("pins the correct replacement identity for %s", async (name) => {
  const running = {
    ...replacement,
    status: "running" as const,
    nodes: [{ ...replacement.nodes[0], status: "running" as const }],
  };
  const writes: unknown[] = [];
  const s = open(
    () => running,
    (p, i) => {
      if (i?.method === "POST") {
        writes.push([p, JSON.parse(String(i.body))]);
        return ok({ dags: [running] });
      }
    },
  );
  expect(nodeStatus(running, running.nodes[0], view)).toBe("启动状态未知");
  fireEvent.click(await s.findByText("入账", { selector: ".dag-row b" }));
  fireEvent.click(s.getByText(name));
  await waitFor(() =>
    expect(writes).toEqual([
      [base + "/cancel", name === "停止本组" ? { ...id, run: 2 } : { ...id, nodeId: "Bank", attempt: 2 }],
    ]),
  );
});

it("keeps a previous summary separate when the replacement ends without a summary", async () => {
  const previous = { ...primary("succeeded"), id: "summary", mode: "summary" as const, version: 1 };
  const latest = { ...failed, state: "cancelled" as const, id: "new", attempt: 2 };
  const join = {
    ...primary("cancelled"),
    id: "join",
    role: "join" as const,
    mode: undefined,
    version: 1,
    startedAt: 200,
  };
  const data = snapshot([failed, previous, latest, join], [], {
    edges: [{ from: "new", to: "join", kind: "join" }],
  });
  const s = open(
    () => ({ ...replacement, status: "cancelled" }),
    (p) => {
      if (p.includes("/messages"))
        return ok({
          messages: [
            { ...row, status: "cancelled", artifacts: [{ name: "old.txt", size: 10, artifactId: "0" }] },
            { ...row, role: "assistant", text: "计划" },
            { ...row, role: "assistant", text: "先前已汇总", createdAt: 100 },
          ],
        });
      if (p.endsWith("/execution")) return ok(data);
    },
  );
  const history = await s.findByText("历史回复");
  expect(history.closest("details")?.textContent).toContain("先前已汇总");
  expect(s.getByText("第 2 次运行 · 已停止")).toBeTruthy();
  expect(s.queryByText("本次回复")).toBeNull();
  const files = s.getByText("历次运行的交付文件（累计）").closest("details")!;
  expect(files.open).toBe(false);
  expect(files.textContent).toContain("old.txt");
});

it("retires a pending retry preflight before leaving the owner session", async () => {
  let resolve!: (result: Response) => void;
  let waiting = false;
  const writes: string[] = [];
  const s = open(
    () => plan,
    (p, i) => {
      if (i?.method === "POST") writes.push(p);
      if (p === base && waiting)
        return new Promise<Response>((done) => {
          resolve = done;
        });
    },
  );
  fireEvent.click(await s.findByText("入账", { selector: ".dag-row b" }));
  fireEvent.click(s.getByText("重试子任务"));
  waiting = true;
  fireEvent.click(s.getByText("确认重试"));
  await waitFor(() => expect(resolve).toBeTypeOf("function"));
  act(() => window.dispatchEvent(new Event("expired")));
  await s.findByLabelText("用户名");
  await act(async () => resolve(ok({ dags: [plan] })));
  expect(writes).toEqual([]);
  expect(s.queryByText("批次核对")).toBeNull();
});

it("distinguishes an unselected turn from a worker actually waiting to start", () => {
  const node = { ...plan.nodes[0], status: "running" as const };
  const waiting = snapshot([{ ...failed, state: "running", startedAt: null }], []);
  expect(nodeStatus(plan, node)).toBe("启动状态未知");
  expect(nodeStatus(plan, node, { ...waiting, turnId: "different" })).toBe("启动状态未知");
  expect(nodeStatus(plan, node, waiting)).toBe("等待启动");
});

it("uses the newly admitted run status while the previous messages are still displayed", async () => {
  let pending: ((r: Response) => void) | undefined;
  let admitted = false;
  const next = { ...replacement, status: "running" as const };
  const s = open(
    () => (admitted ? next : plan),
    (p) => {
      if (p === base + "/retry") {
        admitted = true;
        return ok({ dags: [next] });
      }
      if (admitted && p.includes("/messages"))
        return new Promise<Response>((resolve) => {
          pending = resolve;
        });
    },
  );
  fireEvent.click(await s.findByText("入账", { selector: ".dag-row b" }));
  fireEvent.click(s.getByText("重试子任务"));
  fireEvent.click(s.getByText("确认重试"));
  await waitFor(() => expect(pending).toBeTypeOf("function"));
  expect(s.queryByText("第 2 次运行 · 已完成")).toBeNull();
  expect(s.getByText("第 2 次运行 · 执行中")).toBeTruthy();
  await act(async () => pending!(ok({ messages: [row] })));
});

it("keeps files from both summaries in a cumulative section in chat and graph", async () => {
  const artifacts = ["old.txt", "new.txt"].map((name, i) => ({ name, size: 10, artifactId: String(i) }));
  const data = snapshot([{ ...primary("succeeded"), mode: "summary", version: 1 }], []);
  const s = open(
    () => replacement,
    (p) => {
      if (p.includes("/messages"))
        return ok({
          messages: [
            { ...row, status: "succeeded", artifacts },
            { ...row, role: "assistant", text: "计划" },
            { ...row, role: "assistant", text: "此前汇总", artifacts: [artifacts[0]] },
            { ...row, role: "assistant", text: "本次汇总", artifacts: [artifacts[1]] },
          ],
        });
      if (p.endsWith("/execution")) return ok(data);
    },
  );
  const verify = (summary: HTMLElement) => {
    const details = summary.closest("details")!;
    expect(details.open).toBe(false);
    expect(details.closest(".node-result")).toBeNull();
    fireEvent.click(summary);
    expect(
      within(details)
        .getAllByRole("link")
        .map((link) => link.getAttribute("href")),
    ).toEqual(["/api/artifacts/0", "/api/artifacts/1"]);
  };
  const title = "历次运行的交付文件（累计）";
  verify(await s.findByText(title));
  fireEvent.click(s.getByLabelText("查看任务 1 的运行图"));
  const graph = within(await s.findByRole("region", { name: "节点详情" }));
  verify(await graph.findByText(title));
});

it("keeps a missing historical delivery unknown and separates preflight failures from billed attempts", async () => {
  const data = snapshot(
    [{ ...failed, error: "model_token_budget_exhausted" }],
    [{ ...view.rounds[0], reason: "invalid_tool_arguments" }],
  );
  const s = open(
    () => replacement,
    (p) => (p.endsWith("/execution") ? ok(data) : undefined),
  );
  fireEvent.click(await s.findByLabelText("查看任务 1 的运行图"));
  const panel = await s.findByRole("region", { name: "节点详情" });
  expect(panel.textContent).toMatch(/输入来源.*未记录/);
  expect(panel.textContent).not.toContain("本轮原始消息");
  expect(panel.querySelector("p.event-warning")?.textContent).toMatch(/额度不足/);
  expect(panel.querySelector("p.event-warning")?.textContent).not.toContain("参数无效");
});

it("reports failed delivery despite a successful physical turn, keeping repair and history separate", async () => {
  const worker: DagView["nodes"][number] = {
    ...plan.nodes[0],
    attempt: 2,
    inputs: ["lines:1-2"],
    tools: ["write_output"],
    outputs: [{ name: "ledger.csv", type: "csv", required: true }],
    repair: true,
    validation: "failed",
    error: "delivery_columns",
    history: [{ attempt: 1, status: "failed", validation: "failed", error: "delivery_missing" }],
  };
  const data = snapshot(
    [
      {
        ...failed,
        physicalState: "succeeded",
        attempt: 2,
        repair: true,
        validation: "failed",
        error: "delivery_columns",
        source: "root_user",
      },
    ],
    [],
  );
  const s = open(
    () => ({ ...plan, nodes: [worker, plan.nodes[1]] }),
    (p) => (p.endsWith("/execution") ? ok(data) : undefined),
  );
  fireEvent.click(await s.findByText("入账", { selector: ".dag-row b" }));
  const detail = document.querySelector<HTMLElement>(".dag-detail")!;
  await waitFor(() => expect(detail.textContent).toContain("执行成功，交付校验失败"));
  expect(detail.textContent).toMatch(/自动纠正.*缺少必需列/);
  fireEvent.click(within(detail).getByRole("button", { name: /历史.*第 1 次/ }));
  expect(detail.querySelector(".past-attempt")!.textContent).toContain("缺少必需文件");
  fireEvent.click(s.getByText("重试子任务"));
  expect(detail.textContent).not.toContain("将传入本轮原始消息");
  fireEvent.click(await s.findByLabelText("查看任务 1 的运行图"));
  const info = await s.findByRole("region", { name: "节点详情" });
  expect(info.textContent).toMatch(/自动纠正.*交付校验失败.*缺少必需列/);
  expect(info.textContent).toContain("ledger.csv");
  expect(info.textContent).toContain("至少 1 行");
  expect(info.textContent).not.toMatch(/项目快照|随附文件|全文/);
  expect(within(info).queryByRole("link")).toBeNull();
});

it.each([
  ["replan", "已选择重新规划，本版未派发"],
  ["unknown", "原因未记录"],
])("explains skipped nodes after a failed replacement in chat and graph (%s)", async (decision, reason) => {
  const proposal: DagView = {
    ...plan,
    status: "failed",
    nodes: plan.nodes.map((n) => ({ ...n, status: "skipped", error: undefined, retryable: false })),
  };
  const data = snapshot(
    [
      // A different version's decision must not supply a reason for this one.
      { ...primary(), id: "oldGate", version: 2, role: "decision", state: "direct" },
      ...(decision === "replan"
        ? [{ ...primary(), id: "gate", version: 1, role: "decision" as const, state: "replan" as const }]
        : []),
      { ...failed, id: "worker", state: "skipped", error: undefined },
      { ...failed, id: "review", nodeId: "Audit", role: "reviewer", state: "skipped", error: undefined },
    ],
    [],
    { edges: [{ from: "worker", to: "review", kind: "dependency" }] },
  );
  const s = open(
    () => proposal,
    (p) => (p.endsWith("/execution") ? ok(data) : undefined),
  );
  for (const title of ["入账", "复核"]) {
    fireEvent.click(await s.findByText(title, { selector: ".dag-row b" }));
    await waitFor(() =>
      expect(document.querySelector(".dag-detail .node-issue")?.textContent).toContain(reason),
    );
    expect(document.querySelector(".dag-detail .node-issue")?.textContent).not.toMatch(
      /上游|入账.*已跳过|直接回答/,
    );
  }
  fireEvent.click(s.getByLabelText("查看任务 1 的运行图"));
  const graph = within(await s.findByRole("dialog", { name: "运行图" }));
  const canvas = within(graph.getByRole("group", { name: "运行图画布" }));
  for (const title of ["入账", "复核"]) {
    fireEvent.click(await canvas.findByRole("button", { name: new RegExp(title + ".*已跳过") }));
    const warning = graph.getByRole("region", { name: "节点详情" }).querySelector("p.event-warning");
    expect(warning?.textContent).toContain(reason);
    expect(warning?.textContent).not.toMatch(/上游|入账.*已跳过|直接回答/);
  }
});

it("renders a legacy coarse proposal denial honestly in chat after reload", async () => {
  const node = { ...primary("failed"), error: "internal_error" };
  const r = round(1, 1, 2, "prepare_dag", { reason: "tool_not_allowed", adapter: "rejected" });
  const s = start(p => p.includes("/messages") ? ok({ messages: [{ ...row, status: "failed" }] })
    : p.endsWith("/execution") ? ok(snapshot([node], [r])) : undefined);
  await s.findByText(/计划提议.*具体原因未记录.*tool_not_allowed/, { selector: "article p" });
  expect(s.queryByText("Internal error")).toBeNull();
});

it("never attaches an old rejection to a different outcome, a later accepted call or a truncated page", async () => {
  const { failure } = await import("../src/execution/attempts");
  const node = { ...primary("failed"), error: "internal_error" };
  const r = round(1, 1, 2, "prepare_dag", { reason: "tool_not_allowed", adapter: "rejected" });
  const later = round(2, 3, 4, "message", { adapter: "accepted" });
  expect(failure(snapshot([node], [r]), node)).toContain("tool_not_allowed");
  expect(failure(snapshot([node], [r]), node, "delivery_csv")).not.toContain("prepare_dag");
  expect(failure(snapshot([node], [r, later]), node)).not.toContain("tool_not_allowed");
  expect(failure(snapshot([node], [r], { nextCursor: "1" }), node)).not.toContain("tool_not_allowed");
});
