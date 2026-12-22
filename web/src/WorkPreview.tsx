import { useState } from "react";
import { ClipboardList, ReceiptText, BarChart3 } from "lucide-react";
import { jobs, inspect } from "./workSamples";
import "./workSamples.css";
export function WorkSamples() {
  const [active, open] = useState<number>();
  return (
    <section className="work-samples">
      <header>
        试一份工作 <small>本机处理 · 无需 API Key</small>
      </header>
      <div className="work-choices">
        {jobs.map(({ role, action }, i) => {
          const Icon = [BarChart3, ClipboardList, ReceiptText][i];
          return (
            <button
              key={role}
              aria-pressed={active === i}
              onClick={() => open(active === i ? undefined : i)}
            >
              <Icon size={19} />
              <strong>{role}</strong>
              <small>{action}</small>
            </button>
          );
        })}
      </div>
      {active !== undefined && <Preview key={active} job={active} />}
    </section>
  );
}
function Preview({ job }: { job: number }) {
  const { fields, rows: sample, action } = jobs[job];
  const [rows, setRows] = useState(sample),
    [source, setSource] = useState("示例数据");
  const [result, show] = useState<ReturnType<typeof inspect>>(),
    [error, warn] = useState(""),
    [busy, setBusy] = useState(false);
  async function read(file: File) {
    setBusy(true);
    warn("");
    show(undefined);
    try {
      if (file.size > 5 * 1024 * 1024) throw Error("请选择 5 MB 以内的表格");
      const x = await import("xlsx");
      const book = x.read(await file.arrayBuffer(), {
        type: "array",
        raw: true,
        codepage: 65001,
        sheetRows: 5002,
      });
      const [head, ...data] = x.utils.sheet_to_json<string[]>(
        book.Sheets[book.SheetNames[0]],
        { header: 1, raw: false, defval: "", blankrows: true },
      );
      if (!head || !data.length || data.length > 5000)
        throw Error("首张工作表需包含表头及 1 到 5000 行记录");
      const names = head.map((v) => String(v).trim());
      const cols = fields.map((k) => names.indexOf(k));
      if (cols.some((i) => i < 0 || names.lastIndexOf(names[i]) !== i))
        throw Error("请检查首行列名，每项只保留一列：" + fields.join("、"));
      setRows(data.map((row) => cols.map((i) => String(row[i] ?? ""))));
      setSource(file.name);
    } catch (e) {
      warn(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function save() {
    if (!result) return;
    setBusy(true);
    try {
      const x = await import("xlsx"),
        book = x.utils.book_new();
      const out = [
        ["原表行", ...fields, "核对结果"],
        ...rows.map((r, i) => [i + 2, ...r, result.labels[i]]),
      ];
      x.utils.book_append_sheet(book, x.utils.aoa_to_sheet(out), "明细");
      x.utils.book_append_sheet(
        book,
        x.utils.aoa_to_sheet([
          ["来源", source],
          ["汇总", result.summary],
        ]),
        "汇总",
      );
      x.writeFile(book, action + "-" + Date.now() + ".xlsx");
    } catch (e) {
      warn(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="work-preview">
      <b>{source}</b>
      <p>
        可直接修改表格，或选择自己的
        XLSX、CSV。仅处理首张工作表，金额按人民币计算。
      </p>
      <input
        type="file"
        accept=".xlsx,.csv"
        disabled={busy}
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void read(f);
        }}
      />
      <div className="work-grid">
        <table>
          <thead>
            <tr>
              {fields.map((f) => (
                <th key={f}>{f}</th>
              ))}
              {result && <th>核对结果</th>}
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, 50).map((r, i) => (
              <tr key={i}>
                {r.map((v, j) => (
                  <td key={j}>
                    <input
                      aria-label={fields[j] + " 第" + (i + 2) + "行"}
                      value={v}
                      disabled={busy}
                      onChange={(e) => {
                        const next = rows.slice();
                        next[i] = r.slice();
                        next[i][j] = e.target.value;
                        setRows(next);
                        show(undefined);
                        warn("");
                      }}
                    />
                  </td>
                ))}
                {result && <td>{result.labels[i]}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > 50 && <p>预览前 50 行，导出全部 {rows.length} 行。</p>}
      {error && <p role="alert">{error}</p>}
      <footer>
        {result ? (
          <>
            <strong role="status">{result.summary}</strong>
            <button disabled={busy} onClick={save}>
              导出 Excel 副本
            </button>
          </>
        ) : (
          <button
            disabled={busy || !!error}
            onClick={() => {
              try {
                show(inspect(job, rows));
              } catch (e) {
                warn(String(e));
              }
            }}
          >
            核对 {rows.length} 行
          </button>
        )}
      </footer>
    </div>
  );
}
