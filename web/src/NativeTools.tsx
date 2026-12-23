import { useEffect, useState } from "react";
import { Globe, Monitor, ShieldCheck, RefreshCw } from "lucide-react";
import { request } from "./api";
import "./nativeTools.css";

type Surface = "desktop" | "browser";
export type Selection = Partial<Record<Surface, string>>;
type Approval = {
  id: string;
  task: string;
  surface: Surface;
  context: string;
  target: string;
  action: string;
  value?: string;
};
type Status = {
  components?: {id:string;name:string;status:string;version?:string;required?:boolean;reason?:string}[];
  windowsDiscovered?: boolean;
  chromeDiscovered?: boolean;
  computer: boolean;
  browser: boolean;
  computerIssue?: string;
  browserIssue?: string;
  issue?: string;
  pending?: Approval[];
};
type Target = { id: string; label: string };
const endpoint = "/api/native-tools";
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const send = (action: string, args: object = {}) =>
  request<Status>(endpoint, {
    method: "POST",
    body: JSON.stringify({ action, ...args }),
  });

export function useNativeTools(active: boolean, running: boolean) {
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
        if (!stopped) {
          setStatus(data);
          setError("");
        }
      } catch (e) {
        if (!stopped) setError(message(e));
      } finally {
        if (!stopped && running) timer = window.setTimeout(refresh, 2000);
      }
    };
    if (!busy) void refresh();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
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
    } finally {
      setBusy(false);
    }
  };
  return { status, error: failure || error, busy, selection, select, update };
}
type Props = { io: ReturnType<typeof useNativeTools>; zh: boolean };

function ChromeGuide({io,zh,expanded}:Props & {expanded?:boolean}) {
  const url="chrome://inspect/#remote-debugging";
  const [copied,feedback]=useState("");
  const t=(cn:string,en:string)=>zh?cn:en;
  return <details className="chrome-guide" open={expanded || undefined}>
    <summary>{t("连接自己的 Chrome","Connect your Chrome")}</summary>
    <ol>
      <li>{t("在 Chrome 144 或更新版本的地址栏打开下面的地址，开启远程调试。","Open this address in Chrome 144 or later and enable remote debugging.")}
        <div className="native-tools-row"><code>{url}</code>
          <button type="button" onClick={async()=>{
            try{await navigator.clipboard.writeText(url);feedback(t("已复制","Copied"))}
            catch{feedback(t("请手动复制地址","Select and copy the address"))}
          }}>{t("复制地址","Copy address")}</button><small role="status">{copied}</small>
        </div>
      </li>
      <li>{t("在同一个 Chrome 里打开要用的网站，登录你希望小一使用的账号。请在网站上完成验证，不要把密码、验证码或 Cookie 发给小一。","Open the sites you want to use in that Chrome profile. Sign in and complete verification there. Keep passwords, codes and cookies out of chat.")}</li>
      <li>{t("回到小一检查连接。Chrome 询问时核对请求并允许连接，然后选择要处理的标签页。","Check the connection here. Review Chrome’s permission prompt, allow the connection and select the tab for this task.")}</li>
    </ol>
    <p>{t("调试连接可能访问浏览器中的其他页面。建议使用专用工作资料，完成后可在同一地址关闭调试。","Debugging can expose other tabs. Consider a dedicated work profile and turn debugging off when finished.")}</p>
    <button type="button" className="native-tools-primary" disabled={io.busy} onClick={()=>void io.update("check")}>{t("检查连接","Check connection")}</button>
    {io.error && <p role="alert">{io.error}</p>}
    {io.status?.browserIssue && <p>{io.status.browserIssue}</p>}
  </details>
}

