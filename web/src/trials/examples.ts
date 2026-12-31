import { ChartNoAxesCombined, Layers, MessagesSquare, Rocket } from "lucide-react";
import type { Message } from "../api/client";
import { inboxPath } from "../../../src/contracts/project";

import { examples } from "../../../src/contracts/examples";

const icons = {
  "conversion-v1": ChartNoAxesCombined,
  "feedback-v1": MessagesSquare,
  "release-v1": Rocket,
  "capacity-v1": Layers,
};
export const trials = examples.map(example => ({ ...example, Icon: icons[example.exampleId] }));
export type Trial = (typeof trials)[number];

// Historical messages only. Never send a generated plan as chat text.
function lead(sample: Trial) {
  return sample.title + "。请安排两个 Agent 并行分析附件，待我确认后执行。";
}

const instructions = [
  "Delegate once. First call prepare_dag. Copy all fields of these JSON arguments exactly. Do not use other tools.",
  "After completion summarize the results in Chinese as plain text. Do not use tools.",
].join("\n");

export function legacyTrialPrompt(sample: Trial, summary: string) {
  const workers = sample.branches.map((branch, i) => ({
    id: i ? "beta" : "alpha",
    title: branch.title,
    task: "用 read_file 读取 " + inboxPath("current", i, branch.name) + "。" + (sample.exampleId === "conversion-v1"
      ? "用下单人数除以访客数，给出" + (i ? "推荐" : "搜索") + "转化率和算式。" : branch.task),
    dependsOn: [],
    inputs: ["attachments"],
    tools: ["read_file"],
    outputs: [],
    role: "worker",
    tokenLimit: 50000,
  }));
  const join = {
    id: "join",
    title: "汇总结果",
    task: "仅根据两份上游结果汇总，不使用工具。" + summary,
    dependsOn: ["alpha", "beta"],
    inputs: ["upstream:alpha", "upstream:beta"],
    tools: [],
    outputs: [],
    role: "worker",
    tokenLimit: 50000,
  };
  const plan = { title: sample.title, summaryFile: "", nodes: [...workers, join] };
  return [lead(sample) + summary, instructions, JSON.stringify(plan)].join("\n");
}

// Fold only the exact generated suffix. Even a one-character edit to the
// plan, missing attachment or extra message text leaves the entire text visible.
export function trialParts({ text, attachments }: Message) {
  if (attachments?.length !== 2) return;
  const sample = trials.find((item) => text.startsWith(lead(item)));
  if (
    !sample ||
    !sample.branches.every(({ name, data }, i) => {
      const file = attachments[i];
      return (
        file.used &&
        file.status === "ready" &&
        !file.project &&
        file.name === name &&
        file.size === new TextEncoder().encode(data).length
      );
    })
  )
    return;
  const split = text.lastIndexOf("\n" + instructions + "\n");
  if (split < 0) return;
  const summary = text.slice(lead(sample).length, split);
  if (!summary || summary.length > 200 || summary.trim() !== summary || legacyTrialPrompt(sample, summary) !== text)
    return;
  return { visible: text.slice(0, split), details: text.slice(split + 1) };
}
