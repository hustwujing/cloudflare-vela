import { it, expect } from "vitest";
import { fireEvent, act, waitFor } from "@testing-library/react";
import { start, ok, row, Socket } from "./fixture";

const plan = {
  turnId: "one",
  version: 1,
  digest: "a".repeat(64),
  title: "并行分析",
  status: "awaiting_confirmation",
  expiresAt: Date.now() + 60000,
  nodes: [
    { id: "end", title: "汇总", task: "综合分析", dependsOn: ["first"], status: "pending" },
    { id: "first", title: "准备", task: "准备资料", dependsOn: [], status: "pending" },
  ],
};
const base = "/api/threads/abc/dags";
const second = { ...plan, version: 2, digest: "b".repeat(64), title: "重写分析" };
function open(handler: Parameters<typeof start>[0]) {
  return start((p, i) =>
    p.includes("messages") ? ok({ messages: [row], nextCursor: null }) : handler(p, i),
  );
}

it("binds feedback to displayed digest and version, never posting a new turn", async () => {
  const writes: unknown[] = [];
  const s = open((p, i) => {
    if (i?.method === "POST") {
      writes.push([p, JSON.parse(String(i.body)), new Headers(i.headers).get("Idempotency-Key")]);
      return ok({ dags: [{ ...plan, status: "revised", feedback: "重写" }, second] });
    }
    if (p === base) return ok({ dags: [plan] });
  });
  await s.findByText("并行分析");
  fireEvent.click(s.getByText("提出修改"));
  const input = s.getByLabelText("消息");
  fireEvent.change(input, { target: { value: "字".repeat(301) } });
  expect(s.getByLabelText("发送").hasAttribute("disabled")).toBe(true);
  fireEvent.change(input, { target: { value: " 重写 " } });
  fireEvent.click(s.getByLabelText("发送"));
  await s.findByText("重写分析");
  expect(s.getAllByText("确认执行")).toHaveLength(1);
  expect(writes).toEqual([
    [
      base + "/revise",
      { turnId: "one", version: 1, digest: plan.digest, text: "重写" },
      expect.stringMatching(/^[\w-]{36}$/),
    ],
  ]);
});

it("refreshes a stale approval and keeps a previous draft from applying to another version", async () => {
  let changed = false,
    refreshFailed = false;
  const s = open((p) => {
    if (p === base && changed && !refreshFailed) {
      refreshFailed = true;
      return ok({}, 503);
    }
    if (p === base) return ok({ dags: changed ? [{ ...plan, status: "revised" }, second] : [plan] });
    if (p === base + "/confirm") {
      changed = true;
      return ok({ code: "stale_generation" }, 409);
    }
  });
  await s.findByText("并行分析");
  fireEvent.click(s.getByText("确认执行"));
  await s.findByText(/计划状态已变化/);
  expect(s.getByText("确认执行").hasAttribute("disabled")).toBe(true);
  await waitFor(() => expect(refreshFailed).toBe(true));
  expect(s.getByText("确认执行").hasAttribute("disabled")).toBe(true);
  act(() => Socket.current.emit({ cursor: 1, turnId: "one", event: { type: "execution_terminal" } }));
  await s.findByText("重写分析", {}, { timeout: 2500 });
  expect(s.getByText("确认执行").hasAttribute("disabled")).toBe(false);
  fireEvent.click(s.getByText("提出修改"));
  fireEvent.change(s.getByLabelText("消息"), { target: { value: "再改" } });
  changed = false;
  act(() => Socket.current.emit({ cursor: 2, turnId: "one", event: { type: "execution_terminal" } }));
  await s.findByText(/草稿对应的计划已变化/);
  expect(s.getByLabelText("发送").hasAttribute("disabled")).toBe(true);
});

