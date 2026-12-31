import { useState } from "react";
import {
  Activity as Pulse,
  CirclePause,
  CirclePlay,
  CircleStop,
  ShieldCheck,
  MessagesSquare,
} from "lucide-react";
import type { Card, ControlAction, ControlView, DagView } from "../api/client";
import { trialPromptBytes } from "../../../src/contracts/trial-prompt";
import { FileDialog } from "../components/FileCard";
import type { Activity } from "./useConversation";

// Supervised tool events cover the request, including time waiting for approval.
const labels = new Map(
  Object.entries({
    "Running command": "命令请求",
    "Writing output": "生成交付文件",
    "Reading file": "读取文件",
    "Editing files": "修改文件",
    "Listing files": "列出文件",
    "Installing dependencies": "依赖安装请求",
    "Installing package": "依赖安装请求",
    "Fetching public data": "网络访问请求",
    "Waiting for user": "等待回复",
  }),
);
export const activityLabel = (label: string) => labels.get(label) ?? label;
export function Progress({ items, done }: { items?: Activity[]; done: boolean }) {
  if (!items?.length) return null;
  function line(item: Activity) {
    return (item.completed ? "已结束" : done ? "未完成" : "进行中") + " · " + activityLabel(item.label);
  }
  return (
    <details className="progress">
      <summary>
        <Pulse />
        {line(items.at(-1)!)}
        {items.length > 1 && " · " + items.length + " 步"}
      </summary>
      {items.map((item, i) => (
        <p key={i}>{line(item)}</p>
      ))}
    </details>
  );
}
export const receipts = {
  queued: "等待执行",
  pending: "等待追加",
  unknown: "送达未确认，请核对进度后再操作",
  applied: "已追加到当前任务",
  delivered: "已送达",
  failed: "投递或执行失败",
};

