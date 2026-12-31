import { useLayoutEffect, useRef, type ReactNode, type CSSProperties } from "react";
import { Activity, FolderOpen, PanelRightClose, RefreshCw, X } from "lucide-react";
import type { Run } from "./useRun";

function Divider({ run }: { run: Run }) {
  const { min, max, size, resize } = run.layout;
  const drag = useRef(0);
  return (
    <div
      className="divider"
      tabIndex={0}
      role="separator"
      aria-orientation="vertical"
      aria-label="调整工作区宽度"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={size}
      onPointerDown={(e) => {
        drag.current = e.clientX + size;
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) resize(drag.current - e.clientX);
      }}
      onKeyDown={(e) => {
        const next: Record<string, number> = {
          ArrowLeft: size + 20,
          ArrowRight: size - 20,
          Home: min,
          End: max,
        };
        if (Object.hasOwn(next, e.key)) {
          e.preventDefault();
          resize(next[e.key]);
        }
      }}
    />
  );
}

// Keep one subtree mounted across layout and tab switches so a live upload, file path
// or comparison never has to be reconstructed when the viewport changes.
export function Workspace({ run, progress, files }: { run: Run; progress: ReactNode; files: ReactNode }) {
  const { layout, drawer, project } = run;
  const sheet = layout.mobile && drawer;
  const visible = layout.mobile ? drawer : layout.panel;
  const container = useRef<HTMLDivElement>(null);
  function dismiss() {
    run.select();
    if (layout.mobile) run.setDrawer(false);
    else {
      layout.showPanel(false);
      document.getElementById("workspace-toggle")?.focus();
    }
  }
  useLayoutEffect(() => {
    if (!sheet) return;
    const previous = document.activeElement;
    const chat = container.current!.parentElement!.querySelector<HTMLElement>(".run-chat")!;
    chat.inert = true;
    container.current!.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
    return () => {
      chat.inert = false;
      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
    };
  }, [sheet]);
  return (
    <>
      {sheet && <div className="sheet-backdrop" onClick={dismiss} />}
      <div
        ref={container}
        className={layout.mobile ? "run-drawer" : "run-panel"}
        style={{ "--run-width": layout.size + "px" } as CSSProperties}
        hidden={!visible}
        role={sheet ? "dialog" : undefined}
        aria-modal={sheet || undefined}
        aria-label={sheet ? "工作区" : undefined}
        onKeyDown={(e) => {
          if (sheet && e.key === "Escape" && e.currentTarget.contains(e.target as Node)) dismiss();
        }}
      >
        {!layout.mobile && <Divider run={run} />}
        <section className="run-progress" aria-label={project ? "项目文件区" : "执行进度"}>
          <div className="progress-heading">
            <div
              role="tablist"
              aria-label="工作区"
              onKeyDown={(e) => {
                if (["ArrowRight", "ArrowLeft", "Home", "End"].includes(e.key)) {
                  e.preventDefault();
                  const next = e.key === "End" || (e.key !== "Home" && !project);
                  run.show(next);
                  document.getElementById(next ? "files-tab" : "progress-tab")?.focus();
                }
              }}
            >
              <button
                role="tab"
                id="progress-tab"
                aria-controls="progress-view"
                tabIndex={project ? -1 : 0}
                aria-selected={!project}
                onClick={() => run.show(false)}
              >
                <Activity />
                进度
              </button>
              <button
                role="tab"
                id="files-tab"
                aria-controls="files-view"
                tabIndex={project ? 0 : -1}
                aria-selected={project}
                onClick={() => run.show(true)}
              >
                <FolderOpen />
                文件
              </button>
            </div>
            {!project && run.turn && (
              <button aria-label="刷新进度" onClick={run.reload}>
                <RefreshCw />
              </button>
            )}
            <button
              aria-label={project ? "关闭项目" : sheet ? "关闭执行进度" : "收起执行进度"}
              title={sheet ? "关闭工作区" : "收起工作区"}
              onClick={dismiss}
            >
              {sheet ? <X /> : <PanelRightClose />}
            </button>
          </div>
          <div role="tabpanel" id="progress-view" aria-labelledby="progress-tab" hidden={project}>
            {progress}
          </div>
          <div role="tabpanel" id="files-view" aria-labelledby="files-tab" hidden={!project}>
            {files}
          </div>
        </section>
      </div>
    </>
  );
}
