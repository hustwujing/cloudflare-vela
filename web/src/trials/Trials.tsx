import { useContext, useState } from "react";
import { Paperclip, Play, Workflow } from "lucide-react";
import { FileDialog } from "../components/FileCard";
import { trials, type Trial } from "./examples";
import { TrialContext } from "./useTrials";
import "./trials.css";

type Props = { sample: Trial; disabled: boolean };

function Notice() {
  const { demo } = useContext(TrialContext)!;
  return (
    <small>
      新建对话并附上 2 份模拟数据。
      {demo ? "演示模式不消耗模型额度。" : "查看示例计划不消耗额度。确认执行、修改、重新规划或直接回答会消耗模型额度。"}
    </small>
  );
}

function Launch({ sample, disabled, summary = sample.summary }: Props & { summary?: string }) {
  const { attempts, busy, launch } = useContext(TrialContext)!;
  if (attempts.get(sample)?.resettable) return null;
  const label = busy === sample ? "启动中…" : attempts.has(sample) ? "重试" : "一键试运行";
  return (
    <button
      type="button"
      className="launch"
      disabled={disabled || !!busy || !summary.trim()}
      aria-label={label + " · " + sample.title}
      onClick={() => void launch(sample, summary.trim())}
    >
      <Play aria-hidden />
      {label}
    </button>
  );
}

function Status({ sample }: Pick<Props, "sample">) {
  const { attempts, busy, cancel, reset, submitting } = useContext(TrialContext)!;
  const attempt = attempts.get(sample);
  if (busy === sample)
    return (
      <p role="status">
        {submitting ? "正在发送消息…" : "正在准备附件…"}
        <button type="button" onClick={cancel}>
          {submitting ? "停止等待" : "取消准备"}
        </button>
      </p>
    );
  if (!attempt) return null;
  if (attempt.submission && !attempt.resettable)
    return <p role="alert">{attempt.error} 提交结果尚未确认，请核对对话列表。重试将沿用原请求。</p>;
  return (
    <p role="alert">
      {attempt.resettable === "occupied"
        ? "该对话已使用或不可写。放弃本次准备后，可在新对话中重新试运行。"
        : attempt.resettable === "invalid"
          ? "服务未接受示例计划。请放弃本次准备，刷新页面后重试。"
          : attempt.resettable === "expired"
            ? "对话或附件已失效。放弃本次准备后可修改要求，重新试运行。"
            : <>{attempt.error} 准备已中断。重试可继续，放弃后可修改汇总要求。</>}
      <button
        type="button"
        disabled={!!busy}
        aria-label={"放弃本次准备 · " + sample.title}
        onClick={() => reset(sample)}
      >
        放弃本次准备
      </button>
    </p>
  );
}

export function TrialPreview({ sample, disabled }: Props) {
  const { attempts, busy } = useContext(TrialContext)!;
  const attempt = attempts.get(sample);
  const [summary, edit] = useState(attempt?.summary ?? sample.summary);
  return (
    <div className="trial-preview">
      <p>两个 Agent 并行分析，均可读取这组示例附件。第三个 Agent 仅根据两份结果汇总，主任务给出文字答复。</p>
      <div>
        {sample.branches.map((branch) => (
          <section key={branch.name}>
            <strong>{branch.title}</strong>
            <p>{branch.task}</p>
            <small>
              <Paperclip aria-hidden />
              {branch.name}
            </small>
            <pre>{branch.data}</pre>
          </section>
        ))}
      </div>
      <label>
        汇总要求
        <textarea
          maxLength={200}
          disabled={!!attempt || !!busy}
          value={summary}
          onChange={(e) => edit(e.target.value)}
        />
      </label>
      <Status sample={sample} />
      <footer>
        <Notice />
        <Launch sample={sample} summary={summary} disabled={disabled} />
      </footer>
    </div>
  );
}

export function Trials({ disabled }: { disabled: boolean }) {
  const [preview, show] = useState<Trial>();
  const { busy, cancel } = useContext(TrialContext)!;
  return (
    <section className="trials" aria-label="多 Agent 并行试运行">
      <header>
        <h2>
          <Workflow aria-hidden />多 Agent 并行试运行
        </h2>
        <Notice />
      </header>
      <div>
        {trials.map((sample) => (
          <section key={sample.title} className="trial-card">
            <h3>
              <sample.Icon aria-hidden />
              {sample.title}
            </h3>
            <p>{sample.description}</p>
            <footer>
              <button
                type="button"
                aria-label={"预览附件和分工 · " + sample.title}
                aria-haspopup="dialog"
                onClick={() => show(sample)}
                disabled={!!busy}
              >
                <Paperclip aria-hidden />
                预览附件
              </button>
              <Launch sample={sample} disabled={disabled} />
            </footer>
            <Status sample={sample} />
          </section>
        ))}
      </div>
      {preview && (
        <FileDialog
          title={preview.title}
          close={() => {
            cancel();
            show(undefined);
          }}
        >
          <TrialPreview sample={preview} disabled={disabled} />
        </FileDialog>
      )}
    </section>
  );
}
