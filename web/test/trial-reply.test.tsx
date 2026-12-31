import { act, fireEvent, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import { examplePlan, examples } from "../../src/contracts/examples";
import { draft } from "../../src/contracts/dag";
import type { DagView } from "../src/api/client";
import { ok, row, Socket, start } from "./fixture";

const example = examples[0];
const plan = draft.parse(examplePlan(example, example.summary));
const completed: DagView = {
  ...plan,
  exampleId: example.exampleId,
  turnId: row.turnId,
  version: 1,
  run: 1,
  digest: "a".repeat(64),
  status: "completed",
  createdAt: 1,
  expiresAt: 2,
  nodes: plan.nodes.map((n) => ({
    ...n,
    status: "succeeded",
    attempt: n.id === "join" ? 2 : 1,
    history: n.id === "join" ? [{ attempt: 1, status: "failed" }] : undefined,
  })),
};
const join = "搜索 8%，推荐 5%。\n搜索高 3 个百分点。";
const envelope = {
  title: "对比渠道转化",
  version: 1,
  results: [
    { id: "alpha", status: "succeeded", output: "搜索 16 ÷ 200 = 8%" },
    { id: "beta", status: "succeeded", output: "推荐 15 ÷ 300 = 5%" },
    { id: "join", status: "succeeded", output: join },
  ],
};
const original = JSON.stringify(envelope);
const base = "/api/threads/abc/dags/one/1/nodes/";
const paths = ["alpha?attempt=1", "beta?attempt=1", "join?attempt=2"].map((path) => base + path);
const detail = (text: string) => ({ text, nextCursor: null, activities: [], artifacts: [] });
const reply = () => document.querySelector("article > .response")?.textContent;

function open(
  state: { plan: DagView; text: string | string[]; status?: string },
  read?: (index: number, signal?: AbortSignal | null) => Response | Promise<Response> | undefined,
) {
  const reads: string[] = [];
  const screen = start((path, init) => {
    if (path.includes("/messages")) {
      const user = { ...row, text: example.title + "。" + example.summary, status: state.status ?? "succeeded" };
      const texts = Array.isArray(state.text) ? state.text : [state.text];
      const replies = texts.map((text) => ({ ...user, role: "assistant", text }));
      return ok({ messages: [user, ...replies], nextCursor: null });
    }
    if (path.endsWith("/dags")) return ok({ dags: [state.plan] });
    if (path.includes("/nodes/")) {
      reads.push(path);
      const index = paths.indexOf(path);
      if (index < 0) return ok({}, 404);
      return read?.(index, init?.signal) ?? ok(detail(envelope.results[index].output));
    }
  });
  return { screen, reads };
}

it("shows only the released join after checking all current attempts and keeps the exact original expandable", async () => {
  const late = Promise.withResolvers<Response>();
  const { screen, reads } = open({ plan: completed, text: original }, (i) =>
    i === 2 ? late.promise : undefined,
  );
  await waitFor(() => expect(reads.sort()).toEqual(paths));
  expect(reply()).toBe(original);
  await act(async () => late.resolve(ok(detail(join))));
  expect(reply()).toBe(join);
  const summary = screen.getByText("查看原始回复");
  const disclosure = summary.closest("details")!;
  expect(disclosure.open).toBe(false);
  fireEvent.click(summary);
  expect(disclosure.open).toBe(true);
  expect(disclosure.querySelector("code")?.textContent).toBe(original);
  await act(async () => fireEvent(document, new Event("visibilitychange")));
  expect(reads).toHaveLength(3);
  expect(disclosure.open).toBe(true);
});

it("never folds an envelope split across two assistant messages under the same root", async () => {
  const split = original.indexOf('"results"');
  const { screen, reads } = open({ plan: completed, text: [original.slice(0, split), original.slice(split)] });
  await screen.findByText(example.title);
  expect(reply()).toBe(original);
  expect(screen.queryByText("查看原始回复")).toBeNull();
  expect(reads).toEqual([]);
});

it.each([
  ["plain", "本次比较已完成"],
  ["other JSON", '{"reply":"保留"}'],
  ["malformed", original.slice(0, -1)],
  ["extra text", original + " 附言"],
  ["extra field", JSON.stringify({ ...envelope, note: "保留" })],
  ["duplicate keys", original.replace('"version":', '"version":2,"version":')],
  ["wrong version", JSON.stringify({ ...envelope, version: 2 })],
  ["wrong title", original.replace("对比渠道转化", "比较扩容方案")],
  ["wrong node", original.replace("beta", "alpha")],
  ["failed", original.replace("succeeded", "failed")],
  ["extra result data", original.replace('"output"', '"note":"保留","output"')],
  ["empty join", original.replace(JSON.stringify(join), '""')],
])("keeps %s visible without loading any node", async (_, text) => {
  const { screen, reads } = open({ plan: completed, text });
  await screen.findByText(example.title);
  expect(reply()).toBe(text);
  expect(reads).toEqual([]);
});

it.each([
  { exampleId: "capacity-v1" as const },
  { status: "resuming" as const },
  { status: "failed" as const },
  { turnId: "other" },
  { digest: "" },
  { nodes: completed.nodes.map((n) => (n.id === "join" ? { ...n, dependsOn: [] } : n)) },
  {
    nodes: completed.nodes.map((n) =>
      n.id === "join" ? { ...n, history: [{ attempt: 2, status: "failed" as const }] } : n,
    ),
  },
  { nodes: completed.nodes.map((n) => (n.id === "alpha" ? { ...n, publication: "held" as const } : n)) },
  { nodes: completed.nodes.map((n) => (n.id === "join" ? { ...n, status: "skipped" as const } : n)) },
  { nodes: completed.nodes.map((n) => (n.id === "join" ? { ...n, attempt: 1 } : n)) },
])("retains raw replies for unrelated, stale or unfinished plan %#", async (change) => {
  const { reads } = open({ plan: { ...completed, ...change }, text: original });
  await waitFor(() => expect(reply()).toBe(original));
  expect(reads).toEqual([]);
});

it.each([
  [0, detail("其他分支")],
  [2, detail("其他结果")],
  [2, detail("")],
  [2, { ...detail(join), nextCursor: "1.0" }],
  [2, null],
] as const)("never folds mismatched, withheld, partial or unavailable evidence %#", async (index, data) => {
  const { reads } = open({ plan: completed, text: original }, (i) =>
    i === index ? ok(data, data ? 200 : 404) : undefined,
  );
  await waitFor(() => expect(reads).toHaveLength(3));
  expect(reply()).toBe(original);
});

it("waits for committed completion, ignores duplicate frames and retires reads when proposal identity changes", async () => {
  const state = { plan: completed, text: "", status: "running" };
  const late = Promise.withResolvers<Response>();
  let first: AbortSignal | null | undefined;
  const { reads } = open(state, (i, signal) => {
    if (i === 2 && !first) {
      first = signal;
      return late.promise;
    }
    if (i === 2) return ok(detail("已更新"));
  });
  await waitFor(() => expect(reply()).toBe(""));
  const frame = { turnId: row.turnId, cursor: 1, event: { type: "public_text_delta", delta: original } };
  act(() => {
    Socket.current.emit(frame);
    Socket.current.emit(frame);
  });
  expect(reply()).toBe(original);
  expect(reads).toEqual([]);
  state.status = "succeeded";
  state.text = original;
  fireEvent(document, new Event("visibilitychange"));
  await waitFor(() => expect(reads).toHaveLength(3));
  state.plan = { ...completed, digest: "b".repeat(64) };
  fireEvent(document, new Event("visibilitychange"));
  await waitFor(() => expect(reads).toHaveLength(6));
  expect(first?.aborted).toBe(true);
  await act(async () => late.resolve(ok(detail(join))));
  expect(reply()).toBe(original);
});

it("keeps ordinary model proposal cards and their subsequent assistant JSON separate", async () => {
  const reads: string[] = [];
  const screen = start((path) => {
    if (path.includes("/messages")) {
      const user = { ...row, status: "succeeded" };
      return ok({
        messages: [
          user,
          { ...user, role: "assistant", text: "由历史卡片展示" },
          { ...user, role: "assistant", text: original },
        ],
        nextCursor: null,
      });
    }
    if (path.endsWith("/dags")) return ok({ dags: [{ ...completed, exampleId: undefined }] });
    if (path.includes("/nodes/")) reads.push(path);
  });
  await screen.findByText(example.title);
  expect(reply()).toBe(original);
  expect(screen.queryByText("由历史卡片展示")).toBeNull();
  expect(reads).toEqual([]);
});

it("does not treat a manual rerun's history as a single current result", async () => {
  const { screen, reads } = open({ plan: { ...completed, run: 2 }, text: original });
  await screen.findByText(/回复记录（含历史/);
  expect(reply()).toBe(original);
  expect(reads).toEqual([]);
});
