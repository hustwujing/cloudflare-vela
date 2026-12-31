import { turnFailure } from "../execution/attempts";
import { trialBudget } from "../../../src/config";
import { attemptLabel, type ExecutionView } from "../execution/model";
import { useRun } from "../execution/useRun";
import { RunInspector, RunShortcuts } from "../execution/Progress";
import { ModelUsage } from "./ModelUsage";
import { useAttachments } from "./useAttachments";
import { AttachmentButtons, AttachmentTray } from "./Attachments";
import { TurnFiles, UploadCard } from "../components/FileCard";
import { trialPromptBytes, trialPromptLimit } from "../../../src/contracts/trial-prompt";
import { useContext, useRef, useState, useLayoutEffect } from "react";
import { ArrowDown, Send, Square, FlaskConical } from "lucide-react";
import { Mark } from "../components/Brand";
import { Dag, awaiting, planStages } from "./Dag";
import { TaskHeading, Overview, Latest, type TaskNav } from "../tasks/TaskView";
import { Lifecycle } from "../tasks/Lifecycle";
import { Heading } from "./Heading";
import { TrialContext } from "../trials/useTrials";
import { trialParts } from "../trials/examples";
import { TrialReply } from "../trials/TrialReply";
import { Trials } from "../trials/Trials";
import { Welcome } from "./Landing";
import { Examples, BrowseExamples } from "./Examples";
import { Reply } from "../components/Reply";
import type { Layout } from "./useLayout";
import type { DagView, Thread, Config, Message } from "../api/client";
import { ThreadControl, Progress, receipts } from "./ThreadControl";
import { ProjectPicker } from "./ProjectPicker";
import { ProjectPanel } from "./Project";
import "./workbench.css";
import { done, useConversation, isOpen, type Draft } from "./useConversation";
const statuses = {
  active: "排队中",
  running: "执行中",
  queued: "排队中",
  cancelled: "已停止",
  cancelling: "正在停止",
  failed: "执行失败",
  succeeded: "已完成",
};
export function Conversation({
  id,
  config,
  drafts,
  layout,
  title,
  ensureThread,
  updateThread,
  newThread,
  creating,
  nav,
  selected,
  deleted,
  unavailable,
  refresh,
}: {
  nav?: TaskNav;
  selected?: Thread;
  deleted: () => void;
  unavailable: (id: string) => void;
  refresh: () => void;
  id: string;
  config: Config;
  drafts: Map<string, Draft>;
  layout: Layout;
  title: string;
  ensureThread: () => Promise<string>;
  updateThread: (thread: Thread) => void;
  newThread: () => void;
  creating: boolean;
}) {
  const { demo } = config;
  const trialLaunch = useContext(TrialContext)!;
  const trial = config.model === "gpt-oss-20b";
  const [saved] = useState<Draft>(() => drafts.get(id) ?? { answers: new Map(), projectAttempts: new Map() });
  const {
    messages,
    snapshot,
    sync,
    online,
    live,
    error,
    pending,
    send,
    cancel,
    plans,
    primary,
    control,
    activity,
    command,
    deciding,
    decide,
  } = useConversation(id, saved, ensureThread, updateThread, !!nav, unavailable, selected?.version);
  const row = selected ?? snapshot;
  const archived = !!row?.archived;
  const [panel, showPanel] = useState(false);
  const run = useRun(
    id,
    messages,
    plans,
    primary,
    control.inbox,
    nav ? { ...layout, panel, showPanel } : layout,
    row?.turnId,
    {
      allowed:
        !archived &&
        !snapshot?.archived &&
        row?.status !== "draft" &&
        control.phase === "running" &&
        !primary,
      busy: deciding,
      error,
      submit: (plan, node) => decide(plan, "retry", undefined, node.id),
    },
  );
  const [chat, setChat] = useState(saved.text ?? "");
  const [target, setTarget] = useState<DagView>();
  const [feedback, setFeedback] = useState<Record<string, string>>(saved.feedback ?? {});
  const [queue, setQueue] = useState(saved.queue ?? false);
  const revisionKey = (plan: DagView) => [plan.turnId, plan.version, plan.digest].join("/");
  const proposal = target;
  const draft = proposal ? (feedback[revisionKey(proposal)] ?? "") : chat;
  function setDraft(value: string) {
    if (proposal) setFeedback((old) => ({ ...old, [revisionKey(proposal)]: value }));
    else {
      saved.text = value;
      setChat(value);
    }
  }
  const stale = !!target && !plans.some((p) => awaiting(p) && revisionKey(p) === revisionKey(target));
  const files = useAttachments(id, saved.files, ensureThread);
  // Scope unsent work to this authenticated Workbench instance. Never write drafts to browser storage.
  useLayoutEffect(() => {
    saved.files = files.items.flatMap((item) => (item.file?.status === "ready" ? [item.file] : []));
    saved.queue = queue;
    saved.feedback = feedback;
    drafts.set(id, saved);
  }, [id, drafts, saved, files.items, feedback, queue]);
  const [dragging, setDragging] = useState(false);
  const stopped = ["stopping", "stopped"].includes(control.phase);
  const disabled = !!pending || !!proposal || deciding || !!trialLaunch.busy;
  const blocked = (!proposal && files.items.length !== files.ids.length) || stopped;
  const working =
    !!primary || plans.some(isOpen) || !!messages?.some((m) => !done(m)) || !!control.cards.length;
  const queued = queue || control.phase !== "running";
  const scroll = useRef<HTMLDivElement>(null),
    follow = useRef(!nav),
    input = useRef<HTMLTextAreaElement>(null);
  const [original, setOriginal] = useState(saved.original);
  function fill({ text }: { text: string }) {
    if (disabled) return;
    setOriginal((saved.original ??= chat));
    setDraft(text);
    input.current?.focus();
  }
  const [away, setAway] = useState(false);
  const landing = !messages?.length && !pending;
  const lastBottom = useRef(0);
  function catchUp() {
    const el = scroll.current;
    if (!el || !follow.current) return;
    // Scroll events can arrive a frame after a live render or a resize. Never
    // override a reader who has already moved up before that event is delivered.
    if (el.scrollTop + 80 < lastBottom.current && el.scrollHeight - el.clientHeight - el.scrollTop > 80) {
      follow.current = false;
      setAway(true);
      return;
    }
    el.scrollTop = el.scrollHeight;
    lastBottom.current = el.scrollTop;
  }
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el || landing) return;
    catchUp();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(catchUp);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [landing]);
  useLayoutEffect(() => {
    if (!landing) catchUp();
  }, [messages, live, pending, landing]);
  const heading = nav ? (
    <TaskHeading nav={nav} layout={layout} run={run} />
  ) : (
    <Heading run={run} title={title} config={config} newThread={newThread} creating={creating} />
  );
  if (!messages)
    return (
      <>
        {nav ? (
          <TaskHeading nav={nav} layout={layout} run={run} />
        ) : (
          <header className="heading">
            <button onClick={layout.toggleNav}>对话列表</button>
          </header>
        )}
        <section className="empty">{error || "正在加载…"}</section>
      </>
    );
  const limited = trial || !!primary || queued;
  const bytes = proposal ? trialPromptBytes(draft.trim()) : limited ? trialPromptBytes(draft) : 0;
  const tooLong = proposal ? bytes > 900 || draft.trim().length > 500 : bytes > trialPromptLimit;
  const staleFeedback = Object.entries(feedback).filter(
    ([key, text]) => text && !plans.some((p) => revisionKey(p) === key && awaiting(p)),
  );
  const replies = new Map<string, Message[]>();
  for (const m of messages)
    if (m.role === "assistant") replies.set(m.turnId, [...(replies.get(m.turnId) ?? []), m]);
  const lifecycle = row?.version ? (
    <Lifecycle
      row={row}
      blocked={working || snapshot?.version !== row.version || !!pending}
      update={updateThread}
      deleted={deleted}
      unavailable={() => unavailable(id)}
      refresh={() => {
        sync();
        refresh();
      }}
    />
  ) : null;
  const controls = !archived && (
    <ThreadControl
      answers={saved.answers}
      state={control}
      busy={deciding}
      working={working}
      command={command}
      plans={plans}
    />
  );
  const readOnly = archived || row?.status === "draft";
  return (
    <div className={nav ? "run-workspace task-detail" : "run-workspace"}>
      <div className="run-chat">
        {heading}
        {!nav && (
          <>
            {lifecycle}
            {controls}
          </>
        )}
        <div className={landing ? "stage landing" : "stage"}>
          {landing && !nav && !archived && <Welcome home={!id} />}
          <div
            className="timeline"
            hidden={landing && !nav}
            ref={scroll}
            onScroll={(e) => {
              const el = e.currentTarget;
              follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
              setAway(!follow.current);
            }}
          >
            <div className={nav ? "task-card" : undefined}>
              {nav && row && (
                <>
                  <Overview row={row} run={run} plans={plans} />
                  {controls}
                  <Latest
                    row={row}
                    reveal={() => {
                      scroll.current?.querySelector("[data-result]")?.scrollIntoView({ block: "start" });
                    }}
                  />
                  {lifecycle}
                </>
              )}
              {messages
                .filter((m) => m.role === "user")
                .map((m, index) => {
                  const parts = !nav && trialParts(m);
                  const receipt = control.inbox.find((entry) => entry.id === m.turnId);
                  const retired = !!receipt && ["unknown", "applied"].includes(receipt.status);
                  const history = plans.filter((plan) => plan.turnId === m.turnId);
                  const latest = history.at(-1);
                  const proposals = history.filter((plan) => !plan.exampleId).length;
                  const responses = replies.get(m.turnId) ?? [];
                  const texts = responses.map((r) => r.text);
                  const committed = texts.join("");
                  const stream = live[m.turnId] ?? "";
                  const continuation = stream.startsWith(committed) ? stream.slice(committed.length) : "";
                  const card = (plan: DagView) => (
                    <Dag
                      thread={id}
                      defaultModel={trial ? "gpt-oss-20b" : demo ? "模拟模型" : "默认模型"}
                      plan={plan}
                      retry={run.retry}
                      execution={run.view}
                      key={plan.version}
                      active={plan === latest}
                      busy={deciding || archived}
                      decide={decide}
                      revise={() => {
                        setTarget(plan);
                        input.current?.focus();
                      }}
                    />
                  );
                  return (
                    <article key={m.turnId} data-result={nav && m.turnId === row?.turnId ? "" : undefined}>
                      <div className="prompt">
                        {parts ? (
                          <>
                            {parts.visible}
                            <details>
                              <summary>查看完整分工指令</summary>
                              <code>{parts.details}</code>
                            </details>
                          </>
                        ) : (
                          m.text
                        )}
                      </div>
                      {m.attachments?.length ? (
                        <div className="file-grid history-files">
                          {m.attachments.map((file) => (
                            <UploadCard key={file.id} file={file} thread={id} history />
                          ))}
                        </div>
                      ) : null}
                      <div className="meta">
                        <Mark />
                        <strong>Codex</strong>
                        {receipt && <small>{receipts[receipt.status]}</small>}
                        {!retired &&
                          !latest &&
                          (!receipt ||
                            receipt.status === "delivered" ||
                            !["queued", "cancelled"].includes(m.status)) && (
                            <small>{statuses[m.status]}</small>
                          )}
                        {!retired && !latest && !done(m) && m.status !== "cancelling" && (
                          <button disabled={deciding} onClick={() => cancel(m)}>
                            <Square />
                            停止
                          </button>
                        )}
                        <RunShortcuts run={run} id={m.turnId} index={index + 1} />
                      </div>
                      {!retired && m.status === "failed" && (
                        <p className="event-warning">{turnFailure(run.view, m.turnId, m.failure?.code)}</p>
                      )}
                      <Progress items={activity[m.turnId]} done={done(m)} />
                      {latest ? (
                        <>
                          {history.slice(0, -1).map((plan) => (
                            <details key={plan.version}>
                              <summary>
                                历史计划 V{plan.version} · {plan.title}
                              </summary>
                              {card(plan)}
                            </details>
                          ))}
                          {card(latest)}
                          {/* Only model proposals have an assistant message represented by the card. */}
                          {(latest.run ?? 1) > 1 ? (
                            <>
                              <p>
                                第 {latest.run} 次运行 · {planStages[latest.status]}
                              </p>
                              <RunReplies
                                plan={latest}
                                view={run.view}
                                rows={responses.slice(proposals)}
                                live={continuation}
                              />
                            </>
                          ) : !nav &&
                            latest.exampleId &&
                            m.status === "succeeded" &&
                            responses.length === 1 &&
                            responses[0].status === "succeeded" &&
                            !continuation ? (
                            <TrialReply thread={id} plan={latest} text={responses[0].text} />
                          ) : (
                            <Reply text={texts.slice(proposals).join("") + continuation} />
                          )}
                        </>
                      ) : (
                        <Reply text={committed || stream} />
                      )}
                      <TurnFiles files={m.artifacts} plans={history} />
                      {!retired && (
                        <ModelUsage
                          key={latest?.run}
                          thread={id}
                          turn={m.turnId}
                          active={!done(m) || (!!latest && isOpen(latest))}
                        />
                      )}
                    </article>
                  );
                })}
              {pending && (
                <article>
                  <div className="prompt">{pending}</div>发送中…
                </article>
              )}
            </div>
          </div>
          {away && !landing && (
            <button
              className="jump-latest"
              onClick={() => {
                follow.current = true;
                scroll.current!.scrollTop = scroll.current!.scrollHeight;
                setAway(false);
              }}
            >
              <ArrowDown />
              回到最新
            </button>
          )}
          {!readOnly && (
            <div className="dock">
              {!proposal && !!staleFeedback.length && (
                <details className="stale-feedback">
                  <summary>已失效的修改草稿 · {staleFeedback.length}</summary>
                  {staleFeedback.map(([key, text]) => {
                    const [turn, version] = key.split("/");
                    return (
                      <div key={key}>
                        <small>
                          计划 {turn.slice(0, 6)} / V{version} 已变化。可复制草稿，不能直接发送。
                        </small>
                        <textarea
                          readOnly
                          aria-label="历史修改意见"
                          onFocus={(e) => e.target.select()}
                          value={text}
                        />
                        <button onClick={() => setFeedback((old) => ({ ...old, [key]: "" }))}>
                          移除草稿
                        </button>
                      </div>
                    );
                  })}
                </details>
              )}
              {stale ? (
                <div role="alert">
                  草稿对应的计划已变化，已暂停发送。
                  <button onClick={() => setTarget(undefined)}>返回对话</button>
                </div>
              ) : proposal ? (
                <p className="dag-hint" role={tooLong ? "alert" : undefined}>
                  修改「{proposal.title}」 · {proposal.turnId.slice(0, 6)} / V{proposal.version} ·
                  发送后需重新确认
                  <button disabled={deciding} onClick={() => setTarget(undefined)}>
                    返回对话
                  </button>
                  {tooLong && "，请缩短至 500 字符和 900 UTF-8 字节以内"}
                </p>
              ) : (
                limited &&
                (trial || tooLong) && (
                  <small role={tooLong ? "alert" : undefined}>
                    {trial &&
                      landing &&
                      `应用每日共享上限 ${trialBudget.dailyCalls.toLocaleString("zh-CN")} 次模型请求 · `}
                    输入（JSON 转义后）{bytes} / {trialPromptLimit} UTF-8 字节{tooLong && "，请缩短消息"}
                  </small>
                )
              )}
              {error && <p role="alert">{error}</p>}
              {demo && !nav && !proposal && !stale && (
                <details className="demo-tools">
                  <summary>
                    <FlaskConical />
                    模拟测试指令
                  </summary>
                  {["VELA_CANARY_FILE", "VELA_CANARY_SLOW"].map((text, i) => (
                    <button
                      key={text}
                      disabled={!!draft || deciding}
                      onClick={() => {
                        setTarget(undefined);
                        setDraft(text);
                        input.current?.focus();
                      }}
                    >
                      <code>{text}</code>
                      {i ? "慢响应" : "生成文件"}
                    </button>
                  ))}
                </details>
              )}
              <form
                className={dragging ? "drop-active" : ""}
                onDragOver={(e) => {
                  if (e.dataTransfer.types.includes("Files")) {
                    e.preventDefault();
                    setDragging(!disabled);
                  }
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
                }}
                onDrop={(e) => {
                  setDragging(false);
                  if (e.dataTransfer.files.length) {
                    e.preventDefault();
                    if (!disabled) files.add(Array.from(e.dataTransfer.files));
                  }
                }}
                onPaste={(e) => {
                  if (e.clipboardData.files?.length) {
                    e.preventDefault();
                    if (!disabled) files.add(Array.from(e.clipboardData.files));
                  }
                }}
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (trialLaunch.busy || blocked || !draft.trim() || tooLong || pending || stale || deciding)
                    return;
                  lastBottom.current = 0;
                  follow.current = true;
                  setAway(false);
                  if (
                    await (proposal
                      ? decide(proposal, "revise", draft.trim())
                      : send(draft, files.ids, queue))
                  ) {
                    run.select(proposal?.turnId);
                    setDraft("");
                    if (proposal) setTarget(undefined);
                    else {
                      files.clear();
                      setOriginal(undefined);
                      delete saved.original;
                      setQueue(false);
                    }
                  }
                }}
              >
                {!proposal && original !== undefined && (
                  <button
                    type="button"
                    className="restore-draft"
                    disabled={disabled}
                    onClick={() => {
                      setDraft(original);
                      setOriginal(undefined);
                      delete saved.original;
                      input.current?.focus();
                    }}
                  >
                    恢复原草稿
                  </button>
                )}
                {!proposal && <AttachmentTray files={files} disabled={!!pending || !!trialLaunch.busy} />}
                {!proposal && !stopped && (!!primary || queued) && (
                  <div className="actions delivery">
                    {control.phase === "running" ? (
                      <>
                        <button
                          type="button"
                          disabled={deciding}
                          aria-pressed={!queue}
                          onClick={() => setQueue(false)}
                        >
                          即时追加
                        </button>
                        <button
                          type="button"
                          disabled={deciding}
                          aria-pressed={queue}
                          onClick={() => setQueue(true)}
                        >
                          排队发送
                        </button>
                        <small>{queue ? "等待主任务空闲" : "无法追加时转为排队"}</small>
                      </>
                    ) : (
                      <small>消息将排队，恢复后执行</small>
                    )}
                  </div>
                )}
                <textarea
                  aria-label="消息"
                  ref={input}
                  placeholder={
                    proposal
                      ? "告诉 Codex 如何修改分工或顺序…"
                      : stopped
                        ? "请先重新开启对话，再发送消息…"
                        : "描述任务，或拖放、粘贴文件…"
                  }
                  value={draft}
                  maxLength={65536}
                  readOnly={!!pending || deciding}
                  onChange={(e) => {
                    setDraft(e.target.value);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                      e.preventDefault();
                      e.currentTarget.form?.requestSubmit();
                    }
                  }}
                />
                <footer>
                  <AttachmentButtons files={files} disabled={disabled} />
                  {id && !proposal && (
                    <ProjectPicker
                      files={files}
                      disabled={disabled}
                      attempts={(saved.references ??= new Map())}
                    />
                  )}
                  {!landing && !proposal && (
                    <BrowseExamples
                      compact
                      transferring={blocked || creating}
                      fill={fill}
                      disabled={disabled}
                    />
                  )}
                  <span className="model-label" title={config.model ?? undefined}>
                    {config.model || "未配置模型"}
                  </span>
                  {!!id && (
                    <small className={online ? "connected" : "offline"}>
                      {online ? "已连接" : "连接中…"}
                    </small>
                  )}
                  <small className="shortcut">Shift + Enter 换行</small>
                  <button
                    className="primary"
                    disabled={
                      !!trialLaunch.busy ||
                      blocked ||
                      stale ||
                      deciding ||
                      tooLong ||
                      !!pending ||
                      !draft.trim()
                    }
                    aria-label="发送"
                  >
                    <Send />
                  </button>
                </footer>
              </form>
            </div>
          )}
          {landing && !nav && !archived && (
            <>
              <Trials disabled={disabled || blocked || creating} />
              <Examples demo={demo} transferring={blocked || creating} disabled={disabled} fill={fill} />
            </>
          )}
        </div>
      </div>
      <RunInspector
        run={run}
        files={
          id ? (
            <ProjectPanel
              attempts={saved.projectAttempts}
              thread={id}
              open={run.project && (layout.mobile ? run.drawer : run.layout.panel)}
              locked={readOnly || working || control.phase !== "running"}
            />
          ) : (
            <div className="no-run">
              <strong>项目文件</strong>
              <p>新建对话后即可管理项目。也可以先在输入框添加文件。</p>
              <button className="primary" disabled={creating} onClick={newThread}>
                创建项目对话
              </button>
            </div>
          )
        }
      />
    </div>
  );
}