function InstallChecklist({rows,zh}:{rows:Status['components'];zh:boolean}) {
 const t=(cn:string,en:string)=>zh?cn:en;
 const sources:Record<string,[string,string?]>={
 chrome:['Google Chrome','https://www.google.com/chrome/'],
 node:['Node.js LTS','https://nodejs.org/en/download/'],
 'chrome-mcp':['Chrome DevTools MCP','https://www.npmjs.com/package/chrome-devtools-mcp'],
 'windows-mcp':['Windows MCP','https://pypi.org/project/windows-mcp/'],
 docker:['Docker Desktop','https://docs.docker.com/desktop/setup/install/windows-install/'],
 webview2:['WebView2 运行时','https://developer.microsoft.com/en-us/microsoft-edge/webview2/'],
 wsl2:['WSL 2','https://learn.microsoft.com/zh-cn/windows/wsl/install'],
 virtualization:['硬件虚拟化']};
 const n=rows?.filter(r=>r.status!=='ready').length;
 return <section className="native-tools-card" aria-label={t('机器自检','System check')}>
 <strong>{t('机器自检','System check')} · {n===undefined?t('等待读取','Waiting'):n?t(`${n} 项待处理`,`${n} to review`):t('已找到所需组件','Components found')}</strong>
 <p>{t('按需安装，小一不会自动下载。安装后点「检查连接」，Chrome 可能会请求授权。','Install only what you need. Nothing downloads automatically. Check connections after installing. Chrome may ask for access.')}</p>
 {rows?.map(r=>{
 if(!Object.prototype.hasOwnProperty.call(sources,r.id))return null;
 const [name,url]=sources[r.id];
 const ready=r.status==='ready';
 const label=ready?t('已安装','Installed'):r.status==='missing'?t('未找到','Missing'):r.status==='incompatible'?t('版本不兼容','Incompatible'):t('待核实','Check manually');
  if(r.id==='virtualization')return <div className="native-tools-line" key={r.id}><div className="native-tools-row"><strong>{name}</strong><span>{label} {r.version}</span></div><p>请在电脑的 UEFI 设置中检查虚拟化选项。</p></div>;
 return <div className="native-tools-line" key={r.id}>
 <div className="native-tools-row"><strong>{name}</strong><span>{label} {r.version}</span></div>
  {!ready && <><p>{r.required?t('必需','Required'):t('按需安装','Optional')} · {r.reason || t('请核对安装位置和版本。','Check the installation path and version.')}</p>{url && <><a href={url} target="_blank" rel="noopener noreferrer">{t('官方下载与安装','Official installation guide')} ↗</a><details><summary>{t('复制网址','Copy URL')}</summary><code style={{userSelect:'all',overflowWrap:'anywhere'}}>{url}</code></details></>}</>}
 </div>;
 })}
 </section>;
}

