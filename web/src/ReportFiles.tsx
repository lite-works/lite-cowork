import { FileSpreadsheet, FileText, X } from "lucide-react";
import type { ReportEdit } from "./reportEdits";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "./api";
import "./reports.css";

export function selectionError(files: File[], zh: boolean) {
  if (files.some((f) => /^\.env($|\.)/i.test(f.name)))
    return zh ? "请在设置中加载密钥" : "Load credentials in Settings";
  if (
    files.length > 20 ||
    files.reduce((n, f) => n + f.size, 0) > 16 * 1024 * 1024
  )
    return zh ? "最多 20 个文件，合计 16 MiB" : "Up to 20 files, 16 MiB total";
  if (new Set(files.map((f) => f.name.toLowerCase())).size !== files.length)
    return zh ? "文件名重复，请重命名" : "Rename duplicate files first";
  return "";
}
type Sheet = { name: string; rows: string[][] };
type Answered = (question: string, answer: string) => void;
type Props = {
  runInApp?: (question: string, context: string) => void;
  useCopies: (files: File[]) => void;
  answered?: Answered;
  files: File[];
  zh: boolean;
  prompt: string;
  busy: boolean;
  remove: (f: File) => void;
  open?: File | "all";
  select: (f?: File | "all") => void;
};
export function ReportFiles({
  useCopies,
  runInApp,
  files,
  zh,
  prompt,
  busy,
  remove,
  open,
  select,
  answered,
}: Props) {
  const [expanded, setExpanded] = useState(false);
  const [last, setLast] = useState<{
    question: string;
    answer: string;
    files: File[];
  }>();
  const save: Answered = (question, answer) => {
    if (answered) answered(question, answer);
    else setLast({ question, answer, files });
  };
  return (
    <>
      {last && last.files === files && (
        <details open className="report-reply">
          <summary>{last.question}</summary>
          <div>{last.answer}</div>
        </details>
      )}
      <div className="composer-reports">
        <div className="report-chips">
          {(expanded ? files : files.slice(0, 2)).map((f) => (
            <div className="composer-attachment-chip" key={f.name}>
              <button
                type="button"
                title={f.name}
                aria-label={f.name}
                onClick={() => select(f)}
              >
                {/\.(xlsx?|xlsb|xlsm|csv|tsv|ods)$/i.test(f.name) ? (
                  <FileSpreadsheet size={15} />
                ) : (
                  <FileText size={15} />
                )}
                <span>{f.name.length > 22 ? f.name.slice(0, -9) : f.name}</span>
                {f.name.length > 22 && (
                  <b className="file-tail">{f.name.slice(-9)}</b>
                )}
              </button>
              <button
                type="button"
                disabled={busy}
                aria-label={zh ? "移除附件" : "Remove attachment"}
                onClick={() => remove(f)}
              >
                <X size={13} />
              </button>
            </div>
          ))}
        </div>
        {files.length > 1 && (
          <div className="report-tools">
            {files.length > 2 && (
              <button
                type="button"
                className="report-all"
                aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}
              >
                {expanded
                  ? zh
                    ? "收起"
                    : "Show less"
                  : "+" + (files.length - 2) + (zh ? " 个文件" : " more")}
              </button>
            )}

            <button
              type="button"
              className="report-all"
              onClick={() => select("all")}
            >
              {zh ? "一起处理" : "Work with files"} ({files.length})
            </button>
          </div>
        )}
        {open === "all" &&
          createPortal(
            <Combined
              useCopies={useCopies}
              runInApp={runInApp}
              files={files}
              zh={zh}
              initial={prompt}
              save={save}
              close={() => select()}
            />,
            document.body,
          )}
        {open &&
          open !== "all" &&
          files.includes(open) &&
          createPortal(
            <Preview
              key={open.name}
              file={open}
              zh={zh}
              initial={prompt}
              save={save}
              close={() => select()}
            />,
            document.body,
          )}
      </div>
    </>
  );
}
function Preview({
  file,
  initial,
  zh,
  close,
  save,
}: {
  save: Answered;
  file: File;
  initial: string;
  zh: boolean;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<AbortController>();
  const [sheets, setSheets] = useState<Sheet[]>();
  const [index, setIndex] = useState(0);
  const [filter, setFilter] = useState("");
  const [question, setQuestion] = useState(initial);
  const [answer, setAnswer] = useState("");
  const [waiting, setWaiting] = useState(false);
  const [page, setPage] = useState(0);
  useEffect(() => {
    dialog.current?.showModal();
    const stop = readFile(file, setSheets);
    return () => {
      stop();
      request.current?.abort();
    };
  }, [file]);
  const sheet = sheets?.[index];
  const needle = filter.trim().toLowerCase();
  const rows = sheet?.rows || [];
  const matches = needle
    ? rows.filter((row) =>
        row.some((cell) => cell.toLowerCase().includes(needle)),
      )
    : rows;
  async function ask() {
    const context = JSON.stringify({ sheet: sheet?.name, rows: matches });
    if (new Blob([context]).size > 262144)
      return setAnswer(
        zh
          ? "请先筛选行，内容超过 256 KiB"
          : "Filter rows first. Content exceeds 256 KiB.",
      );
    const controller = (request.current = new AbortController());
    setWaiting(true);
    setAnswer("");
    try {
      const result = await api.askReport(question, context, controller.signal);
      if (!controller.signal.aborted) {
        setAnswer(result.answer);
        save(question, result.answer);
      }
    } catch (e) {
      setAnswer(String(e));
    } finally {
      setWaiting(false);
    }
  }
  return (
    <dialog ref={dialog} className="report-preview" onCancel={close}>
      <header>
        <strong>{file.name}</strong>
        <button onClick={close}>{zh ? "关闭" : "Close"}</button>
      </header>
      {!sheets ? (
        zh ? (
          "读取中…"
        ) : (
          "Reading…"
        )
      ) : !sheet ? (
        zh ? (
          "已附加原文件。无法预览此格式或文件过大。"
        ) : (
          "Original attached. Unsupported format or too large to preview."
        )
      ) : (
        <>
          <header>
            <select
              disabled={waiting}
              value={index}
              onChange={(e) => {
                setIndex(+e.target.value);
                setPage(0);
                setFilter("");
                setAnswer("");
              }}
            >
              {sheets.map((s, i) => (
                <option key={i} value={i}>
                  {s.name}
                </option>
              ))}
            </select>
            <input
              disabled={waiting}
              placeholder={zh ? "筛选行" : "Filter rows"}
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
                setPage(0);
                setAnswer("");
              }}
            />
            <span>
              {matches.length} / {rows.length} {zh ? "行" : "rows"}
            </span>
            <button disabled={!page} onClick={() => setPage(page - 1)}>
              ‹
            </button>
            <button
              disabled={(page + 1) * 50 >= matches.length}
              onClick={() => setPage(page + 1)}
            >
              ›
            </button>
          </header>
          <div className="report-data">
            <table>
              <tbody>
                {matches.slice(page * 50, page * 50 + 50).map((row, i) => (
                  <tr key={i}>
                    {row.map((cell, j) => (
                      <td key={j}>{cell}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <small>
            {zh
              ? "仅点击提问时，会将问题和当前工作表全部筛选结果发送到已配置的 AI 服务。"
              : "Asking sends your question and all matching rows from this sheet to your configured AI provider."}
          </small>
          <header>
            <input
              disabled={waiting}
              value={question}
              placeholder={zh ? "询问报表" : "Ask about this report"}
              onChange={(e) => setQuestion(e.target.value)}
            />
            <button
              disabled={!matches.length || waiting || !question.trim()}
              onClick={ask}
            >
              {waiting ? "…" : zh ? "发送给 AI" : "Ask AI"}
            </button>
          </header>
          {answer && <pre role="status">{answer}</pre>}
        </>
      )}
    </dialog>
  );
}

function readFile(file: File, done: (tables: Sheet[]) => void) {
  const worker = new Worker(new URL("./report.worker.ts", import.meta.url), {
    type: "module",
  });
  let stopped = false;
  let cancel = () => {};
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timeout);
    worker.terminate();
    cancel();
  }
  const timeout = setTimeout(() => finish([]), 20000);
  function finish(tables: Sheet[]) {
    if (!stopped) {
      stop();
      done(tables);
    }
  }
  worker.onmessage = (e) => {
    if (Array.isArray(e.data)) return finish(e.data);
    const doc = new DOMParser().parseFromString(e.data.xml, "application/xml");
    const rows = Array.from(doc.getElementsByTagNameNS("*", "p"), (p) => [
      p.textContent || "",
    ]).filter((r) => r[0]);
    finish(rows.length ? [{ name: file.name, rows }] : []);
  };
  worker.onerror = () => finish([]);
  if (/\.pdf$/i.test(file.name)) {
    void (async () => {
      const [pdf, src] = await Promise.all([
        import("pdfjs-dist"),
        import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
      ]);
      pdf.GlobalWorkerOptions.workerSrc = src.default;
      const data = await file.arrayBuffer();
      if (stopped) return;
      const job = pdf.getDocument({
        data,
        isEvalSupported: false,
        useWorkerFetch: false,
      });
      cancel = () => void job.destroy();
      const doc = await job.promise;
      const pages: Sheet[] = [];
      if (doc.numPages > 500) throw Error();
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);
        const content = await page.getTextContent();
        pages.push({
          name: String(i),
          rows: content.items.flatMap((item) =>
            "str" in item && item.str ? [[item.str]] : [],
          ),
        });
      }
      if (!stopped) finish(pages);
    })().catch(() => {
      if (!stopped) finish([]);
    });
    return stop;
  }
  worker.postMessage(file);
  return stop;
}

function Combined({
  files,
  zh,
  initial,
  close,
  save,
  useCopies,
  runInApp,
}: {
  useCopies: Props["useCopies"];
  runInApp?: Props["runInApp"];
  save: Answered;
  files: File[];
  zh: boolean;
  initial: string;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<AbortController>();
  const [parts, setParts] = useState<
    { file: string; body?: string; error?: string }[]
  >([]);
  const [question, setQuestion] = useState(initial);
  const [waiting, setWaiting] = useState(false);
  const [answer, setAnswer] = useState("");
  const [edits, setEdits] = useState<ReportEdit[]>([]);
  const [copies, setCopies] = useState<File[]>([]);
  function reset() {
    setAnswer("");
    setEdits([]);
    setCopies([]);
  }
  const [excluded, setExcluded] = useState<string[]>([]);
  useEffect(() => {
    dialog.current?.showModal();
    let stop: () => void = () => {};
    setParts([]);
    function next(i: number) {
      if (i === files.length) return;
      const file = files[i];
      stop = readFile(file, (tables) => {
        const body = JSON.stringify({ file: file.name, tables });
        const error = !tables.some((t) => t.rows.length)
          ? zh
            ? "无法提取文本"
            : "No readable text"
          : new Blob([body]).size > 262144
            ? zh
              ? "请单独筛选"
              : "Filter separately"
            : "";
        setParts((p) => [
          ...p,
          { file: file.name, body: error ? undefined : body, error },
        ]);
        next(i + 1);
      });
    }
    next(0);
    return () => {
      stop();
      request.current?.abort();
    };
  }, [files, zh]);
  const selected = parts.filter((p) => !excluded.includes(p.file));
  const context = "[" + selected.map((p) => p.body).join(",") + "]";
  const large = new Blob([context]).size > 262144;
  const ready =
    parts.length === files.length &&
    selected.length > 0 &&
    selected.every((p) => p.body) &&
    !large &&
    !!question.trim();
  async function ask(edit = false) {
    if (!ready || waiting) return;
    const controller = (request.current = new AbortController());
    setWaiting(true);
    reset();
    try {
      if (edit) {
        const plan = await api.planReportEdits(
          question,
          context,
          controller.signal,
        );
        if (!plan.edits.length)
          throw Error(zh ? "没有可应用的修改" : "No changes proposed");
        if (!controller.signal.aborted) setEdits(plan.edits);
        return;
      }
      const result = await api.askReport(question, context, controller.signal);
      if (!controller.signal.aborted) {
        setAnswer(result.answer);
        save(question, result.answer);
      }
    } catch (e) {
      setAnswer(String(e));
    } finally {
      setWaiting(false);
    }
  }
  const sources = files.filter((f) => !excluded.includes(f.name));
  const editable = sources.every((f) => /\.(xlsx|csv|tsv)$/i.test(f.name));
  async function create() {
    setWaiting(true);
    setAnswer("");
    try {
      const { applyReportEdits } = await import("./reportEdits");
      const result = await applyReportEdits(sources, edits);
      if (!result.length)
        throw Error(zh ? "没有生成文件" : "No copies created");
      setCopies(result);
    } catch (e) {
      setAnswer(String(e));
    } finally {
      setWaiting(false);
    }
  }
  async function download() {
    try {
      const { default: JSZip } = await import("jszip");
      const archive = new JSZip();
      for (const file of copies) archive.file(file.name, file);
      const link = document.createElement("a");
      link.href = URL.createObjectURL(
        await archive.generateAsync({ type: "blob" }),
      );
      link.download = "edited-reports.zip";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    } catch (e) {
      setAnswer(String(e));
    }
  }
  const issue = selectionError(copies, zh);
  return (
    <dialog ref={dialog} className="report-preview combined" onCancel={close}>
      <header>
        <strong>
          {zh ? "处理文件" : "Work with files"} · {selected.length}/
          {files.length}
        </strong>
        <button onClick={close}>{zh ? "关闭" : "Close"}</button>
      </header>
      <div className="report-selection">
        {files.map((file, i) => (
          <label
            key={file.name}
            style={{
              display: "block",
              marginBlock: 8,
              overflowWrap: "anywhere",
            }}
          >
            <input
              type="checkbox"
              checked={!excluded.includes(file.name)}
              disabled={waiting}
              onChange={(e) => {
                setExcluded(
                  e.target.checked
                    ? excluded.filter((f) => f !== file.name)
                    : [...excluded, file.name],
                );
                reset();
              }}
            />{" "}
            {file.name} ·{" "}
            {parts[i] ? parts[i].error || (zh ? "已读取" : "Ready") : "…"}
          </label>
        ))}
      </div>
      <small>
        {zh
          ? "发送时，所选文件的文件名、所有工作表（包括隐藏表）和可读取的文本将交给已配置的 AI 服务。取消勾选无关或无法读取的文件。"
          : "Asking sends the selected filenames, all sheets (including hidden sheets) and extracted text to your configured AI provider. Uncheck unrelated or unreadable files."}
      </small>
      {runInApp && new Blob([context]).size > 16384 && (
        <p role="status">
          {zh
            ? "酒铺联动限 16 KiB 文本。请减少勾选，或在应用中核对导入。"
            : "Run in Cellar accepts 16 KiB of text. Select fewer files or use Review import in app."}
        </p>
      )}
      {large && (
        <p role="alert">
          {zh
            ? "超过 256 KiB，请减少勾选或单独筛选。"
            : "Over 256 KiB. Select fewer files or filter individually."}
        </p>
      )}
      <header>
        <input
          value={question}
          disabled={waiting}
          placeholder={zh ? "输入问题" : "Ask about these files"}
          onChange={(e) => {
            setQuestion(e.target.value);
            reset();
          }}
        />
        <button
          className="plan-edit"
          disabled={waiting || !ready || !editable}
          onClick={() => ask(true)}
        >
          {zh ? "预览修改" : "Preview edits"}
        </button>
        {runInApp && (
          <button
            disabled={waiting || !ready || new Blob([context]).size > 16384}
            onClick={() => {
              close();
              runInApp(question, context);
            }}
          >
            {zh ? "在酒铺中执行" : "Run in Cellar"}
          </button>
        )}
        <button disabled={waiting || !ready} onClick={() => ask()}>
          {waiting ? "…" : zh ? "发送给 AI" : "Ask AI"}
        </button>
      </header>
      <small>
        {zh
          ? "预览修改会向 AI 发送勾选内容，支持 CSV、TSV 和 XLSX。原文件保持不变。"
          : "Preview edits sends the selected data to AI. CSV, TSV and XLSX only. Originals stay unchanged."}
      </small>
      {!!edits.length && (
        <>
          <div className="report-data">
            <table>
              <thead>
                <tr>
                  {(zh
                    ? ["文件", "工作表", "行", "列", "原值", "新值"]
                    : ["File", "Sheet", "Row", "Column", "Before", "After"]
                  ).map((t) => (
                    <th key={t}>{t}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {edits.map((edit, i) => (
                  <tr key={i}>
                    <td>{edit.file}</td>
                    <td>{edit.sheet}</td>
                    <td>{edit.row}</td>
                    <td>{edit.column}</td>
                    <td>{edit.before}</td>
                    <td>{edit.after}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p>
            {zh ? "将修改的文件" : "Files to change"} ·{" "}
            {new Set(edits.map((e) => e.file)).size} / {sources.length}
          </p>
          {!copies.length ? (
            <button disabled={waiting} onClick={create}>
              {zh ? "生成副本" : "Create copies"}
            </button>
          ) : (
            <>
              <p>{copies.map((f) => f.name).join(" · ")}</p>
              <button onClick={download}>
                {zh ? "下载 ZIP" : "Download ZIP"}
              </button>
              <button disabled={!!issue} onClick={() => useCopies(copies)}>
                {zh ? "在对话框中使用副本" : "Use copies in Composer"}
              </button>
              <small>
                {issue ||
                  (zh
                    ? "仅保留修改后的副本作为附件。"
                    : "Replaces the attachment list with changed copies only.")}
              </small>
            </>
          )}
        </>
      )}
      {answer && <pre role="status">{answer}</pre>}
    </dialog>
  );
}