// Assistant rows can be chunks of the same message. A cancelled retry may
// produce no reply, so never identify a run by counting rows.
function RunReplies({
  plan,
  view,
  rows,
  live,
}: {
  plan: DagView;
  view?: ExecutionView;
  rows: Message[];
  live: string;
}) {
  const start =
    view?.turnId === plan.turnId
      ? view.nodes.find(
          (n) => n.role === "join" && n.version === plan.version && attemptLabel(n, view, [plan]) === "当前",
        )?.startedAt
      : undefined;
  if (start == null || rows.some((row) => row.createdAt === undefined)) {
    return (
      <>
        <small>回复记录（含历史，请在运行图核对本次结果）</small>
        {rows.map((row, i) => (
          <Reply key={i} text={row.text} />
        ))}
        {live && <Reply text={live} />}
      </>
    );
  }
  const previous = rows
    .filter((row) => row.createdAt! < start)
    .map((row) => row.text)
    .join("");
  const current =
    rows
      .filter((row) => row.createdAt! >= start)
      .map((row) => row.text)
      .join("") + live;
  return (
    <>
      {previous && (
        <details>
          <summary>历史回复</summary>
          <Reply text={previous} />
        </details>
      )}
      {current && (
        <>
          <small>本次回复</small>
          <Reply text={current} />
        </>
      )}
    </>
  );
}