it("renders node data as text, accepting download URLs only under the selected node", async () => {
  const path = base + "/one/1/nodes/first";
  const s = open((p) => {
    if (p === base)
      return ok({
        dags: [
          { ...plan, status: "completed", nodes: plan.nodes.map((n) => ({ ...n, status: "succeeded" })) },
        ],
      });
    if (p === path)
      return ok({
        text: "<b>未转义</b>",
        activities: [{ label: "写入文件", completed: true }],
        artifacts: [
          { artifactId: "0", url: path + "/artifacts/0", name: "a.txt", size: 3, expiresAt: plan.expiresAt },
          {
            artifactId: "1",
            url: "https://example.org/a",
            name: "b.txt",
            size: 3,
            expiresAt: plan.expiresAt,
          },
        ],
      });
  });
  fireEvent.click(await s.findByText("准备"));
  await s.findByText("<b>未转义</b>");
  expect(s.getByRole("link").getAttribute("href")).toBe(path + "/artifacts/0");
});

it("allows an independent draft while the primary revises a plan", async () => {
  const s = open((p) => (p === base ? ok({ dags: [{ ...plan, status: "revising" }] }) : undefined));
  await s.findByText("并行分析");
  fireEvent.change(s.getByLabelText("消息"), { target: { value: "补充意见" } });
  expect(s.getByLabelText("发送").hasAttribute("disabled")).toBe(false);
  expect(s.getByText("停止本组")).toBeTruthy();
});

it("streams the primary continuation once after a committed proposal", async () => {
  const s = start((p) =>
    p.includes("messages")
      ? ok({
          messages: [row, { ...row, role: "assistant", text: "方案" }],
          nextCursor: null,
        })
      : p === base
        ? ok({ dags: [{ ...plan, status: "resuming" }] })
        : undefined,
  );
  await s.findByText("并行分析");
  act(() =>
    Socket.current.emit({
      cursor: 1,
      turnId: "one",
      event: { type: "public_text_delta", delta: "方案正在汇总" },
    }),
  );
  await s.findByText("正在汇总");
});

it("discards late decision responses after changing identity", async () => {
  let finish!: (response: Response) => void;
  let signal: AbortSignal | null | undefined;
  const s = open((p, i) => {
    if (p === base) return ok({ dags: [plan] });
    if (p === base + "/confirm") {
      signal = i?.signal;
      return new Promise<Response>((resolve) => (finish = resolve));
    }
  });
  fireEvent.click(await s.findByText("确认执行"));
  act(() => window.dispatchEvent(new Event("expired")));
  await s.findByLabelText("用户名");
  expect(signal?.aborted).toBe(true);
  await act(async () => finish(ok({ dags: [second] })));
  expect(s.queryByText("重写分析")).toBeNull();
});

it("shows paged reviewer activity and usage for this version without exposing raw review receipts", async () => {
  const s = open((p) => {
    if (p === base)
      return ok({
        dags: [
          {
            ...plan,
            status: "completed",
            nodes: [
              {
                ...plan.nodes[0],
                role: "reviewer",
                status: "succeeded",
                review: { feedback: "符合要求", candidate: "a".repeat(64), verdict: "approve" },
              },
              { ...plan.nodes[1], publication: "approved", status: "succeeded" },
            ],
          },
        ],
      });
    const detail = base + "/one/1/nodes/end";
    if (p === detail)
      return ok({
        text: "raw review data",
        artifacts: [],
        activities: [{ label: "Reading file", completed: true }],
        nextCursor: "next/page",
      });
    if (p === detail + "?cursor=next%2Fpage")
      return ok({
        text: "raw receipt",
        artifacts: [],
        activities: [{ label: "核对完成", completed: true }],
        nextCursor: null,
      });
    const counts = {
      consumed: 42,
      requests: 1,
      estimated: 0,
      pending: 0,
      ordinary: 42,
      cached: 0,
      cacheWrite: 0,
      output: 0,
      microUsd: 0,
      heldMicroUsd: 0,
    };
    if (p.endsWith("/usage"))
      return ok({
        turnId: "one",
        ...counts,
        remaining: 1999958,
        limit: 2000000,
        nodes: [
          { ...counts, nodeId: "end", version: 1 },
          { ...counts, nodeId: "end", version: 2, consumed: 27 },
        ],
      });
  });
  fireEvent.click(await s.findByText("汇总"));
  await s.findByText(/核对完成/);
  expect(s.getByText(/读取文件/)).toBeTruthy();
  expect(s.queryByText(/raw/)).toBeNull();
  fireEvent.click(s.getByText("子任务用量"));
  await s.findByText(/已用 42/);
  expect(s.queryByText(/已用 27/)).toBeNull();
});

