import { useState } from "react";
import { FileDialog } from "../components/FileCard";
import { explain, request } from "../api/client";

export function Priority({
  value,
  change,
  account,
  disabled,
}: {
  value: number;
  change: (v: number) => void;
  account?: boolean;
  disabled: boolean;
}) {
  return (
    <label className="priority">
      {account ? "默认任务优先级" : "任务优先级"}
      <select value={value} disabled={disabled} onChange={(e) => change(Number(e.target.value))}>
        {!value && <option value="0">使用账号默认值</option>}
        <option value="1">1（普通）</option>
        <option value="2">2（较高）</option>
        <option value="3">3（最高）</option>
      </select>
    </label>
  );
}
export function Settings({
  value,
  saved,
  close,
}: {
  value: number;
  saved: (value: number) => void;
  close: () => void;
}) {
  const [choice, setPriority] = useState<number>();
  const priority = choice ?? value;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save() {
    setBusy(true);
    try {
      const result = await request<{ defaultPriority: number }>("account/priority", {
        defaultPriority: priority,
      });
      saved(result.defaultPriority);
      close();
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <FileDialog title="账号设置" closeLabel="关闭设置" close={close}>
      <div className="priority-settings">
        <Priority account value={priority} change={setPriority} disabled={busy} />
        <p>用于新提交的对话和任务。数字越大，排队优先级越高，不会中断正在执行的任务。</p>
        {error && <p role="alert">{error}</p>}
        <button className="primary" onClick={save} disabled={busy || !priority}>
          保存设置
        </button>
      </div>
    </FileDialog>
  );
}
