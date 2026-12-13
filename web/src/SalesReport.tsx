import { useEffect, useMemo, useRef, useState } from "react";
import { Check, FileText, LoaderCircle, RefreshCw, ShieldCheck, X } from "lucide-react";
import { api } from "./api";
import type { Task, Workspace } from "./types";
import "./sales-report.css";

type Props = {
  lang: "en" | "zh";
  workspaces: Workspace[];
  tasks: Task[];
  initialWorkspace?: string;
  repeatTaskId?: string;
  onAddWorkspace?: () => void;
  onCreated: (task: Task) => void;
};

export default function SalesReport({ lang, workspaces, tasks, initialWorkspace, repeatTaskId, onAddWorkspace, onCreated }: Props) {
  const zh = lang === "zh";
  const [workspaceId, setWorkspaceId] = useState(initialWorkspace || "");
  const [csvPaths, setCsvPaths] = useState<string[]>([]);
  const [path, setPath] = useState("");
  const [repeatFrom, setRepeatFrom] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<{ id: string; path: string; body: string } | null>(null);
  const [updated, setUpdated] = useState<Record<string, Task>>({});
  const pending = useRef<{ key: string; id: string } | null>(null);
  const [refresh, setRefresh] = useState(0);
  const appliedRepeat = useRef("");

  useEffect(() => {
    let active = true;
    if (!workspaceId) { setCsvPaths([]); setPath(""); return; }
    void api.files(workspaceId).then(({ files }) => {
      if (!active) return;
      const csv = files.filter((item) => item.toLowerCase().endsWith(".csv"));
      setCsvPaths(csv);
      setPath((current) => csv.includes(current) ? current : !repeatFrom && csv.length === 1 ? csv[0] : "");
    }).catch((cause) => active && setError(cause instanceof Error ? cause.message : "Unable to list CSV files"));
    return () => { active = false; };
  }, [workspaceId, repeatFrom, refresh]);

  useEffect(() => {
    if (!repeatTaskId || appliedRepeat.current === repeatTaskId) return;
    const previous = updated[repeatTaskId] || tasks.find((task) => task.id === repeatTaskId);
    if (previous?.status !== "applied" || previous.report?.kind !== "sales") return;
    appliedRepeat.current = repeatTaskId;
    setWorkspaceId(previous.workspace);
    setPath(previous.report.sourcePath);
    setRepeatFrom(previous.id);
    setError("");
  }, [repeatTaskId, tasks, updated]);

  useEffect(() => {
    if (initialWorkspace && !workspaceId) setWorkspaceId(initialWorkspace);
  }, [initialWorkspace, workspaceId]);

  useEffect(() => {
    if (!preview) return;
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") setPreview(null); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [preview]);

  const reports = useMemo(() => {
    const rows = new Map<string, Task>();
    for (const task of tasks) if (task.report?.kind === "sales") rows.set(task.id, task);
    for (const task of Object.values(updated)) rows.set(task.id, task);
    return [...rows.values()].filter((task) => task.workspace === workspaceId).sort((a, b) => b.created.localeCompare(a.created));
  }, [tasks, updated, workspaceId]);

  const chooseFile = async (file?: File) => {
    setError("");
    if (!file) return;
    if (!workspaceId) { setError(zh ? "请先选择工作区。" : "Choose a workspace first."); return; }
    if (!file.name.toLowerCase().endsWith(".csv")) { setError(zh ? "请选择 CSV 文件。" : "Choose a CSV file."); return; }
    setBusy("upload");
    try {
      const result = await api.upload(workspaceId, file);
      const { files } = await api.files(workspaceId);
      const csv = files.filter((item) => item.toLowerCase().endsWith(".csv"));
      setCsvPaths(csv);
      setPath(result.path);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to add CSV");
    } finally { setBusy(""); }
  };

  const create = async () => {
    setError("");
    if (busy || !workspaceId || !path || !csvPaths.includes(path)) return;
    // Reuse the request ID if the host committed a draft but the reply was lost.
    const key = JSON.stringify([workspaceId, path, repeatFrom]);
    if (pending.current?.key !== key) pending.current = { key, id: crypto.randomUUID() };
    setBusy("create");
    try {
      const task = await api.createSalesReport({
        id: pending.current.id, workspace: workspaceId, path,
        ...(repeatFrom ? { previousTaskId: repeatFrom } : {}),
      });
      setUpdated((value) => ({ ...value, [task.id]: task }));
      pending.current = null;
      setRepeatFrom("");
      onCreated(task);
    } catch (cause) {
      setError(cause instanceof Error ? (zh ? localize(cause.message) : cause.message) : "Unable to create report");
    } finally { setBusy(""); }
  };

  const review = async (task: Task, action: "apply" | "reject") => {
    setError(""); setBusy(`${action}:${task.id}`);
    try {
      const updatedTask = action === "apply" ? await api.apply(task.id) : await api.reject(task.id);
      setUpdated((value) => ({ ...value, [updatedTask.id]: updatedTask }));
      onCreated(updatedTask);
    } catch (cause) {
      setError(cause instanceof Error ? (zh ? localize(cause.message) : cause.message) : "Unable to update report");
    } finally { setBusy(""); }
  };

  const openReport = async (task: Task) => {
    if (!task.report) return;
    try {
      const result = await api.file(task.workspace, task.report.outputPath, task.id);
      setPreview({ id: task.id, path: task.report.outputPath, body: new TextDecoder().decode(result.bytes) });
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Unable to open report"); }
  };

  const stateLabel = (task: Task) => task.status === "applied" ? (zh ? "已保存" : "Saved") :
    task.status === "rejected" ? (zh ? "已拒绝" : "Rejected") :
      task.status === "done" ? (zh ? "待审核" : "Review pending") : task.status;

  return <section className="sales-report" aria-labelledby="sales-report-title">
    <header className="sales-report-head">
      <div className="sales-report-icon"><FileText size={17} /></div>
      <div><h2 id="sales-report-title">{zh ? "销售周报" : "Sales reports"}</h2>
        <p>{zh ? "选择含 id 和 amount 两列的 CSV。计算在本机完成，保存前可预览。" : "Choose a CSV with id and amount columns. Review the local calculation before saving."}</p></div>
    </header>
    <div className="sales-report-form">
      <label htmlFor="sales-workspace">{zh ? "工作区" : "Workspace"}</label>
      <select id="sales-workspace" value={workspaceId} disabled={!!busy} onChange={(event) => {
        if (event.target.value === workspaceId) { setRefresh((value) => value + 1); return; }
        setWorkspaceId(event.target.value); setCsvPaths([]); setPath(""); setRepeatFrom(""); setError("");
      }}>
        <option value="">{zh ? "选择工作区" : "Choose a workspace"}</option>
        {workspaces.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
      {(!workspaces.length || !workspaceId) && onAddWorkspace && <button type="button" className="sales-add-workspace" onClick={onAddWorkspace}>{zh ? "选择文件夹…" : "Choose a folder…"}</button>}
      <label htmlFor="sales-csv">{zh ? "CSV 文件" : "CSV file"}</label>
      <div className="sales-csv-picker">
        <select id="sales-csv" value={path} disabled={!workspaceId || !!busy} onChange={(event) => setPath(event.target.value)}>
          <option value="">{zh ? "选择项目中的 CSV" : "Choose a project CSV"}</option>
          {csvPaths.map((item) => <option key={item} value={item}>{item}</option>)}
        </select>
        <label className="sales-file-label" htmlFor="sales-upload">{zh ? "添加 CSV…" : "Add CSV…"}</label>
        <input id="sales-upload" type="file" accept=".csv,text/csv" disabled={!workspaceId || !!busy} onChange={(event) => {
          void chooseFile(event.target.files?.[0]); event.currentTarget.value = "";
        }} />
      </div>
      {repeatFrom && <p className="sales-repeat-context">{zh ? "再次生成，可选择同一工作区中的其他 CSV。" : "Repeating a saved report. Choose a CSV in the same workspace."}</p>}
      <button className="sales-create" type="button" data-testid="sales-create" disabled={!workspaceId || !csvPaths.includes(path) || !!busy} onClick={() => void create()}>
        {busy === "create" ? <LoaderCircle className="spin" size={15} /> : <FileText size={15} />}
        {repeatFrom ? (zh ? "再做一次" : "Do it again") : (zh ? "生成销售报告" : "Create sales report")}
      </button>
      {error && <p role="alert" className="sales-error">{error}</p>}
    </div>

    <div className="sales-report-list">
      <h3>{zh ? "已生成的报告" : "Generated reports"}</h3>
      {!workspaceId && <p className="sales-empty">{zh ? "选择工作区以查看报告。" : "Choose a workspace to see its reports."}</p>}
      {workspaceId && !reports.length && <p className="sales-empty">{zh ? "此工作区还没有报告。" : "No reports in this workspace yet."}</p>}
      {reports.map((task) => <article key={task.id} className="sales-report-row" data-testid={`sales-report-${task.id}`}>
        <div className="sales-report-row-main">
          <button className="sales-report-open" type="button" onClick={() => void openReport(task)}>
            <FileText size={15} /><span>{task.report?.outputPath}</span>
          </button>
          <small>{task.report?.sourcePath} · {stateLabel(task)}</small>
        </div>
        <div className="sales-report-actions">
          {task.status === "done" && <>
            <button type="button" data-testid={`sales-apply-${task.id}`} className="sales-apply" disabled={!!busy} onClick={() => void review(task, "apply")}>
              {busy === `apply:${task.id}` ? <LoaderCircle className="spin" size={14} /> : <Check size={14} />}{zh ? "保存" : "Save"}
            </button>
            <button type="button" data-testid={`sales-reject-${task.id}`} className="sales-reject" disabled={!!busy} onClick={() => void review(task, "reject")}>
              <X size={14} />{zh ? "拒绝" : "Reject"}
            </button>
          </>}
          {task.status === "applied" && <button type="button" className="sales-repeat" data-testid={`sales-repeat-${task.id}`} disabled={!!busy} onClick={() => {
            setWorkspaceId(task.workspace); setPath(task.report?.sourcePath || ""); setRepeatFrom(task.id); setError("");
            setRefresh((value) => value + 1);
          }}><RefreshCw size={14} />{zh ? "再做一次" : "Do it again"}</button>}
          {task.status === "applied" && <ShieldCheck size={14} aria-label={zh ? "已保存" : "Saved"} />}
        </div>
        {task.report?.total && task.status !== "rejected" && (
          <div className="sales-total" data-testid="sales-report-result">
            <span>{zh ? "合计" : "Total"}</span>
            <strong>{task.report.total}</strong>
            <span>{zh ? `共 ${task.report.rows} 行` : `${task.report.rows} rows`}</span>
          </div>
        )}
      </article>)}
    </div>
    {preview && <div className="sales-preview-backdrop" onMouseDown={(event) => event.currentTarget === event.target && setPreview(null)}>
      <section className="sales-preview" role="dialog" aria-modal="true" aria-label={preview.path}>
        <header><b>{preview.path}</b><button type="button" autoFocus aria-label={zh ? "关闭" : "Close"} onClick={() => setPreview(null)}><X size={17} /></button></header>
        <pre>{preview.body}</pre>
      </section>
    </div>}
  </section>;
}

function localize(message: string) {
  if (message.startsWith("duplicate CSV column: ")) return "CSV 中有重复的列名 " + message.split(": ")[1];
  if (message.startsWith("invalid CSV near line ")) return "请检查 CSV 第 " + message.split(" ")[4].replace(":", "") + " 行的格式和列数。";
  if (message.startsWith("save the CSV as UTF-8")) return "请将 CSV 另存为 UTF-8 编码后再试。";
  if (message.startsWith("workspace changed since review")) return "工作区文件已改变。请拒绝旧草稿，再用最新文件生成周报。";
  if (message === "CSV must contain id and amount columns") return "CSV 必须包含 id 和 amount 列。";
  if (message.startsWith("missing id on CSV line ")) return `CSV 第 ${message.split(" ").at(-1)} 行缺少 id。`;
  if (message.startsWith("duplicate id ")) return `CSV 中有重复的 id：${message.slice(13)}`;
  if (message.startsWith("invalid decimal amount on CSV line ")) return `CSV 第 ${message.split(" ").at(-1)} 行的金额不是有效数字。`;
  if (message === "CSV contains no sales rows") return "CSV 中没有销售记录。";
  if (message === "previous sales report is unavailable") return "原销售报告尚未保存，或不属于此工作区。";
  if (message.startsWith("CSV file not found: ")) return `找不到 CSV 文件：${message.slice(20)}`;
  return message;
}
