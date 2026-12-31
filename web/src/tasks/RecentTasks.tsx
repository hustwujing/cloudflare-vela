import { ChevronRight, History, RefreshCw } from "lucide-react";
import type { Directory } from "./useDirectory";
import { labels } from "./TaskView";

export function RecentTasks({ directory, select }: { directory: Directory; select: (id: string) => void }) {
  const { rows, more } = directory.section("tasks");
  const query = directory.query.trim();
  return (
    <section className="task-card recent-tasks" aria-label="最近任务">
      <header>
        <History aria-hidden />
        <h2>最近任务</h2>
        <button
          aria-label="刷新任务列表"
          title="刷新任务列表"
          disabled={directory.loading}
          onClick={directory.reload}
        >
          <RefreshCw />
        </button>
      </header>
      {query && (
        <button className="task-filter" onClick={() => directory.setQuery("")}>
          清除筛选 · {query}
        </button>
      )}
      {(directory.error || directory.stale) && <p role="status">更新失败，请刷新任务列表</p>}
      <div>
        {rows.map((task) => {
          const title = task.title || "未命名任务";
          return (
            <button key={task.threadId} title={title} onClick={() => select(task.threadId)}>
              <span>
                <b>{title}</b>
                <small>
                  {new Date(task.updatedAt).toLocaleString("zh-CN", {
                    month: "numeric",
                    day: "numeric",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                  {task.unread && " · 未读"}
                </small>
              </span>
              <small data-status={task.status}>
                {task.decisions ? task.decisions + " 项待处理" : labels[task.status]}
              </small>
              <ChevronRight aria-hidden />
            </button>
          );
        })}
        {more && (
          <button className="more" disabled={directory.loading} onClick={more}>
            查看更多任务
          </button>
        )}
      </div>
      {!rows.length && !more && !directory.error && !directory.stale && (
        <p>{directory.loading ? "正在读取…" : query ? "没有匹配的任务" : "提交后的任务会显示在这里。"}</p>
      )}
    </section>
  );
}
