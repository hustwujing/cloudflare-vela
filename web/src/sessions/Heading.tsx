import { PanelLeft, PanelRight, Maximize2, Minimize2, Plus, FolderOpen } from "lucide-react";
import { RunControls } from "../execution/Progress";
import type { Run } from "../execution/useRun";
import type { Config } from "../api/client";

export function Heading({
  run,
  title,
  config,
  newThread,
  creating,
}: {
  run: Run;
  title: string;
  config: Config;
  newThread: () => void;
  creating: boolean;
}) {
  const { layout } = run;
  return (
    <header className="heading">
      <button
        id="sidebar-toggle"
        aria-label="对话列表"
        aria-expanded={layout.sidebar}
        title="对话列表"
        onClick={layout.toggleNav}
      >
        <PanelLeft />
      </button>
      <div className="title">
        <strong title={title}>{title}</strong>
        <small>Codex {config.demo && <em>模拟模型</em>}</small>
      </div>
      {!layout.sidebar && (
        <button
          className="new-compact"
          aria-label="新建对话"
          title="新建对话"
          disabled={creating}
          onClick={newThread}
        >
          <Plus />
        </button>
      )}
      <RunControls run={run} />
      {!layout.mobile && (
        <button
          aria-label={layout.focused ? "退出专注模式" : "专注模式"}
          title={layout.focused ? "退出专注模式" : "专注模式"}
          onClick={() => layout.setFocused(!layout.focused)}
        >
          {layout.focused ? <Minimize2 /> : <Maximize2 />}
        </button>
      )}
      <button aria-label="项目文件" className="show-files" title="项目文件" onClick={() => run.show(true)}>
        <FolderOpen />
      </button>
      <button
        id="workspace-toggle"
        aria-label="工作区"
        aria-expanded={layout.mobile ? run.drawer : layout.panel}
        title="工作区"
        onClick={() => {
          if (layout.mobile || !layout.panel) run.show(false);
          else {
            run.select();
            layout.showPanel(false);
          }
        }}
      >
        <PanelRight />
      </button>
    </header>
  );
}