export function Capabilities({ io, zh }: Props) {
  const { status: s, busy, update, error } = io;
  return (
    <section className="native-tools native-tools-card" aria-busy={busy}>
      <div className="native-tools-row">
        <strong>{zh ? "桌面与浏览器" : "Desktop and browser"}</strong>
        <button disabled={busy} onClick={() => void update("check")}>
          <RefreshCw size={14} /> {zh ? "检查连接" : "Check connections"}
        </button>
      </div>
      {(["computer", "browser"] as const).map((key) => {
        const desktop = key === "computer";
        const discovered = desktop ? s?.windowsDiscovered : s?.chromeDiscovered;
        const issue = desktop ? s?.computerIssue : s?.browserIssue;
        return (
          <div className="native-tools-line" key={key}>
            <div className="native-tools-row">
              {desktop ? <Monitor size={16} /> : <Globe size={16} />}
              {desktop ? "Windows MCP" : "Chrome DevTools MCP"}
              <span role="status">
                {busy || (!s && !error)
                  ? zh
                    ? "检查中…"
                    : "Checking…"
                  : error
                    ? zh
                      ? "未知"
                      : "Unknown"
                    : s?.[key]
                      ? zh
                        ? "可用"
                        : "Ready"
                      : discovered
                        ? zh
                          ? "已发现工具，待验证操作"
                          : "Tools found, actions unverified"
                        : issue
                          ? zh
                            ? "未连接"
                            : "Unavailable"
                          : zh
                            ? "待检查"
                            : "Not checked"}
              </span>
            </div>
            {issue && <small>{issue}</small>}
          </div>
        );
      })}
      {(error || s?.issue) && <p role="alert">{error || s?.issue}</p>}
      <InstallChecklist rows={s?.components} zh={zh}/>
      <ChromeGuide io={io} zh={zh}/>
      <p>
        {zh
          ? "在任务中选择允许读取的窗口或标签页。写入前，小一会请你确认。"
          : "Choose a window or tab in your task. You'll be asked before changes are made."}
      </p>
    </section>
  );
}
function TargetPicker({
  io,
  zh,
  surface,
  disabled,
}: Props & { surface: Surface; disabled: boolean }) {
  const [items, setItems] = useState<Target[]>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const desktop = surface === "desktop";
  const label = desktop
    ? zh
      ? "选择窗口"
      : "Choose window"
    : zh
      ? "选择 Chrome 标签页"
      : "Choose Chrome tab";
  const load = async () => {
    setLoading(true);
    setError("");
    io.select((prev) => ({ ...prev, [surface]: undefined }));
    try {
      const data = await request<{ targets: Target[] }>(
        endpoint + "/targets?surface=" + surface,
      );
      setItems(data.targets ?? []);
      if (!data.targets?.length)
        setError(
          zh
            ? "未找到可用目标，请检查连接。"
            : "No targets available. Check the connection.",
        );
    } catch (e) {
      setError(message(e));
    } finally {
      setLoading(false);
    }
  };
  return (
    <div className="native-tools-target">
      <div className="native-tools-row">
        {desktop ? <Monitor size={15} /> : <Globe size={15} />}
        {items?.length ? (
          <select
            disabled={disabled || loading}
            aria-label={label}
            value={io.selection[surface] || ""}
            onChange={(e) =>
              io.select((prev) => ({
                ...prev,
                [surface]: e.target.value || undefined,
              }))
            }
          >
            <option value="">
              {desktop
                ? zh
                  ? "不使用电脑"
                  : "Computer off"
                : zh
                  ? "不使用浏览器"
                  : "Browser off"}
            </option>
            {items.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        ) : null}
        <button
          disabled={disabled || loading}
          onClick={() => void load()}
          aria-label={label}
        >
          {loading ? "…" : items?.length ? <RefreshCw size={14} /> : label}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

export function Targets({ io, zh, disabled, expanded }: Props & { disabled: boolean; expanded?:boolean }) {
  const s = io.status;
  if (!s && !io.error && !expanded)return null;
  return (
    <div className="native-tools native-tools-targets">
      <div className="native-tools-row">
        {(s?.computer || s?.browser) && <strong>{zh ? "操作范围" : "Access"}</strong>}
        {s?.computer && (
          <TargetPicker io={io} zh={zh} surface="desktop" disabled={disabled} />
        )}
        {s?.browser && (
          <TargetPicker io={io} zh={zh} surface="browser" disabled={disabled} />
        )}
      </div>
      {!io.selection.browser && <ChromeGuide key={String(expanded)} expanded={expanded} io={io} zh={zh}/>}
      {(io.selection.desktop || io.selection.browser) && (
        <p>
          {zh
            ? "开始即允许模型读取所选目标。确认的操作会立即生效，丢弃文件更改无法撤销。"
            : "Starting lets the model read selected targets. Approved actions happen immediately and cannot be undone by discarding file changes."}
        </p>
      )}
    </div>
  );
}

export function ApprovalPrompt({ io, zh, task }: Props & { task: string }) {
  const item = io.status?.pending?.find((p) => p.task === task);
  if (!item) return null;
  if(item.surface==="browser" && item.action==="login") return <section className="native-tools native-tools-card native-tools-approval" role="status" key={item.id}>
    <strong>{zh?"任务已暂停，请在 Chrome 登录":"Task paused. Sign in using Chrome"}</strong>
    <bdi>{item.context}</bdi>
    <p>{zh?"请在原标签页完成登录和验证，再返回这里。不要把密码或验证码发给小一。继续时会先重新检查页面。":"Complete sign-in and verification in the original tab. Keep passwords and codes out of chat. The page will be checked again before work resumes."}</p>
    {io.error && <p role="alert">{io.error}</p>}
    <div className="native-tools-row">
      <button disabled={io.busy} onClick={()=>void io.update("deny",{id:item.id})}>{zh?"取消":"Cancel"}</button>
      <button className="native-tools-primary" disabled={io.busy} onClick={()=>void io.update("approve",{id:item.id})}>{zh?"已登录，重新检查":"Signed in, check again"}</button>
    </div>
  </section>;
  return (
    <section
      className="native-tools native-tools-card native-tools-approval"
      aria-live="polite"
      key={item.id}
    >
      <div className="native-tools-row">
        <ShieldCheck size={17} />
        <strong>{zh ? "确认本次操作" : "Review this action"}</strong>
      </div>
      <p>
        {item.surface === "browser" ? "Chrome" : "Windows"} ·{" "}
        <bdi>{item.context}</bdi>
      </p>
      <dl>
        <dt>{zh ? "操作" : "Action"}</dt>
        <dd>{item.action}</dd>
        <dt>{zh ? "控件" : "Control"}</dt>
        <dd>
          <bdi>{item.target}</bdi>
        </dd>
        {item.value !== undefined && (
          <>
            <dt>{zh ? "内容" : "Value"}</dt>
            <dd>
              <bdi>{JSON.stringify(item.value)}</bdi>
            </dd>
          </>
        )}
      </dl>
      <p>
        {zh
          ? "操作会立即生效，无法通过丢弃文件更改来撤销。"
          : "This acts immediately. Discarding file changes will not undo it."}
      </p>
      {io.error && <p role="alert">{io.error}</p>}
      <div className="native-tools-row">
        <button
          disabled={io.busy}
          onClick={() => void io.update("deny", { id: item.id })}
        >
          {zh ? "拒绝" : "Deny"}
        </button>
        <button
          disabled={io.busy}
          className="native-tools-primary"
          onClick={() => void io.update("approve", { id: item.id })}
        >
          {zh ? "仅允许一次" : "Allow once"}
        </button>
      </div>
    </section>
  );
}
