import { useRef, useState } from "react";
import { History, X } from "lucide-react";
import { request } from "./api";
import "./WorkspaceHistory.css";
type Version = {
  id: string;
  created: string;
  task?: string;
  prompt?: string;
  phase: string;
  paths: string[];
};
export function WorkspaceHistory({
  workspace,
  name,
  taskId,
  zh,
  blocked,
  onRestore,
}: {
  workspace: string;
  name: string;
  taskId?: string;
  zh: boolean;
  blocked: boolean;
  onRestore: () => void;
}) {
  const [onlyTask, filterTask] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const [list, setList] = useState<Version[]>([]),
    [query, search] = useState(""),
    [notice, notify] = useState(""),
    [busy, setBusy] = useState(false),
    [selected, select] = useState<Version>();
  const t = (a: string, b: string) => (zh ? a : b);
  async function refresh() {
    setList([]);
    const data = await request<Version[] | null>(
      "/api/checkpoints?workspace=" + encodeURIComponent(workspace),
    );
    setList(data ?? []);
  }
  async function open() {
    dialog.current?.showModal();
    filterTask(false);
    search("");
    notify("");
    select(undefined);
    setBusy(true);
    try {
      await refresh();
    } catch (e) {
      notify(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function restore(v: Version) {
    if (blocked || busy) return;
    setBusy(true);
    notify("");
    try {
      await request(
        "/api/checkpoints/" +
          encodeURIComponent(v.id) +
          "/restore?workspace=" +
          encodeURIComponent(workspace),
        {
          method: "POST",
          body: "{}",
        },
      );
      select(undefined);
      onRestore();
      search("");
      notify(
        t(
          "已恢复。恢复前的文件也已单独备份。",
          "Restored. The previous files were backed up.",
        ),
      );
      await refresh();
    } catch (e) {
      notify(String(e));
    } finally {
      setBusy(false);
    }
  }
  const shown = list.filter((v) => (!onlyTask || v.task === taskId) &&
    [v.prompt, v.task, v.created, ...v.paths]
      .join(" ")
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  return (
    <>
      <button className="versions-open" onClick={open} disabled={busy}>
        <History size={15} />
        {t("历史版本", "Versions")}
      </button>
      <dialog
        className="workspace-history"
        ref={dialog}
        onCancel={(e) => {
          if (busy) e.preventDefault();
        }}
        aria-label={t("历史版本", "Versions")}
      >
        <header>
          <strong>{t("历史版本", "Versions")}</strong>
          <button
            disabled={busy}
            aria-label={t("关闭", "Close")}
            onClick={() => dialog.current?.close()}
          >
            <X size={18} />
          </button>
        </header>
        <p>
          <bdi>{name}</bdi>
        </p>
        {taskId && <label><input type="checkbox" checked={onlyTask} disabled={busy} onChange={e=>{filterTask(e.target.checked); select(undefined)}}/> {t('只看当前任务的版本','Only versions from this task')}</label>}
        <input
          type="search"
          value={query}
          disabled={busy}
          placeholder={t(
            "搜索当时说过的话、文件名或日期",
            "Search instructions, file names or dates",
          )}
          onChange={(e) => {
            search(e.target.value);
            select(undefined);
          }}
        />
        {notice && <p role="status">{notice}</p>}
        {busy ? (
          <p>{t("处理中…", "Working…")}</p>
        ) : !shown.length && !notice ? (
          <p>
            {query || onlyTask
              ? t("没有匹配的版本", "No matches")
              : t(
                  "这个文件夹还没有版本记录",
                  "No versions for this folder yet",
                )}
          </p>
        ) : null}
        {blocked && (
          <p>
            {t(
              "请先结束正在运行的任务并保存编辑，再恢复版本。",
              "Finish running tasks and save your edits before restoring.",
            )}
          </p>
        )}
        {shown.map((v) => (
          <article key={v.id}>
            <small>
              {new Date(v.created).toLocaleString()} ·{" "}
              {v.phase === "before"
                ? t("修改前", "Before")
                : v.phase === "after"
                  ? t("修改后", "After")
                  : v.phase === "before_restore"
                    ? t("恢复前", "Before restore")
                    : v.phase}
            </small>
            <h3>{v.prompt || v.task || t("手动编辑", "Manual edit")}</h3>
            {v.paths.map((p) => (
              <div key={p}>
                <bdi>{p}</bdi>
              </div>
            ))}
            {selected?.id === v.id ? (
              <>
                <p>
                  {t(
                    "将先备份当前文件，再把上列路径恢复到当时的状态。当时不存在的文件会从工作区移除。",
                    "Current files will be backed up first. Listed files absent in this version will be removed.",
                  )}
                </p>
                <button disabled={busy} onClick={() => select(undefined)}>
                  {t("取消", "Cancel")}
                </button>
                <button
                  disabled={blocked || busy}
                  onClick={() => void restore(v)}
                >
                  {t("确认恢复", "Confirm restore")}
                </button>
              </>
            ) : (
              <button disabled={blocked || busy} onClick={() => select(v)}>
                {t("恢复这个版本", "Restore version")}
              </button>
            )}
          </article>
        ))}
      </dialog>
    </>
  );
}
