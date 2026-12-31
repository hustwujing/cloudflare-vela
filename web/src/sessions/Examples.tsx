import { useContext, useState } from "react";
import { ArrowUpRight, BookOpen, ChartNoAxesCombined, CodeXml, Files, Shuffle, Workflow } from "lucide-react";
import { FileDialog } from "../components/FileCard";
import { trials, type Trial } from "../trials/examples";
import { TrialPreview } from "../trials/Trials";
import { TrialContext } from "../trials/useTrials";
import "./examples.css";

type Sample = { title: string; material: string; output: string; text: string };
const groups = [
  {
    label: "整理资料",
    Icon: Files,
    items: [
      {
        title: "提炼验收清单",
        material: "需求文档或会议记录",
        output: "验收清单和待确认项",
        text: "整理附件里的需求，列出验收清单和待确认的问题。每条标注原文位置，区分已决定的内容和建议。",
      },
      {
        title: "整理会议纪要",
        material: "文字记录",
        output: "决议和行动表",
        text: "阅读会议记录，按主题整理决议。另列行动表，包含负责人、截止日期和依赖，未明确的字段标为待确认。将纪要保存到 outputs/会议纪要.md。",
      },
      {
        title: "比较文档版本",
        material: "按先后顺序添加两份文档",
        output: "修订摘要",
        text: "把第一份附件作为旧版，第二份作为新版。逐节列出新增、删除与改写，重点解释时间、范围和责任的变化，标明原文依据。",
      },
    ],
  },
  {
    label: "检查代码",
    Icon: CodeXml,
    items: [
      {
        title: "查找边界条件",
        material: "项目代码或源码附件",
        output: "风险清单和测试建议",
        text: "阅读项目代码，找出容易出错的边界条件，建议补充哪些测试。按影响排序，附上文件路径和最小复现输入。",
      },
      {
        title: "梳理调用路径",
        material: "项目源码和一个入口函数名",
        output: "调用关系和关键分支",
        text: "从我指定的入口函数开始，沿代码说明参数如何传递、数据在哪写入、异常如何返回。列出关键函数的位置，无法静态判断的路径单独说明。",
      },
      {
        title: "补充回归测试",
        material: "项目源码和问题描述",
        output: "测试文件与运行说明",
        text: "按现有测试风格为描述的问题补充最小回归用例，先验证它能复现问题。暂不修改业务逻辑，说明运行方法并区分已运行和未运行的测试。",
      },
    ],
  },
  {
    label: "多 Agent 协作",
    Icon: Workflow,
    items: [
      {
        title: "交叉检查接口",
        material: "接口定义、实现和测试",
        output: "待确认的协作计划",
        text: "安排两个 Agent 分别检查接口和测试，再由独立评审核对两份结论。请先提交计划，列明各自的输入、输出和依赖，等我确认。",
      },
      {
        title: "分组核实需求",
        material: "需求文档和项目代码",
        output: "需求覆盖表",
        text: "请先提出协作计划并等我确认。一个 Agent 整理需求和验收条件，另一个梳理已有功能，再由主任务合并成需求覆盖表，标注证据和缺口。",
      },
      {
        title: "独立复核计算",
        material: "数据表和计算口径",
        output: "计算结果与复核记录",
        text: "先提出协作计划。请一个 Agent 按给定口径计算指标并交付脚本和结果，再安排只读评审核验公式、样本范围和空值处理。经我确认后执行。",
      },
    ],
  },
  {
    label: "数据分析",
    Icon: ChartNoAxesCombined,
    items: [
      {
        title: "检查数据质量",
        material: "一份 CSV 表格",
        output: "字段统计和异常样本",
        text: "逐列统计附件的缺失率和重复情况，检查日期、金额和单位是否一致。列出异常所在行及判断依据，保留源数据不变。",
      },
      {
        title: "核对两份清单",
        material: "两份含编号的清单",
        output: "差异表和核对说明",
        text: "先检查两份附件中的编号是否唯一。按编号匹配，列出新增、缺失和字段差异，重复编号单独列出。把差异表保存到 outputs/核对.csv，说明匹配率的分母。",
      },
      {
        title: "汇总每周变化",
        material: "含日期和数量的数据表",
        output: "周报与统计口径",
        text: "将附件按周一至周日分组，计算各周总量和环比。标注不完整周、缺失日期和零分母。列出变化最大的三周和可验证的后续问题。",
      },
    ],
  },
];