it("keeps superseded feedback available to copy after leaving a thread without sending it to the replacement", async () => {
  let changed = false;
  const s = open((p) => {
    if (p === "/api/threads")
      return ok({
        threads: [
          { threadId: "abc", title: "接口设计", createdAt: 0, updatedAt: 0 },
          { threadId: "xyz", title: "查询数据", createdAt: 1, updatedAt: 1 },
        ],
      });
    if (p === base) return ok({ dags: changed ? [{ ...plan, status: "revised" }, second] : [plan] });
  });
  fireEvent.click(await s.findByText("提出修改"));
  fireEvent.change(s.getByLabelText("消息"), { target: { value: "旧意见" } });
  fireEvent.click(s.getByText("查询数据"));
  await s.findByLabelText("消息");
  changed = true;
  fireEvent.click(s.getByText("接口设计"));
  await s.findByText("重写分析");
  fireEvent.click(s.getByText(/已失效的修改草稿/));
  const copy = s.getByLabelText("历史修改意见") as HTMLTextAreaElement;
  expect(copy.readOnly).toBe(true);
  expect(copy.value).toBe("旧意见");
  fireEvent.click(s.getByText("提出修改"));
  expect((s.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");
  expect(s.getByLabelText("发送").hasAttribute("disabled")).toBe(true);
});

it("uses the last worker detail page as authoritative for downloads", async () => {
  const path = base + "/one/1/nodes/first";
  const page = (name: string, nextCursor: string | null) =>
    ok({
      text: name,
      activities: [],
      nextCursor,
      artifacts: [{ artifactId: "0", url: path + "/artifacts/0", name, size: 5, expiresAt: plan.expiresAt }],
    });
  const s = open((p) => {
    if (p === base)
      return ok({
        dags: [
          { ...plan, status: "completed", nodes: plan.nodes.map((n) => ({ ...n, status: "succeeded" })) },
        ],
      });
    if (p === path) return page("stale.txt", "next");
    if (p === path + "?cursor=next") return page("released.txt", null);
  });
  fireEvent.click(await s.findByText("准备"));
  await s.findByText("stale.txtreleased.txt");
  expect(s.getByRole("link").getAttribute("aria-label")).toBe("released.txt");
});

it.each([
  ["直接回答", "direct", "resuming"],
  ["重新规划", "replan", "revising"],
  ["拒绝计划", "reject", "rejected"],
])("pins %s to the reviewed proposal without sending either draft", async (label, action, status) => {
  const writes: unknown[] = [];
  let current = plan;
  const s = open((p, i) => {
    if (p === base) return ok({ dags: [current] });
    if (i?.method === "POST") {
      writes.push([p, JSON.parse(String(i.body)), new Headers(i.headers).get("Idempotency-Key")]);
      current = { ...plan, status };
      return ok({ dags: [current] });
    }
  });
  const input = (await s.findByLabelText("消息")) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "下一个问题" } });
  fireEvent.click(await s.findByText("提出修改"));
  fireEvent.change(input, { target: { value: "待定意见" } });
  fireEvent.click(s.getByText("返回对话"));
  const button = s.getByRole("button", { name: label });
  expect(s.getByText(/不再调用模型/)).toBeTruthy();
  expect(s.getByText(/新计划需确认/)).toBeTruthy();
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(s.queryByRole("button", { name: label })).toBeNull());
  expect(writes).toEqual([
    [
      base + "/" + action,
      { turnId: "one", version: 1, digest: plan.digest },
      expect.stringMatching(/^[\w-]{36}$/),
    ],
  ]);
  expect(input.value).toBe("下一个问题");
  expect((s.getByLabelText("历史修改意见") as HTMLTextAreaElement).value).toBe("待定意见");
});

