import { useState, useEffect, useRef } from "react";
import { TrialContext, useTrials } from "./trials/useTrials";
import { useDirectory } from "./tasks/useDirectory";
import { TaskEditor, type TaskDraft } from "./tasks/TaskEditor";
import { TaskHeading } from "./tasks/TaskView";
import { Sidebar } from "./sessions/Sidebar";
import { useLayout } from "./sessions/useLayout";
import { retireSession, request, explain, type User, type Thread, type Config } from "./api/client";
import { Auth } from "./auth/Auth";

import type { Draft } from "./sessions/useConversation";
import { Conversation } from "./sessions/Conversation";
function current() {
  const path = /^\/(threads|tasks)(?:\/([\w-]+))?$/.exec(location.pathname);
  return { id: path?.[2] ?? "", task: path?.[1] === "tasks" };
}
function pathFor(id: string, task: boolean) {
  return task ? "/tasks" + (id ? "/" + id : "") : id ? "/threads/" + id : "/";
}
export function App() {
  const [user, setUser] = useState<User | null>(),
    [error, setError] = useState("");
  const channel = useRef<BroadcastChannel | null>(null);
  function change(next: User | null) {
    retireSession();
    if (!next) history.replaceState(null, "", "/");
    setUser(next);
    channel.current?.postMessage("session-changed");
  }
  useEffect(() => {
    let initial = true;
    const expired = () => {
      retireSession();
      if (!initial) history.replaceState(null, "", "/");
      initial = false;
      setUser(null);
    };
    const check = () => {
      setError("");
      request<User>("session")
        .then((value) => {
          initial = false;
          setUser(value);
        })
        .catch((e) => {
          if (e.name !== "AbortError") setError(explain(e));
        });
    };
    const reload = () => {
      retireSession();
      history.replaceState(null, "", "/");
      setUser(undefined);
      check();
    };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) reload();
    };
    channel.current = new BroadcastChannel("vela-session");
    channel.current.onmessage = reload;
    window.addEventListener("pageshow", restore);
    window.addEventListener("expired", expired);
    check();
    return () => {
      retireSession();
      channel.current?.close();
      window.removeEventListener("expired", expired);
      window.removeEventListener("pageshow", restore);
    };
  }, []);
  if (user === undefined) return <main className="gate">{error || "正在加载…"}</main>;
  return user ? (
    <Workbench key={user.username} user={user} logout={() => change(null)} />
  ) : (
    <Auth login={change} />
  );
}
function Workbench({ user, logout }: { user: User; logout: () => void }) {
  const [drafts] = useState(() => new Map<string, Draft>());
  const [editor, setEditor] = useState<TaskDraft>({});
  const [editorVersion, setEditorVersion] = useState(0);
  const layout = useLayout();
  const [route, setRoute] = useState(() => ({ ...current(), instance: 0 })),
    [config, setConfig] = useState<Config>(),
    [error, setError] = useState(""),
    [priority, setPriority] = useState(0),
    [busy, setBusy] = useState(false);
  const { id, task } = route;
  const directory = useDirectory(id, task);
  const lastChat = useRef("");
  if (!task) lastChat.current = id;
  const creation = useRef<{ controller: AbortController; promise: Promise<string> } | null>(null);

  const trials = useTrials((next) => {
    directory.setQuery("");
    directory.setArchive(false);
    navigate(next, false);
  }, !!config?.demo);

  function navigate(next: string, mode: boolean, push = true) {
    trials.cancel();
    if (mode && !next) directory.setQuery("");
    directory.retry();
    creation.current?.controller.abort();
    creation.current = null;
    setBusy(false);
    layout.setMenu(false);
    setError("");
    const path = pathFor(next, mode);
    if (push && location.pathname !== path) history.pushState(null, "", path);
    setRoute((old) =>
      old.id === next && old.task === mode ? old : { id: next, task: mode, instance: old.instance + 1 },
    );
  }
  const nav = { create: () => navigate("", true), back: () => navigate(lastChat.current, false) };
  useEffect(() => {
    const pop = () => {
      const next = current();
      navigate(next.id, next.task, false);
    };
    window.addEventListener("popstate", pop);
    request<Config>("config")
      .then(setConfig)
      .catch((e) => setError(explain(e)));
    request<{ defaultPriority: number }>("account/priority")
      .then((data) => setPriority((current) => current || data.defaultPriority || 0))
      .catch((e) => setError(explain(e)));
    return () => {
      window.removeEventListener("popstate", pop);
      creation.current?.controller.abort();
    };
  }, []);
  // Promote the landing composer in place so uploads, drafts and the first send share one thread.
  function create() {
    trials.cancel();
    if (creation.current) return creation.current.promise;
    const controller = new AbortController();
    const { signal } = controller;
    setBusy(true);
    setError("");
    const promise = request<Thread>("threads", {}, undefined, signal)
      .then((thread) => {
        signal.throwIfAborted();
        directory.update({ ...thread, title: null });
        layout.setMenu(false);
        history.pushState(null, "", "/threads/" + thread.threadId);
        if (!id && !task) {
          const saved = drafts.get("");
          if (saved) drafts.set(thread.threadId, saved);
          drafts.delete("");
        }
        setRoute({ id: thread.threadId, task: false, instance: route.instance + Number(!!id || task) });
        return thread.threadId;
      })
      .finally(() => {
        if (!signal.aborted) {
          creation.current = null;
          setBusy(false);
        }
      });
    creation.current = { controller, promise };
    return promise;
  }
  const newThread = () =>
    void create().catch((e) => {
      if (e.name !== "AbortError") setError(explain(e));
    });
  return (
    <div className="work">
      <Sidebar
        layout={layout}
        directory={directory}
        task={task}
        priority={priority}
        saved={setPriority}
        center={nav.create}
        id={id}
        username={user.username}
        busy={busy || !config}
        create={newThread}
        select={navigate}
        logout={() =>
          request("auth/logout", {})
            .then(logout)
            .catch((e) => setError(explain(e)))
        }
      />
      <TrialContext.Provider value={trials}>
        <main>
          {error && <p role="alert">{error}</p>}
          {(!task || !!id) && (editor.text || editor.title || editor.files?.length || editor.id) ? (
            <button className="resume-task" onClick={nav.create}>
              {editor.submission ? "核对任务提交结果" : "继续编辑任务草稿"}
            </button>
          ) : null}
          {directory.missing ? (
            <>
              {task ? (
                <TaskHeading nav={nav} layout={layout} />
              ) : (
                <header className="heading">
                  <button id="sidebar-toggle" onClick={layout.toggleNav}>
                    对话列表
                  </button>
                </header>
              )}
              <section className="empty">
                <span>{task ? "未找到任务" : "未找到对话"}</span>
                <button
                  onClick={() => {
                    directory.retry();
                    directory.reload();
                  }}
                >
                  重新读取
                </button>
              </section>
            </>
          ) : config && task && !id ? (
            <>
              <TaskHeading layout={layout} nav={nav} />
              <TaskEditor
                key={editorVersion}
                directory={directory}
                select={(next) => navigate(next, true)}
                reset={() => {
                  setEditor({});
                  setEditorVersion((n) => n + 1);
                }}
                saved={editor}
                config={config}
                priority={priority}
                submitted={(next) => {
                  setEditor({});
                  directory.setQuery("");
                  navigate(next, true);
                }}
              />
            </>
          ) : (
            config && (
              <Conversation
                key={route.instance}
                id={id}
                config={config}
                drafts={drafts}
                layout={layout}
                title={directory.selected?.title || "新对话"}
                nav={task ? nav : undefined}
                selected={directory.selected}
                unavailable={directory.remove}
                deleted={() => {
                  drafts.delete(id);
                  directory.remove(id, true);
                  history.replaceState(null, "", pathFor("", task));
                  navigate("", task, false);
                }}
                refresh={directory.reload}
                ensureThread={create}
                updateThread={directory.update}
                newThread={newThread}
                creating={busy}
              />
            )
          )}
        </main>
      </TrialContext.Provider>
    </div>
  );
}
