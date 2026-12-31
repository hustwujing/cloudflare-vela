import { useLayoutEffect, useRef, useState } from "react";
import { LogOut, Plus, Search, X, PanelsTopLeft, Settings2, Archive, ChevronDown } from "lucide-react";
import { Brand } from "../components/Brand";
import type { Thread } from "../api/client";
import { Settings } from "../tasks/Priority";
import type { Directory } from "../tasks/useDirectory";
import { labels } from "../tasks/TaskView";
import type { Layout } from "./useLayout";

function group(at: number) {
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  if (at >= +day) return "今天";
  if (at >= day.setDate(day.getDate() - 1)) return "昨天";
  if (at >= day.setDate(day.getDate() - 5)) return "近 7 天";
  return "更早";
}

export function Sidebar({
  layout,
  username,
  logout,
  directory,
  task,
  center,
  priority,
  saved,
  id,
  select,
  create,
  busy,
}: {
  layout: Layout;
  username: string;
  logout: () => void;
  directory: Directory;
  task: boolean;
  center: () => void;
  priority: number;
  saved: (priority: number) => void;
  id: string;
  select: (id: string, task: boolean) => void;
  create: () => void;
  busy: boolean;
}) {
  const { query, setQuery, section, archive, setArchive } = directory;
  const [settings, setSettings] = useState(false);
  const [showTasks, setShowTasks] = useState(true);
  const [showChats, setShowChats] = useState(true);
  const ref = useRef<HTMLDialogElement>(null);
  const drawer = layout.mobile && layout.sidebar;
  useLayoutEffect(() => {
    if (!drawer) return;
    const el = ref.current!;
    el.showModal();
    return () => {
      el.close();
      document.getElementById("sidebar-toggle")?.focus({ preventScroll: true });
    };
  }, [drawer]);
  if (!layout.sidebar) return null;
  const chats = section(archive ? "archived" : "threads");
  const tasks = section("tasks");
  const groups = Map.groupBy(chats.rows, (t) => group(t.updatedAt));
  function entry(t: Thread) {
    const isTask = t.kind === "task";
    const active = t.idle === false || !!t.activeTurnId;
    const name = t.title || (isTask ? "未命名任务" : "未命名对话");
    const status = t.decisions
      ? t.decisions + " 项待处理"
      : t.status === "running" && !isTask
        ? "正在工作"
        : (labels[t.status] ?? (active ? "正在工作" : ""));
    const date = new Date(t.updatedAt).toLocaleString("zh-CN", {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
    return (
      <button
        key={t.threadId}
        aria-current={id === t.threadId ? "page" : undefined}
        title={name}
        onClick={() => select(t.threadId, isTask)}
      >
        <span>
          <b>{name}</b>
          <small>
            {date}
            {!!t.subtasks?.total && " · " + t.subtasks.finished + "/" + t.subtasks.total}
          </small>
        </span>
        <small className="row-state" data-active={active} data-unread={!!t.unread}>
          {t.unread ? "未读 · " : ""}
          {status}
          {t.admission?.position != null && " #" + t.admission.position}
        </small>
      </button>
    );
  }
  function items(tasksFirst: boolean) {
    const list = tasksFirst ? tasks : chats;
    const open = tasksFirst ? showTasks : showChats;
    return (
      <section key={tasksFirst ? "tasks" : "chats"}>
        <button
          className="history-label"
          aria-expanded={open}
          onClick={() => (tasksFirst ? setShowTasks(!open) : setShowChats(!open))}
        >
          {tasksFirst ? "任务列表" : archive ? "已归档" : "对话列表"}{" "}
          <span>
            {list.rows.length}
            {list.more ? "+" : ""}
          </span>
          <ChevronDown />
        </button>
        {open && (
          <>
            {tasksFirst
              ? tasks.rows.map(entry)
              : Array.from(groups, ([name, rows]) => (
                  <section key={name}>
                    <h2>{name}</h2>
                    {rows.map(entry)}
                  </section>
                ))}
            {!list.rows.length && !list.more && !directory.loading && (
              <p>
                {tasksFirst ? (query ? "没有匹配的任务" : "暂无任务") : query ? "没有匹配的对话" : "暂无对话"}
              </p>
            )}
            {list.more && (
              <button className="more-rows" disabled={directory.loading} onClick={list.more}>
                {tasksFirst ? "加载更多任务" : "加载更多对话"}
              </button>
            )}
          </>
        )}
      </section>
    );
  }
  const content = (
    <aside className="sidebar">
      <div className="brand-row">
        <Brand />
        {drawer && (
          <button aria-label="关闭菜单" onClick={() => layout.setMenu(false)}>
            <X />
          </button>
        )}
      </div>
      <button className={task ? "side-action" : "new-thread"} onClick={create} disabled={busy}>
        <Plus />
        新建对话
      </button>
      <button className={task ? "new-thread center" : "side-action center"} onClick={center}>
        <PanelsTopLeft />
        任务中心
      </button>
      <label className="history-search">
        <Search />
        <input
          type="search"
          aria-label="搜索对话"
          autoComplete="off"
          placeholder="搜索对话和任务"
          maxLength={160}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      <nav aria-label="历史对话">
        {directory.stale && <p role="status">更新失败，显示上次状态</p>}
        {directory.error && <button onClick={directory.reload}>刷新列表</button>}
        {items(task)}
        {items(!task)}
      </nav>
      <button
        className="archive-switch"
        aria-pressed={archive}
        onClick={() => {
          setArchive(!archive);
          setShowChats(true);
        }}
      >
        <Archive />
        {archive ? "返回对话列表" : "已归档对话"}
      </button>
      <footer>
        <b>{username[0].toUpperCase()}</b>
        <span>{username}</span>
        <button aria-label="账号设置" title="账号设置" onClick={() => setSettings(true)}>
          <Settings2 />
        </button>
        {settings && <Settings value={priority} saved={saved} close={() => setSettings(false)} />}
        <button aria-label="退出登录" title="退出登录" onClick={logout}>
          <LogOut />
        </button>
      </footer>
    </aside>
  );
  return drawer ? (
    <dialog
      ref={ref}
      aria-label="对话列表"
      className="nav-sheet"
      onCancel={() => layout.setMenu(false)}
      onClick={(e) => {
        if (e.target === e.currentTarget) layout.setMenu(false);
      }}
    >
      {content}
    </dialog>
  ) : (
    content
  );
}
