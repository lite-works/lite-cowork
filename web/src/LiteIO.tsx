import { useEffect, useState } from "react";
import { Globe, Monitor, ShieldCheck, RefreshCw } from "lucide-react";
import { request } from "./api";
import "./liteIO.css";

type Surface = "desktop" | "browser";
export type Selection = Partial<Record<Surface, string>>;
type Approval = {
  id: string; task: string; surface: Surface; context: string;
  target: string; action: string; value?: string;
};
type Status = {
  installed: boolean; version: string; computer: boolean; browser: boolean;
  computerIssue?: string; browserIssue?: string; issue?: string;
  canRollback?: boolean; pending?: Approval[];
};
type Target = { id: string; label: string };
const endpoint = "/api/lite-io";
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const send = (action: string, args: object = {}) =>
  request<Status>(endpoint, { method: "POST", body: JSON.stringify({ action, ...args }) });

export function useLiteIO(active: boolean, running: boolean) {
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState("");
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const [selection, select] = useState<Selection>({});
  useEffect(() => {
    if (!active && !running) return;
    let stopped = false;
    let timer: number | undefined;
    const refresh = async () => {
      try {
        const data = await request<Status>(endpoint);
        if (!stopped) { setStatus(data); setError(""); }
      } catch (e) {
        if (!stopped) setError(message(e));
      } finally {
        if (!stopped && running) timer = window.setTimeout(refresh, 2000);
      }
    };
    if (!busy) void refresh();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [active, running, busy]);
  const update = async (action: string, args?: object) => {
    setBusy(true);
    setFailure("");
    setError("");
    try {
      setStatus(await send(action, args));
      if (!["approve", "deny", "check"].includes(action)) select({});
      return true;
    } catch (e) {
      setFailure(message(e));
      return false;
    } finally { setBusy(false); }
  };
  return { status, error: failure || error, busy, selection, select, update };
}
type Props = { io: ReturnType<typeof useLiteIO>; zh: boolean };

export function Capabilities({ io, zh }: Props) {
  const { status: s, busy, update, error } = io;
  const [path, setPath] = useState("");
  const [digest, setDigest] = useState("");
  const [upgrade, setUpgrade] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [notice, setNotice] = useState("");
  const perform = async (action: string, args?: object) => {
    setNotice("");
    if (await update(action, args)) {
      setConfirm(false);
      setUpgrade(false);
      setPath("");
      setDigest("");
      setNotice(action === "check" ? (zh ? "检查完成，请查看下方状态。" : "Check complete. See status below.") : (zh ? "已更新" : "Updated"));
    }
  };
  const installed = s?.installed;
  return <section className="settings-group lio">
    <h3>{zh ? "可选功能" : "Capabilities"}</h3>
    <div className="lio-card">
      <div className="lio-row"><strong>Lite IO</strong>
        <span>{installed ? s.version : s ? (zh ? "未安装" : "Not installed") : "…"}</span>
      </div>
      <p>{zh ? "允许 AI 任务操作指定的窗口或 Chrome 标签页。每次更改都需确认。" : "Let AI tasks use a selected window or Chrome tab. You approve each change."}</p>
      {error && <p role="alert">{error}</p>}
      <span role="status">{busy ? (zh ? "正在处理…" : "Working…") : notice}</span>
      {s?.issue && <p role="alert">{s.issue}</p>}
      {installed && (["computer", "browser"] as const).map(key => {
        const desktop = key === "computer";
        const issue = desktop ? s.computerIssue : s.browserIssue;
        return <div key={key} className="lio-line">
          <label className="lio-row">
            {desktop ? <Monitor size={16}/> : <Globe size={16}/>}
            {desktop ? (zh ? "电脑操作" : "Computer Use") : (zh ? "浏览器操作" : "Browser Use")}
            <input type="checkbox" role="switch" disabled={busy || (!!issue && !s[key])} checked={!!s[key]}
              onChange={() => void perform("configure", { computer: s.computer, browser: s.browser, [key]: !s[key] })}/>
          </label>
          {issue && <p role="alert">{issue}</p>}
          {issue && <p>{desktop
            ? (zh ? "将 Cua Driver 添加到 PATH 后重启 Lite Cowork，再检查连接。" : "Add Cua Driver to PATH, restart Lite Cowork and check again.")
            : (zh ? "安装 Chrome 和 Node.js 22.12 或更高版本。在 Chrome 中允许连接后重试。" : "Install Chrome and Node.js 22.12 or newer. Allow the Chrome connection and retry.")}</p>}
          <small>{desktop ? (zh ? "需要 Cua Driver" : "Requires Cua Driver") : (zh ? "需要 Node.js 和已获授权的 Chrome 会话" : "Requires Node.js and a connected Chrome session")}</small>
        </div>;
      })}
      <fieldset disabled={busy}>
        {(!installed || upgrade) && <>
          <label>{zh ? "本地预览包路径 (.zip)" : "Local preview archive (.zip)"}
            <input value={path} placeholder="C:\Downloads\lite-io-preview.zip" onChange={e => setPath(e.target.value)}/>
          </label>
          <label>{zh ? "来自可信来源的 SHA-256" : "SHA-256 from a trusted source"}
            <input value={digest} spellCheck={false} onChange={e => setDigest(e.target.value)}/>
          </label>
        </>}
        <div className="lio-row">
          {(!installed || upgrade) && <button className="lio-primary" disabled={!path.trim() || !/^[a-f0-9]{64}$/i.test(digest.trim())}
            onClick={() => void perform("install", { path: path.trim(), sha256: digest.trim() })}>{zh ? "安装" : "Install"}</button>}
          <button onClick={() => void perform("check")}>{zh ? "检查连接" : "Check connection"}</button>
          {installed && <>
            <button onClick={() => setUpgrade(!upgrade)}>{upgrade ? (zh ? "取消更新" : "Cancel update") : (zh ? "更新" : "Update")}</button>
            <button onClick={() => void perform("repair")}>{zh ? "修复" : "Repair"}</button>
            {s.canRollback && <button onClick={() => void perform("rollback")}>{zh ? "恢复上一版本" : "Roll back"}</button>}
            <button onClick={() => setConfirm(true)}>{zh ? "卸载" : "Uninstall"}</button>
          </>}
        </div>
        {installed && confirm && <div className="lio-row">
          {zh ? "移除 Lite IO 并停止自动化？" : "Remove Lite IO and stop automation?"}
          <button onClick={() => setConfirm(false)}>{zh ? "取消" : "Cancel"}</button>
          <button onClick={() => void perform("uninstall")}>{zh ? "确认移除" : "Confirm removal"}</button>
        </div>}
      </fieldset>
    </div>
  </section>;
}

function TargetPicker({ io, zh, surface, disabled }: Props & {surface: Surface; disabled: boolean}) {
  const [items, setItems] = useState<Target[]>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const desktop = surface === "desktop";
  const label = desktop ? (zh ? "选择窗口" : "Choose window") : (zh ? "选择 Chrome 标签页" : "Choose Chrome tab");
  const load = async () => {
    setLoading(true);
    setError("");
    io.select(prev => ({ ...prev, [surface]: undefined }));
    try {
      const data = await request<{targets: Target[]}>(endpoint + "/targets?surface=" + surface);
      setItems(data.targets ?? []);
      if (!data.targets?.length) setError(zh ? "未找到可用目标，请检查连接。" : "No targets available. Check the connection.");
    } catch (e) { setError(message(e)); }
    finally { setLoading(false); }
  };
  return <div className="lio-target">
    <div className="lio-row">
      {desktop ? <Monitor size={15}/> : <Globe size={15}/>}
      {items?.length ? <select disabled={disabled || loading} aria-label={label} value={io.selection[surface] || ""}
        onChange={e => io.select(prev => ({ ...prev, [surface]: e.target.value || undefined }))}>
        <option value="">{desktop ? (zh ? "不使用电脑" : "Computer off") : (zh ? "不使用浏览器" : "Browser off")}</option>
        {items.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select> : null}
      <button disabled={disabled || loading} onClick={() => void load()} aria-label={label}>
        {loading ? "…" : items?.length ? <RefreshCw size={14}/> : label}
      </button>
    </div>
    {error && <p role="alert">{error}</p>}
  </div>;
}

export function Targets({ io, zh, disabled }: Props & {disabled: boolean}) {
  const s = io.status;
  if (!s?.installed || (!s.computer && !s.browser)) return null;
  return <div className="lio lio-targets">
    <div className="lio-row">
      <strong>Lite IO</strong>
      {s.computer && <TargetPicker io={io} zh={zh} surface="desktop" disabled={disabled}/>}
      {s.browser && <TargetPicker io={io} zh={zh} surface="browser" disabled={disabled}/>}
    </div>
    {(io.selection.desktop || io.selection.browser) && <p>{zh ? "开始即允许模型读取所选目标。确认的操作会立即生效，丢弃文件更改无法撤销。" : "Starting lets the model read selected targets. Approved actions happen immediately and cannot be undone by discarding file changes."}</p>}
  </div>;
}

export function ApprovalPrompt({ io, zh, task }: Props & { task: string }) {
  const item = io.status?.pending?.find(p => p.task === task);
  if (!item) return null;
  return <section className="lio lio-card lio-approval" aria-live="polite" key={item.id}>
    <div className="lio-row"><ShieldCheck size={17}/><strong>{zh ? "确认本次操作" : "Review this action"}</strong></div>
    <p>{item.surface === "browser" ? "Chrome" : "Windows"} · <bdi>{item.context}</bdi></p>
    <dl>
      <dt>{zh ? "操作" : "Action"}</dt><dd>{item.action}</dd>
      <dt>{zh ? "控件" : "Control"}</dt><dd><bdi>{item.target}</bdi></dd>
      {item.value !== undefined && <><dt>{zh ? "内容" : "Value"}</dt><dd><bdi>{JSON.stringify(item.value)}</bdi></dd></>}
    </dl>
    <p>{zh ? "操作会立即生效，无法通过丢弃文件更改来撤销。" : "This acts immediately. Discarding file changes will not undo it."}</p>
    {io.error && <p role="alert">{io.error}</p>}
    <div className="lio-row">
      <button disabled={io.busy} onClick={() => void io.update("deny", {id:item.id})}>{zh ? "拒绝" : "Deny"}</button>
      <button disabled={io.busy} className="lio-primary" onClick={() => void io.update("approve", {id:item.id})}>{zh ? "仅允许一次" : "Allow once"}</button>
    </div>
  </section>;
}
