import { inboxPath } from "./project.ts";

export const examples = [
  {
    title: "对比渠道转化",
    exampleId: "conversion-v1",
    description: "搜索和推荐，哪个渠道的下单率更高？",
    branches: [
      {
        title: "搜索渠道",
        name: "search.csv",
        data: "渠道,访客数,下单人数\n搜索,200,16\n",
        task: "用下单人数除以访客数，用一行完整算式写明搜索渠道转化率（下单人数 ÷ 访客数 = 百分比），代入实际数字。",
      },
      {
        title: "推荐渠道",
        name: "feed.csv",
        data: "渠道,访客数,下单人数\n推荐,300,15\n",
        task: "用下单人数除以访客数，用一行完整算式写明推荐渠道转化率（下单人数 ÷ 访客数 = 百分比），代入实际数字。",
      },
    ],
    summary: "用中文纯文本列出搜索和推荐各自的下单转化率。明确写出哪个渠道比哪个渠道高多少个百分点，并给出差值算式。",
  },
  {
    title: "梳理用户反馈",
    exampleId: "feedback-v1",
    description: "合并工单和评论，找出最急需解决的问题。",
    branches: [
      {
        title: "客服工单",
        name: "tickets.txt",
        data: "T1 支付后订单消失，无法取货。\nT2 首页文字太小。\nT3 找不到已付款的订单，无法取货。\n",
        task: "归并同类工单，列出问题、编号和影响。",
      },
      {
        title: "商店评论",
        name: "reviews.txt",
        data: "R1 付款后找不到订单，取不了货。\nR2 希望能调大首页字号。\n",
        task: "逐条提取评论中的问题、编号和影响。",
      },
    ],
    summary: "合并同类反馈，列出各问题的总条数和编号。优先处理阻碍取货的问题。",
  },
  {
    title: "评估版本发布",
    exampleId: "release-v1",
    description: "核对测试和客服记录，判断能否上线。",
    branches: [
      {
        title: "回归测试",
        name: "qa.txt",
        data: "版本 2.4\nQ1 登录通过。\nQ2 弱网支付重试出现重复扣款，未修复。\nQ3 退款通过。\n",
        task: "列出未通过的测试编号、风险及修复状态。",
      },
      {
        title: "客服记录",
        name: "support.txt",
        data: "版本 2.4 灰度反馈\nS1 弱网重复扣款 3 例，仍在核实。\nS2 图标错位 1 例，已解决。\n",
        task: "列出未解决问题的编号、现象和例数。",
      },
    ],
    summary: "若存在未解决的扣款问题则暂缓发布。说明结论、两侧证据和复测重点。",
  },
  {
    title: "比较扩容方案",
    exampleId: "capacity-v1",
    description: "算出容量和月费，选出达标且更省钱的方案。",
    branches: [
      {
        title: "方案 A",
        name: "plan-a.csv",
        data: "方案,台数,单台每秒请求数,单台月费元\nA,3,400,300\n",
        task: "用台数分别乘以单台容量和月费，给出 A 的每秒请求数和总月费。",
      },
      {
        title: "方案 B",
        name: "plan-b.csv",
        data: "方案,台数,单台每秒请求数,单台月费元\nB,2,700,500\n",
        task: "用台数分别乘以单台容量和月费，给出 B 的每秒请求数和总月费。",
      },
    ],
    summary:
      "列出两方案的总容量和总月费。在每秒至少支持 1100 个请求的方案中选月费最低的，说明每月节省多少元。",
  },
] as const;
export type Example = (typeof examples)[number];
export type ExampleId = Example["exampleId"];

// IDs are immutable. New data, paths or grants require a new template version.
export function examplePlan(example: Example, summary: string) {
  const workers = example.branches.map((branch, i) => ({
    id: i ? "beta" : "alpha",
    title: branch.title,
    task: "仅用 read_file 读取 " + inboxPath("current", i, branch.name) + " 一次。" + branch.task + "只返回文字。",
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
    task: "仅根据两份上游结果，用中文纯文本汇总。" + summary,
    dependsOn: ["alpha", "beta"],
    inputs: ["upstream:alpha", "upstream:beta"],
    tools: [],
    outputs: [],
    role: "worker",
    tokenLimit: 50000,
  };
  return { title: example.title, summaryFile: "", nodes: [...workers, join] };
}
