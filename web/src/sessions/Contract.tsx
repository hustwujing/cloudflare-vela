import { textOnlySummary } from "../../../src/contracts/agent-grants";
import type { DagView, NodeView } from "../api/client";
import { dependencies, sourceLabel } from "../execution/attempts";
import { actionLabel, number } from "../execution/model";

function material(plan: DagView, input: string) {
  if (input === "root_user") return "本轮原始消息全文";
  if (input === "attachments") return "随附文件快照";
  if (input === "project") return "项目快照";
  if (input.startsWith("lines:")) return "原始消息第 " + input.slice(6).replace("-", "–") + " 行";
  const upstream = plan.nodes.find((p) => input === "upstream:" + p.id);
  return upstream ? "上游「" + upstream.title + "」的已放行结果" : "未知材料";
}

function Materials({ plan, task, historical }: { plan: DagView; task: NodeView; historical?: boolean }) {
  if (!task.inputs && !task.tools)
    return historical ? "旧版未逐项记录材料，请核对本次输入来源。" : sourceLabel(task.source, true);
  if (!task.inputs?.length) return "无额外材料";
  return task.inputs.map((input) => (
    <div key={input}>
      {material(plan, input)} <code>{input}</code>
    </div>
  ));
}

const formats = { text: "UTF-8 文本", json: "JSON", csv: "CSV", file: "普通文件" };
function Deliveries({ task }: { task: NodeView }) {
  if (task.role === "reviewer") return <>只提交评审结论和意见</>;
  if (!task.outputs) return <>未指定文件名或格式要求</>;
  if (!task.outputs.length) return <>不允许交付文件</>;
  return task.outputs.map((file) => (
    <div className="contract-output" key={file.name}>
      <bdi>{file.name}</bdi>
      <div>
        {file.required ? "必需" : "可选"} · {formats[file.type]}
        {file.type === "csv" && (
          <>
            {" · 数据至少 " + (file.minRows ?? 1) + " 行（不含表头）"}
            {!!file.columns?.length && (
              <div>必需列 {file.columns.map((c) => "「" + c + "」").join("、")}</div>
            )}
          </>
        )}
      </div>
    </div>
  ));
}

export function NodeContract({
  plan,
  task,
  defaultModel,
  historical,
  sharedLimit,
}: {
  sharedLimit?: number;
  plan: DagView;
  task: NodeView;
  defaultModel?: string;
  historical?: boolean;
}) {
  const reviewer = task.role === "reviewer";
  const parents = dependencies(plan, task)
    .map((n) => n.title + "（" + n.id + "）")
    .join("、");
  const text =
    task.inputs?.some((i) => i === "root_user" || i.startsWith("lines:")) ??
    (!task.tools && task.source === "root_user");
  const tools = task.tools ?? [];
  const sensitive = tools.some((t) => ["run_shell", "https_get", "npm_ci", "npm_install"].includes(t));
  return (
    <dl className="node-contract">
      <dt>目标</dt>
      <dd className="contract-objective">{task.task}</dd>
      <dt>节点</dt>
      <dd>
        {[task.id, reviewer ? "只读评审" : "执行任务", task.model ?? defaultModel]
          .filter(Boolean)
          .join(" · ")}
      </dd>
      <dt>等待</dt>
      <dd>{parents || "无前置任务"}</dd>
      <dt>材料</dt>
      <dd>
        {reviewer ? (
          <>
            {sourceLabel("candidates", true)}
            <div>{parents}</div>
          </>
        ) : (
          <Materials plan={plan} task={task} historical={historical} />
        )}
      </dd>
      <dt>工具</dt>
      <dd>
        {reviewer ? (
          <>
            <div>
              列出文件 <code>list_files</code>
            </div>
            <div>
              查看文件 <code>read_file</code>
            </div>
            <div>
              检查候选文件 <code>inspect_candidates</code>
            </div>
            <div>
              提交评审 <code>submit_review</code>
            </div>
          </>
        ) : (
          <>
            {text && (
              <div>
                读取所选原文 <code>read_source</code>
              </div>
            )}
            {tools.map((tool) => (
              <div key={tool}>
                {actionLabel(tool)} <code>{tool}</code>
              </div>
            ))}
            {!text && !tools.length && "无工具权限"}
            {tools.includes("write_output") &&
              task.outputs &&
              !task.outputs.some((o) => !o.name.includes("/")) && (
                <div>没有可用的单层文件名，无法使用 write_output。</div>
              )}
            {sensitive && (
              <div className="contract-warning">
                命令、联网和安装仍需逐次单独批准。
                {tools.includes("run_shell") && "命令可读写整个隔离工作区。"}
              </div>
            )}
          </>
        )}
      </dd>
      <dt>交付</dt>
      <dd>
        <Deliveries task={task} />
      </dd>
      <dt>上限</dt>
      <dd>
        {task.tokenLimit && <div>本节点最多 {number(task.tokenLimit)} 加权 Token</div>}
        <div>共享主任务{sharedLimit != null ? " " + number(sharedLimit) + " 加权 Token" : " Token"} 额度</div>
        <div>每个执行段 30 分钟</div>
        <div>{reviewer ? "评审不支持重试" : "符合条件时，最多自动纠正 1 次、手动重试 1 次。用量累计。"}</div>
      </dd>
    </dl>
  );
}

export function PlanScope({ plan }: { plan: DagView }) {
  return (
    <div className="plan-scope">
      <p>
        <b>主任务汇总</b>{" "}
        {textOnlySummary(plan) ? (
          "只根据已放行的文字结果回答，不读写文件。"
        ) : plan.summaryFile ? (
          <>
            可读取结果，另可写入一次 <bdi>{plan.summaryFile}</bdi>（最多 4096 个 UTF-16 单元）。
          </>
        ) : (
          "可列出和查看文件，不能写入。"
        )}
      </p>
      <p>文本、JSON 和 CSV 每次合计最多 256 KiB。独立评审每次最多 2048 字节。校验不判断内容是否正确。</p>
    </div>
  );
}