const phaseLabel = {
  running: "",
  pausing: "正在暂停",
  paused: "已暂停",
  resuming: "正在恢复",
  stopping: "正在全部停止",
  stopped: "已全部停止",
};
type Props = {
  answers: Map<string, string>;
  state: ControlView;
  busy: boolean;
  command: (body: ControlAction) => Promise<boolean>;
  plans: DagView[];
};
// Keep the literal request available and expose invisible controls in a second representation.
function Arguments({ value }: { value: string }) {
  const escaped = value.replace(
    /[\p{Cf}\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/gu,
    (char) => "\\u" + char.codePointAt(0)!.toString(16).padStart(4, "0"),
  );
  return (
    <>
      <pre dir="ltr">{value}</pre>
      {value !== escaped && (
        <div className="escape-warning">
          包含不可见字符，转义后显示为<pre dir="ltr">{escaped}</pre>
        </div>
      )}
    </>
  );
}
const operations = {
  run_shell: "运行命令",
  https_get: "访问网址",
  npm_install: "安装软件包",
  npm_ci: "安装锁定依赖",
};
function Interaction({ card, state, busy, command, plans, answers }: Props & { card: Card }) {
  const [answer, setDraft] = useState(() => answers.get(card.id) ?? "");
  function setAnswer(value: string) {
    if (value) answers.set(card.id, value);
    else answers.delete(card.id);
    setDraft(value);
  }
  const { id, request, node } = card;
  const plan = plans.find((p) => node?.turnId === p.turnId && node.version === p.version);
  const task = plan?.nodes.find((n) => n.id === node?.id);
  const expired = card.status === "expired" || (card.expiresAt !== null && card.expiresAt <= Date.now());
  const disabled = busy || state.phase !== "running" || card.status !== "pending" || expired;
  const question = request.name === "ask_user";
  const long = trialPromptBytes(answer) > 950;
  return (
    <details className="interaction" open={question}>
      <summary className="request-heading">
        {question ? <MessagesSquare /> : <ShieldCheck />}
        <strong>{question ? "需要你回答" : operations[request.name]}</strong>
        {!question && (
          <span>{expired ? "已过期" : card.status === "approved" ? "已允许" : "待审批 · 核对参数"}</span>
        )}
        <small>
          {node
            ? (plan?.title ?? "协作计划") +
              " · " +
              node.turnId.slice(0, 6) +
              " / V" +
              node.version +
              " · " +
              (task ? task.title + " · " + node.id : node.id)
            : "主任务"}
        </small>
      </summary>
      <small>请求编号 <code>{id}</code></small>
      <p>
        {expired
          ? "请求已过期"
          : card.status === "approved"
            ? "已允许，等待处理"
            : card.expiresAt
              ? "请在 " + new Date(card.expiresAt).toLocaleTimeString("zh-CN") + " 前决定"
              : "已保留问题，继续执行后可回答"}
      </p>
      {question ? (
        <>
          <strong className="response">{request.arguments.question}</strong>
          <div className="actions">
            {request.arguments.choices.map((choice) => (
              <button
                key={choice}
                disabled={disabled}
                aria-pressed={answer === choice}
                onClick={() => setAnswer(choice)}
              >
                {choice}
              </button>
            ))}
          </div>
          <div className="actions">
            <input
              aria-label="回答"
              placeholder="输入回答或选择上方选项"
              disabled={disabled}
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
            />
            <button
              className="primary"
              disabled={disabled || long || !answer.trim()}
              onClick={async () => {
                if (await command({ action: "answer", id, text: answer })) answers.delete(id);
              }}
            >
              提交回答
            </button>
          </div>
          {long && <p role="alert">请将回答缩短至 950 UTF-8 字节以内</p>}
        </>
      ) : (
        <>
          <dl>
            {Object.entries(request.arguments).map(([key, value]) => (
              <div key={key}>
                <dt>
                  {request.name} · {key}
                </dt>
                <dd>
                  <Arguments value={String(value)} />
                </dd>
              </div>
            ))}
          </dl>
          {card.status === "pending" && (
            <div className="actions">
              <button
                className="primary"
                disabled={disabled}
                onClick={() => command({ action: "approve", id })}
              >
                允许本次
              </button>
              <button disabled={disabled} onClick={() => command({ action: "deny", id })}>
                拒绝本次
              </button>
              <small>只批准你已核对的操作</small>
            </div>
          )}
        </>
      )}
    </details>
  );
}
export function ThreadControl(props: Props & { working: boolean }) {
  const {
    state: { phase, cards },
    working,
    busy,
    command,
  } = props;
  const [confirm, setConfirm] = useState(false);
  return (
    <>
      {(working || phase !== "running") && (
        <div className="toolbar">
          <small role="status">{phaseLabel[phase]}</small>
          {phase === "running" && working && (
            <button disabled={busy} onClick={() => command({ action: "pause" })}>
              <CirclePause />
              暂停
            </button>
          )}
          {(phase === "paused" || phase === "stopped") && (
            <button disabled={busy} onClick={() => command({ action: "resume" })}>
              <CirclePlay />
              {phase === "paused" ? "继续执行" : "重新开启"}
            </button>
          )}
          {(working || phase !== "running") && !["stopped", "stopping"].includes(phase) && (
            <button disabled={busy} className="danger" onClick={() => setConfirm(true)}>
              <CircleStop />
              停止全部
            </button>
          )}
        </div>
      )}
      {confirm && (
        <FileDialog title="停止这个对话中的所有任务？" closeLabel="取消停止" close={() => setConfirm(false)}>
          <p>将取消运行中和排队的任务、所有协作组及待处理请求。已执行的操作可能已经生效。</p>
          <button
            className="danger"
            disabled={busy}
            onClick={() => {
              setConfirm(false);
              void command({ action: "stop" });
            }}
          >
            确认停止全部
          </button>
        </FileDialog>
      )}
      {!!cards.length && (
        <div className="requests">
          {cards.map((card) => (
            <Interaction key={card.id} {...props} card={card} />
          ))}
        </div>
      )}
    </>
  );
}
