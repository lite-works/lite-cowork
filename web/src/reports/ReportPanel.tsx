/**
 * Local weekly report panel.
 *
 * The panel runs entirely on this machine: it asks the local service to scan a
 * registered folder, reviews what came back, and only writes an output after
 * the user confirms it. Nothing here calls a cloud model.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, ChevronDown, FileText, FolderOpen, RotateCcw, Save, Undo2, X } from "lucide-react";
import { reportApi, toBase64, type ReportScanFile } from "./api";
import { readInputs } from "./inputs";
import { makeBrief } from "./brief";
import {
  formatMoney,
  generateReportWorkbook,
  reportCompletenessError,
  verifyReportWorkbook,
  type ReportEntry,
  type ReportModel,
} from "./core";
import {
  loadTemplates,
  removeTemplate,
  saveTemplate,
  type ReportTemplate,
} from "./templates";

/** Per-file outcome shown in the coverage table. */
type FileOutcome = { path: string; state: "read" | "skipped" | "failed"; detail?: string };

const LAST_OUTPUT_KEY = "lite-cowork-report-last-output";

/**
 * Derive what happened to each detected file from the reviewed model.
 *
 * The core review model is the only source of truth: a file that carries
 * coverage was read, a file with an error was failed, everything else was
 * skipped.
 */
function outcomesFor(files: ReportScanFile[], model: ReportModel): FileOutcome[] {
  if (!model.complete) {
    return files.map((file) => ({
      path: file.path,
      state: file.issue ? "failed" : "skipped",
      detail: "not reviewed because the report is incomplete",
    }));
  }
  return files.map((file) => {
    const coverage = model.coverage.find((item) => item.filename === file.path);
    if (coverage) {
      return { path: file.path, state: "read", detail: `${coverage.totalRows} rows` };
    }
    const issues = model.issues.filter((issue) => issue.source?.filename === file.path);
    if (issues.some((issue) => issue.severity === "error")) {
      return { path: file.path, state: "failed", detail: issues[0]?.code };
    }
    if (issues.length) {
      return { path: file.path, state: "skipped", detail: issues[0]?.code };
    }
    return { path: file.path, state: "skipped", detail: "not reviewed" };
  });
}