it("shows the exact materials and delivery limits before approval, including zero rows and scoped tools", async () => {
  const proposal = {
    ...plan,
    summaryFile: "brief.txt",
    nodes: [
      {
        ...plan.nodes[0],
        inputs: ["lines:3-6", "attachments", "upstream:first"],
        tools: ["ask_user", "run_shell", "write_file"],
        tokenLimit: 50000,
        outputs: [
          { name: "data/sales.csv", type: "csv", required: true, minRows: 0, columns: ["日期", "金额"] },
          { name: "log.json", type: "json", required: false },
        ],
      },
      { ...plan.nodes[1], inputs: [], tools: [], outputs: [] },
    ],
  };
  const s = open((p) => (p === base ? ok({ dags: [proposal] }) : undefined));
  const card = await s.findByRole("region", { name: "协作计划 V1" });
  fireEvent.click(s.getByText("汇总"));
  for (const literal of [
    "综合分析",
    "第 3–6 行",
    "随附文件",
    "准备",
    "upstream:first",
    "read_source",
    "ask_user",
    "run_shell",
    "单独批准",
    "50,000",
    "30 分钟",
    "自动纠正",
    "手动重试",
    "brief.txt",
    "4096",
    "256 KiB",
    "2048",
    "data/sales.csv",
    "必需",
    "至少 0 行",
    "日期",
    "金额",
    "log.json",
    "可选",
    "JSON",
  ])
    expect(card.textContent).toContain(literal);
  expect(card.textContent).not.toMatch(/全文|项目快照/);
  fireEvent.click(s.getByText("准备", { selector: ".dag-row b" }));
  const detail = card.querySelector(".dag-detail")!;
  expect(detail.textContent).toMatch(/无额外材料.*无工具.*不允许交付文件/);
  expect(detail.textContent).not.toMatch(/read_source|ask_user|run_shell|原始消息/);
});

it("separates fixed reviewer powers from a legacy worker's read-only source access", async () => {
  const mixed = {
    ...plan,
    nodes: [
      { ...plan.nodes[0], role: "reviewer", inputs: [], tools: [] },
      { ...plan.nodes[1], source: "root_user" },
    ],
  };
  const s = open((p) => (p === base ? ok({ dags: [mixed] }) : undefined));
  fireEvent.click(await s.findByText("汇总"));
  const contract = () => document.querySelector<HTMLElement>(".dag-detail .node-contract")!.textContent;
  expect(contract()).toMatch(/候选结果.*list_files.*read_file.*inspect_candidates.*submit_review/);
  expect(contract()).not.toMatch(/read_source|ask_user|write_file|run_shell/);
  fireEvent.click(s.getByText("准备", { selector: ".dag-row b" }));
  expect(contract()).toContain("read_source");
  expect(contract()).not.toMatch(/list_files|read_file|inspect_candidates|submit_review/);
});

it("identifies the exact review candidate when upstream titles collide", async () => {
  const proposal = {
    ...plan,
    nodes: [
      { ...plan.nodes[1], id: "north", title: "月报" },
      { ...plan.nodes[1], id: "south", title: "月报" },
      { ...plan.nodes[0], role: "reviewer", dependsOn: ["south"], inputs: [], tools: [] },
    ],
  };
  const s = open((p) => (p === base ? ok({ dags: [proposal] }) : undefined));
  fireEvent.click(await s.findByText("汇总"));
  for (const key of ["等待", "材料"]) {
    const description = s.getByText(key, { selector: ".node-contract dt" }).nextElementSibling;
    expect(description?.textContent).toContain("月报（south）");
    expect(description?.textContent).not.toContain("north");
  }
});