type Props = { task?: boolean; transferring?: boolean; disabled: boolean; fill: (sample: Sample) => void };

function Book({ fill, disabled, task, close, transferring }: Props & { close: () => void }) {
  const [trial, choose] = useState<Trial>();
  const { busy, cancel } = useContext(TrialContext)!;
  const [group, select] = useState(groups[0]);
  const [item, pick] = useState(group.items[0]);
  const [edits, edit] = useState<Record<string, string>>({});
  const text = edits[item.title] ?? item.text;
  return (
    <FileDialog
      title="示例库"
      closeLabel="关闭示例"
      close={() => {
        if (trial) cancel();
        close();
      }}
    >
      <div className="book-categories" role="group" aria-label="示例分类">
        {groups.map((g) => (
          <button
            type="button"
            key={g.label}
            disabled={!!busy}
            aria-pressed={!trial && group === g}
            onClick={() => {
              choose(undefined);
              if (group !== g) {
                select(g);
                pick(g.items[0]);
              }
            }}
          >
            <g.Icon />
            {g.label}
          </button>
        ))}
        <button type="button" disabled={!!busy} aria-pressed={!!trial} onClick={() => choose(trials[0])}>
          <Workflow />
          并行试运行
        </button>
      </div>
      {trial ? (
        <div className="book-body">
          <div role="group" aria-label="选择示例">
            {trials.map((sample) => (
              <button
                key={sample.title}
                type="button"
                disabled={!!busy}
                aria-pressed={trial === sample}
                onClick={() => choose(sample)}
              >
                {sample.title}
              </button>
            ))}
          </div>
          <TrialPreview key={trial.title} sample={trial} disabled={disabled || !!transferring} />
        </div>
      ) : (
        <div className="book-body">
          <div role="group" aria-label="选择示例">
            {group.items.map((sample) => (
              <button
                type="button"
                key={sample.title}
                aria-pressed={item === sample}
                onClick={() => pick(sample)}
              >
                {sample.title}
              </button>
            ))}
          </div>
          <div>
            <p>准备材料　{item.material}</p>
            <p>预期交付　{item.output}</p>
            <textarea
              aria-label="编辑示例"
              value={text}
              maxLength={65536}
              onChange={(e) => edit({ ...edits, [item.title]: e.target.value })}
            />
            <footer>
              <small>只填入草稿，不会自动发送</small>
              <button
                type="button"
                className="primary"
                disabled={disabled || !text.trim()}
                onClick={() => {
                  close();
                  fill({ ...item, text });
                }}
              >
                {task ? "填入任务" : "填入对话"}
                <ArrowUpRight />
              </button>
            </footer>
          </div>
        </div>
      )}
    </FileDialog>
  );
}

export function BrowseExamples({ compact, ...props }: Props & { compact?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="file-tool"
        aria-label={compact ? "示例库" : undefined}
        aria-haspopup="dialog"
        title="示例库"
        disabled={props.disabled}
        onClick={() => setOpen(true)}
      >
        <BookOpen />
        {!compact ? "全部示例" : props.task && "浏览示例库"}
      </button>
      {open && <Book {...props} close={() => setOpen(false)} />}
    </>
  );
}

export function Examples({ demo, ...props }: Props & { demo: boolean }) {
  const [page, setPage] = useState(0);
  return (
    <section className="examples">
      <header>
        <h2>试试这些示例</h2>
        <button type="button" onClick={() => setPage((page + 1) % groups.length)}>
          <Shuffle />
          换一组
        </button>
        <BrowseExamples {...props} />
      </header>
      <div>
        {[0, 1, 2].map((i) => {
          const { label, Icon, items } = groups[(i + page) % groups.length];
          const sample = items[page % items.length];
          const canary = !page && demo && label === "多 Agent 协作";
          const name = page ? sample.title : label;
          return (
            <button
              type="button"
              key={name}
              disabled={props.disabled}
              aria-label={"试试" + name + " · 填入示例"}
              onClick={() => props.fill(canary ? { ...sample, text: "VELA_CANARY_DAG" } : sample)}
            >
              <span>
                <Icon />
                {name}
                <ArrowUpRight />
              </span>
              {canary ? "查看模拟协作计划，确认后跟进各节点的执行。" : sample.text}
            </button>
          );
        })}
      </div>
    </section>
  );
}