function loadLastOutput(): SavedOutput | null {
  try {
    const raw = window.localStorage.getItem(LAST_OUTPUT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.path === "string" ? (parsed as SavedOutput) : null;
  } catch {
    return null;
  }
}

function persistLastOutput(output: SavedOutput | null): void {
  try {
    if (output) window.localStorage.setItem(LAST_OUTPUT_KEY, JSON.stringify(output));
    else window.localStorage.removeItem(LAST_OUTPUT_KEY);
  } catch {
    /* A blocked store must not break the run. */
  }
}
import "./reports.css";

export type ReportLanguage = "zh" | "en";

export interface ReportWorkspace {
  id: string;
  name: string;
  /** Absolute path of the registered folder when the service exposes it. */
  path?: string;
}

export interface ReportPanelProps {
  lang: ReportLanguage;
  workspaces: ReportWorkspace[];
  /** Currently selected workspace id. */
  workspace: string;
  onWorkspace: (id: string) => void;
  /** Opens the native folder picker and registers the chosen folder. */
  onAddWorkspace: () => void;
  onClose: () => void;
}

type SaveKind = "xlsx" | "docx";

interface PendingSave {
  kind: SaveKind;
  name: string;
  bytes: Uint8Array;
  /** Model revision the confirmation was prepared for. */
  revision: number;
  checks: string[];
}

interface SavedOutput {
  kind: SaveKind;
  name: string;
  path: string;
  templateId?: string;
}

const text = {
  zh: {
    title: "本地周报",
    boundary: "全部在本机完成：只读取已登记的文件夹，不上传文件，也不调用云端模型。",
    folder: "工作文件夹",
    addFolder: "添加文件夹",
    scan: "开始扫描",
    rescan: "重新扫描",
    scanning: "正在扫描本地文件夹…",
    retry: "重试",
    detected: "检测到",
    read: "已读取",
    cited: "已引用",
    failed: "失败",
    files: "文件",
    issues: "问题",
    issuesEmpty: "没有发现问题。",
    coverage: "读取明细",
    coverageEmpty: "还没有读取任何文件。",
    rows: "行",
    counted: "计入",
    duplicate: "重复",
    conflict: "冲突",
    rejected: "被拒",
    conflicts: "冲突与计算",
    conflictsEmpty: "没有冲突或重复项。",
    totals: "合计",
    totalsEmpty: "没有可合计的金额。",
    inspect: "查看行",
    narrow: "缩小范围",
    narrowHint: "取消勾选的文件不会进入本次报告，然后点击“应用选择”。",
    apply: "应用选择",
    reportTitle: "报告标题",
    saveXlsx: "保存 XLSX",
    saveDocx: "保存 Word 简报",
    confirmTitle: "确认保存",
    confirmHint: "文件已在内存中生成并校验，确认后才会写入本机文件夹。",
    confirm: "确认保存",
    cancel: "取消",
    saved: "已保存",
    undo: "撤销保存",
    undone: "已撤销",
    templates: "任务模板",
    templateName: "模板名称",
    templateInstructions: "输出约定",
    templateRules: "规则",
    templateSave: "保存模板",
    templateRepeat: "重复",
    templateEmpty: "还没有保存的模板。",
    noFolder: "请先选择一个已登记的文件夹。",
    emptyScan: "这个文件夹里没有可读取的表格。",
    reportIncomplete: "输入超过报告处理上限；当前结果不完整，不能保存 XLSX 或 Word 简报。请缩小文件范围或拆分输入后重新扫描。",
    failedScan: "扫描失败",
    saving: "正在保存…",
    close: "关闭",
    rowsCount: "行",
    figures: "条",
  },
  en: {
    title: "Local weekly report",
    boundary: "Runs entirely on this machine: it reads a registered folder, uploads nothing and calls no cloud model.",
    folder: "Work folder",
    addFolder: "Add folder",
    scan: "Scan folder",
    rescan: "Re-scan",
    scanning: "Scanning the local folder…",
    retry: "Retry",
    detected: "Detected",
    read: "Read",
    cited: "Cited",
    failed: "Failed",
    files: "Files",
    issues: "Issues",
    issuesEmpty: "No issues were found.",
    coverage: "Coverage",
    coverageEmpty: "No file was read yet.",
    rows: "rows",
    counted: "counted",
    duplicate: "duplicate",
    conflict: "conflict",
    rejected: "rejected",
    conflicts: "Conflicts and calculations",
    conflictsEmpty: "No conflicts or duplicates were found.",
    totals: "Totals",
    totalsEmpty: "There is nothing to total.",
    inspect: "Inspect rows",
    narrow: "Narrow files",
    narrowHint: "Unchecked files stay out of this report. Apply the selection afterwards.",
    apply: "Apply selection",
    reportTitle: "Report title",
    saveXlsx: "Save XLSX",
    saveDocx: "Save Word brief",
    confirmTitle: "Confirm save",
    confirmHint: "The file was built and verified in memory. It is written to this folder only after you confirm.",
    confirm: "Confirm save",
    cancel: "Cancel",
    saved: "Saved",
    undo: "Undo save",
    undone: "Undone",
    templates: "Task templates",
    templateName: "Template name",
    templateInstructions: "Output conventions",
    templateRules: "Rules",
    templateSave: "Save template",
    templateRepeat: "Repeat",
    templateEmpty: "No template is saved yet.",
    noFolder: "Choose a registered folder first.",
    emptyScan: "This folder has no readable table.",
    reportIncomplete: "A report input limit was reached. This result is incomplete and cannot be saved as XLSX or Word. Narrow the files or split the inputs, then scan again.",
    failedScan: "Scan failed",
    saving: "Saving…",
    close: "Close",
    rowsCount: "rows",
    figures: "figures",
  },
} as const;


function stamp(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}`
  );
}

function severityClass(severity: string): string {
  return severity === "error" ? "error" : severity === "warning" ? "warning" : "info";
}

export function ReportPanel({
  lang,
  workspaces,
  workspace,
  onWorkspace,
  onAddWorkspace,
  onClose,
}: ReportPanelProps) {
  const c = text[lang];
  const [phase, setPhase] = useState<"idle" | "scanning" | "review" | "error">("idle");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [scan, setScan] = useState<{ snapshot: string; files: ReportScanFile[] } | null>(null);
  const [fileStatus, setFileStatus] = useState<FileOutcome[]>([]);
  const [model, setModel] = useState<ReportModel | null>(null);
  const [excluded, setExcluded] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const [revision, setRevision] = useState(0);
  const [pending, setPending] = useState<PendingSave | null>(null);
  const [outputs, setOutputs] = useState<SavedOutput[]>([]);
  const [saving, setSaving] = useState(false);
  const [selectedFile, setSelectedFile] = useState("");
  const [templates, setTemplates] = useState<ReportTemplate[]>([]);
  const [templateName, setTemplateName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [rules, setRules] = useState("");
  const [activeTemplate, setActiveTemplate] = useState("");
  const abort = useRef<AbortController | null>(null);

  const current = workspaces.find((item) => item.id === workspace);
  // The service identifies a registered folder by its project id.
  const folderId = workspace;
  const reportBlocked = model ? reportCompletenessError(model) !== null : false;

  useEffect(() => {
    setTemplates(loadTemplates());
    const last = loadLastOutput();
    if (last) setOutputs([last]);
    return () => abort.current?.abort();
  }, []);

  const rebuild = useCallback(
    async (nextTitle: string, nextExcluded: string[]) => {
      if (!scan) return;
      try {
        const kept = scan.files.filter((file) => !nextExcluded.includes(file.path));
        const read = await readInputs(kept);
        setFileStatus(outcomesFor(scan.files, read));
        setModel({ ...read, title: nextTitle.trim() || read.title });
        setRevision((value) => value + 1);
        setPending(null);
      } catch (e) {
        setError(e instanceof Error ? e.message : c.failedScan);
      }
    },
    [scan, c.failedScan],
  );

  const runScan = useCallback(
    async (target?: string) => {
      const folder = target ?? folderId;
      if (!folder) {
        setError(c.noFolder);
        setPhase("error");
        return;
      }
      abort.current?.abort();
      const controller = new AbortController();
      abort.current = controller;
      setPhase("scanning");
      setError("");
      setNotice("");
      setPending(null);
      setSelectedFile("");
      // A re-scan starts from nothing: no result from the previous run is kept.
      setScan(null);
      setModel(null);
      setFileStatus([]);
      setExcluded([]);
      try {
        const result = await reportApi.scan(folder, controller.signal);
        const read = await readInputs(result.files);
        setScan({ snapshot: result.snapshot, files: result.files });
        setFileStatus(outcomesFor(result.files, read));
        setModel({ ...read, title: title.trim() || read.title });
        setRevision((value) => value + 1);
        setPhase("review");
      } catch (e) {
        if (controller.signal.aborted) return;
        setError(e instanceof Error ? e.message : c.failedScan);
        setPhase("error");
      }
    },
    [folderId, title, c.failedScan, c.noFolder],
  );

  const prepareSave = async (kind: SaveKind) => {
    if (!model || !scan) return;
    if (reportCompletenessError(model)) {
      setPending(null);
      setError(c.reportIncomplete);
      return;
    }
    setPending(null);
    setSaving(true);
    setError("");
    setNotice("");
    try {
      if (kind === "xlsx") {
        const bytes = await generateReportWorkbook(model);
        const verification = await verifyReportWorkbook(bytes, model);
        const checks = verification.checks.map(
          (check) => `${check.ok ? "OK" : "FAIL"} · ${check.name} · ${check.detail}`,
        );
        if (!verification.ok) {
          setError(checks.filter((line) => line.startsWith("FAIL")).join("; "));
          return;
        }
        setPending({
          kind,
          name: `weekly-report-${stamp()}.xlsx`,
          bytes,
          revision,
          checks,
        });
      } else {
        const bytes = await makeBrief(model);
        setPending({
          kind,
          name: `weekly-report-${stamp()}.docx`,
          bytes,
          revision,
          checks: [lang === "zh" ? "简报与工作簿来自同一次审阅。" : "Brief built from the same reviewed model."],
        });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : c.failedScan);
    } finally {
      setSaving(false);
    }
  };

  const confirmSave = async () => {
    if (!pending || !scan) return;
    if (!model || reportCompletenessError(model)) {
      setPending(null);
      setError(c.reportIncomplete);
      return;
    }
    if (pending.revision !== revision) {
      setError(lang === "zh" ? "报告已变化，请重新生成后再确认。" : "The report changed. Prepare the save again.");
      setPending(null);
      return;
    }
    setSaving(true);
    setError("");
    try {
      const result = await reportApi.save({
        workspace: folderId,
        snapshot: scan.snapshot,
        name: pending.name,
        data: toBase64(pending.bytes),
      });
      const output: SavedOutput = {
        kind: pending.kind,
        name: result.name,
        path: result.path,
        templateId: activeTemplate || undefined,
      };
      setOutputs((previous) => [output, ...previous]);
      persistLastOutput(output);
      setNotice(`${c.saved}: ${result.name}`);
      setPending(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : c.failedScan);
    } finally {
      setSaving(false);
    }
  };

  const undoOutput = async (output: SavedOutput) => {
    setSaving(true);
    setError("");
    try {
      await reportApi.undo({ workspace: folderId, path: output.path });
      const remaining = outputs.filter((item) => item.path !== output.path);
      setOutputs(remaining);
      persistLastOutput(remaining[0] ?? null);
      setNotice(c.undone);
    } catch (e) {
      setError(e instanceof Error ? e.message : c.failedScan);
    } finally {
      setSaving(false);
    }
  };

  const storeTemplate = () => {
    if (!templateName.trim()) return;
    const saved = saveTemplate({
      name: templateName.trim(),
      workspaceId: workspace,
      workspacePath: current?.name ?? "",
      instructions,
      rules,
    });
    setTemplates(loadTemplates());
    setActiveTemplate(saved.id);
    setNotice(`${c.templateSave}: ${saved.name}`);
  };

  const repeatTemplate = async (template: ReportTemplate) => {
    setActiveTemplate(template.id);
    setTemplateName(template.name);
    setInstructions(template.instructions);
    setRules(template.rules);
    onWorkspace(template.workspaceId);
    await runScan(template.workspaceId);
  };

  const detected = scan?.files.length ?? 0;
  const readCount = fileStatus.filter((file) => file.state === "read").length;
  const cited = model?.sources.length ?? 0;
  const failed = fileStatus.filter((file) => file.state === "failed").length;
  const conflicts = useMemo(
    () => (model?.entries ?? []).filter((entry) => entry.status === "conflict"),
    [model],
  );
  const duplicates = useMemo(
    () => (model?.entries ?? []).filter((entry) => entry.status === "duplicate"),
    [model],
  );
  const inspected = useMemo(() => {
    if (!model || !selectedFile) return [];
    return model.entries.filter((entry) => entry.source.filename === selectedFile);
  }, [model, selectedFile]);

  return (
    <div className="report-overlay" role="dialog" aria-modal="true" aria-label={c.title} data-testid="report-panel">
      <section className="report-panel">
        <header className="report-head">
          <div>
            <span className="report-kicker">Lite Reports</span>
            <h2>{c.title}</h2>
            <p className="report-boundary" data-testid="report-boundary">{c.boundary}</p>
          </div>
          <button className="icon-button" onClick={onClose} aria-label={c.close} data-testid="report-close">
            <X size={17} />
          </button>
        </header>

        <div className="report-toolbar">
          <label className="report-field">
            <span>{c.folder}</span>
            <select
              className="report-select"
              data-testid="report-folder-select"
              value={workspace}
              onChange={(event) => onWorkspace(event.target.value)}
            >
              <option value="">{c.folder}</option>
              {workspaces.map((item) => (
                <option key={item.id} value={item.id}>{item.name}</option>
              ))}
            </select>
          </label>
          <button className="secondary-button" data-testid="report-add-folder" onClick={onAddWorkspace}>
            <FolderOpen size={15} />
            {c.addFolder}
          </button>
          <button
            className="primary-button"
            data-testid="report-scan"
            disabled={phase === "scanning" || workspaces.length === 0}
            onClick={() => void runScan()}
          >
            <RotateCcw size={15} />
            {phase === "review" ? c.rescan : c.scan}
          </button>
        </div>

        {phase === "scanning" && (
          <p className="report-note" data-testid="report-scanning">{c.scanning}</p>
        )}
        {error && (
          <div className="report-error" data-testid="report-error">
            <AlertTriangle size={15} />
            <span>{error}</span>
            <button className="secondary-button" data-testid="report-retry" onClick={() => void runScan()}>
              {c.retry}
            </button>
          </div>
        )}
        {notice && !error && (
          <p className="report-notice" data-testid="report-notice">
            <Check size={14} />
            {notice}
          </p>
        )}

        {model && scan && (
          <>
            <div className="report-stats" data-testid="report-stats">
              <div className="report-stat">
                <b data-testid="report-count-detected">{detected}</b>
                <span>{c.detected}</span>
              </div>
              <div className="report-stat">
                <b data-testid="report-count-read">{readCount}</b>
                <span>{c.read}</span>
              </div>
              <div className="report-stat">
                <b data-testid="report-count-cited">{cited}</b>
                <span>{c.cited}</span>
              </div>
              <div className="report-stat failed">
                <b data-testid="report-count-failed">{failed}</b>
                <span>{c.failed}</span>
              </div>
            </div>
            {reportBlocked && (
              <div className="report-error" role="alert" data-testid="report-incomplete">
                <AlertTriangle size={15} />
                <span>{c.reportIncomplete}</span>
              </div>
            )}

            <section className="report-section">
              <header>
                <h3>{c.issues}</h3>
                <span className="report-count">{model.issues.length}</span>
              </header>
              {model.issues.length === 0 ? (
                <p className="report-note">{c.issuesEmpty}</p>
              ) : (
                <ul className="report-issues" data-testid="report-issues">
                  {model.issues.map((issue, index) => (
                    <li key={`${issue.code}-${index}`} className={`report-issue ${severityClass(issue.severity)}`} data-testid={`report-issue-${index}`}>
                      <span className="report-issue-severity">{issue.severity}</span>
                      <div>
                        <b>{issue.message}</b>
                        {issue.source && <span className="report-issue-source">{issue.source.filename}{issue.source.row !== undefined ? ` · row ${issue.source.row}` : ""}</span>}
                        {issue.detail && <span className="report-issue-detail">{issue.detail}</span>}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="report-section">
              <header>
                <h3>{c.coverage}</h3>
              </header>
              {fileStatus.length === 0 ? (
                <p className="report-note">{c.coverageEmpty}</p>
              ) : (
                <div className="report-table-wrap">
                  <table className="report-table" data-testid="report-coverage">
                    <thead>
                      <tr>
                        <th>{c.files}</th>
                        <th>{c.rows}</th>
                        <th>{c.counted}</th>
                        <th>{c.duplicate}</th>
                        <th>{c.conflict}</th>
                        <th>{c.rejected}</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {fileStatus.map((file) => {
                        const coverage = model.coverage.find((item) => item.filename === file.path);
                        return (
                          <tr key={file.path} data-testid={`report-coverage-${file.path}`}>
                            <td>
                              <FileText size={14} />
                              <span>{file.path}</span>
                              {file.state !== "read" && <em className={`report-file-state ${file.state}`}>{file.state}</em>}
                            </td>
                            <td>{model.complete ? coverage?.totalRows ?? 0 : "—"}</td>
                            <td>{model.complete ? coverage?.includedRows ?? 0 : "—"}</td>
                            <td>{model.complete ? coverage?.duplicateRows ?? 0 : "—"}</td>
                            <td>{model.complete ? coverage?.conflictRows ?? 0 : "—"}</td>
                            <td>{model.complete ? coverage?.rejectedRows ?? 0 : "—"}</td>
                            <td>
                              <button
                                className="report-link"
                                data-testid={`report-inspect-${file.path}`}
                                disabled={file.state !== "read" || !model.complete}
                                onClick={() => setSelectedFile(file.path === selectedFile ? "" : file.path)}
                              >
                                {c.inspect}
                                <ChevronDown size={13} />
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {selectedFile && (
              <section className="report-section" data-testid="report-rows">
                <header>
                  <h3>{c.inspect} · {selectedFile}</h3>
                  <span className="report-count">{inspected.length} {c.rowsCount}</span>
                </header>
                <div className="report-table-wrap">
                  <table className="report-table">
                    <thead>
                      <tr>
                        <th>id</th>
                        <th>date</th>
                        <th>amount</th>
                        <th>kind</th>
                        <th>status</th>
                        <th>source</th>
                      </tr>
                    </thead>
                    <tbody>
                      {inspected.map((entry: ReportEntry) => (
                        <tr key={entry.id + entry.reference} data-testid={`report-row-${entry.sourceId}`}>
                          <td>{entry.id}</td>
                          <td>{entry.date ?? "—"}</td>
                          <td>{formatMoney(entry.amountCents)} {entry.currency}</td>
                          <td>{entry.kind}</td>
                          <td>{entry.status}</td>
                          <td>{entry.reference}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            <section className="report-section">
              <header>
                <h3>{c.conflicts}</h3>
              </header>
              {conflicts.length === 0 && duplicates.length === 0 ? (
                <p className="report-note">{c.conflictsEmpty}</p>
              ) : (
                <ul className="report-list" data-testid="report-conflicts">
                  {conflicts.map((entry) => (
                    <li key={`${entry.sourceId}-conflict`} data-testid={`report-conflict-${entry.sourceId}`}>
                      <AlertTriangle size={14} />
                      <b>{entry.id}</b>
                      <span>{entry.reference}</span>
                    </li>
                  ))}
                  {duplicates.map((entry) => (
                    <li key={`${entry.sourceId}-duplicate`} data-testid={`report-duplicate-${entry.sourceId}`}>
                      <FileText size={14} />
                      <b>{entry.id}</b>
                      <span>{entry.reference}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="report-section">
              <header>
                <h3>{c.totals}</h3>
              </header>
              {model.totals.length === 0 ? (
                <p className="report-note">{c.totalsEmpty}</p>
              ) : (
                <ul className="report-totals" data-testid="report-totals">
                  {model.totals.map((total) => (
                    <li key={total.label} data-testid={`report-total-${total.label}`}>
                      <b>{formatMoney(total.amountCents)}</b>
                      <span>{total.label}</span>
                      <span>{total.entryCount} {c.figures}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="report-section">
              <header>
                <h3>{c.narrow}</h3>
              </header>
              <p className="report-note">{c.narrowHint}</p>
              <ul className="report-files" data-testid="report-files">
                {scan.files.map((file) => (
                  <li key={file.path}>
                    <label>
                      <input
                        type="checkbox"
                        data-testid={`report-file-toggle-${file.path}`}
                        checked={!excluded.includes(file.path)}
                        onChange={(event) =>
                          setExcluded((previous) =>
                            event.target.checked
                              ? previous.filter((item) => item !== file.path)
                              : [...previous, file.path],
                          )
                        }
                      />
                      <span>{file.path}</span>
                    </label>
                  </li>
                ))}
              </ul>
              <button
                className="secondary-button"
                data-testid="report-apply-selection"
                onClick={() => void rebuild(title, excluded)}
              >
                <Check size={15} />
                {c.apply}
              </button>
            </section>

            <section className="report-section">
              <header>
                <h3>{c.reportTitle}</h3>
              </header>
              <input
                className="report-input"
                data-testid="report-title-input"
                value={title}
                placeholder={model.title}
                onChange={(event) => setTitle(event.target.value)}
                onBlur={() => void rebuild(title, excluded)}
              />
            </section>
          </>
        )}

        {model && scan && (
          <section className="report-section report-actions">
            <header>
              <h3>{c.saveXlsx}</h3>
            </header>
            <div className="report-button-row">
              <button
                className="primary-button"
                data-testid="report-save-xlsx"
                disabled={saving || reportBlocked}
                onClick={() => void prepareSave("xlsx")}
              >
                <Save size={15} />
                {c.saveXlsx}
              </button>
              <button
                className="secondary-button"
                data-testid="report-save-docx"
                disabled={saving || reportBlocked}
                onClick={() => void prepareSave("docx")}
              >
                <FileText size={15} />
                {c.saveDocx}
              </button>
              {saving && <span className="report-note">{c.saving}</span>}
            </div>

            {pending && (
              <div className="report-confirm" data-testid="report-confirm">
                <h4>{c.confirmTitle}</h4>
                <p className="report-note">{c.confirmHint}</p>
                <input
                  className="report-input"
                  data-testid="report-save-name"
                  value={pending.name}
                  onChange={(event) => setPending({ ...pending, name: event.target.value })}
                />
                <ul className="report-checks">
                  {pending.checks.map((check) => (
                    <li key={check} data-testid="report-check">{check}</li>
                  ))}
                </ul>
                <div className="report-button-row">
                  <button
                    className="primary-button"
                    data-testid="report-confirm-save"
                    disabled={saving || pending.revision !== revision}
                    onClick={() => void confirmSave()}
                  >
                    <Check size={15} />
                    {c.confirm}
                  </button>
                  <button
                    className="secondary-button"
                    data-testid="report-cancel-save"
                    onClick={() => setPending(null)}
                  >
                    {c.cancel}
                  </button>
                </div>
              </div>
            )}

            {outputs.length > 0 && (
              <ul className="report-list" data-testid="report-outputs">
                {outputs.map((output) => (
                  <li key={output.path} data-testid={`report-output-${output.name}`}>
                    <FileText size={14} />
                    <b>{output.name}</b>
                    <span className="report-output-path">{output.path}</span>
                    <button
                      className="report-link"
                      data-testid={`report-undo-${output.name}`}
                      disabled={saving}
                      onClick={() => void undoOutput(output)}
                    >
                      <Undo2 size={13} />
                      {c.undo}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        <section className="report-section" data-testid="report-templates">
          <header>
            <h3>{c.templates}</h3>
          </header>
          <div className="report-template-form">
            <input
              className="report-input"
              data-testid="report-template-name"
              value={templateName}
              placeholder={c.templateName}
              onChange={(event) => setTemplateName(event.target.value)}
            />
            <textarea
              className="report-input report-textarea"
              data-testid="report-template-instructions"
              rows={2}
              value={instructions}
              placeholder={c.templateInstructions}
              onChange={(event) => setInstructions(event.target.value)}
            />
            <textarea
              className="report-input report-textarea"
              data-testid="report-template-rules"
              rows={2}
              value={rules}
              placeholder={c.templateRules}
              onChange={(event) => setRules(event.target.value)}
            />
            <button
              className="secondary-button"
              data-testid="report-template-save"
              disabled={!templateName.trim()}
              onClick={storeTemplate}
            >
              <Save size={15} />
              {c.templateSave}
            </button>
          </div>
          {templates.length === 0 ? (
            <p className="report-note">{c.templateEmpty}</p>
          ) : (
            <ul className="report-list" data-testid="report-template-list">
              {templates.map((template) => {
                const last = outputs.find((output) => output.templateId === template.id);
                return (
                  <li key={template.id} data-testid={`report-template-${template.id}`}>
                    <b>{template.name}</b>
                    <span className="report-template-meta">{template.workspacePath}</span>
                    {last && <span className="report-template-meta">{last.name}</span>}
                    <button
                      className="report-link"
                      data-testid={`report-template-repeat-${template.id}`}
                      onClick={() => void repeatTemplate(template)}
                    >
                      <RotateCcw size={13} />
                      {c.templateRepeat}
                    </button>
                    <button
                      className="report-link"
                      data-testid={`report-template-remove-${template.id}`}
                      onClick={() => {
                        removeTemplate(template.id);
                        setTemplates(loadTemplates());
                      }}
                    >
                      <X size={13} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </section>
    </div>
  );
}
