import { confirmLiteAction } from "./confirmLiteAction";
import { useEffect, useRef, useState } from "react";
import { Languages, Boxes, FileUp, Plus, Trash2 } from "lucide-react";
import { api, type MiniApp } from "./liteAppApi";
import { MiniAppWindow, type WindowProps } from "./MiniAppWindow";
import { useEditorText } from "./viewers/language";
import { WindowBar } from "./WindowBar";
import "./miniapps.css";

function AppAccess({app}: {app: MiniApp}) {
  const t = useEditorText();
  const labels: Record<string, string> = {
    storage: t("Save app data", "保存应用数据"),
    request: t("Access websites", "访问网站"),
    ai: t("Use AI services", "使用 AI 服务"),
    documents: t("Create documents", "创建文档"),
    clipboard: t("Write to the clipboard", "写入剪贴板"),
    openExternal: t("Open external links", "打开外部链接"),
  };
  return <div className="miniapp-access">
    <p>{t("Requested permissions", "申请的权限")} · {app.permissions?.length
      ? app.permissions.map(key => labels[key] ?? key).join(t(", ", "、"))
      : t("None", "无")}</p>
    {!!app.allowedHosts?.length && <p>{t("Allowed websites", "允许访问的网站")} · {app.allowedHosts.join(", ")}</p>}
  </div>;
}

function MCPAccess({busy, caller, setCaller, authorizations, token, onAuthorize, onRevoke, onCopy}: {
  busy: boolean; caller: string; setCaller: (value:string)=>void;
  authorizations: {caller:string;access:string}[]; token?: {caller:string;value:string;copied:boolean};
  onAuthorize: (access:"read"|"write")=>void; onRevoke: (caller:string)=>void; onCopy:()=>void;
}) {
  const t = useEditorText();
  return <div className="miniapp-mcp-access">
    <label>{t("External MCP caller","外部 MCP 调用方")} <input value={caller} maxLength={64} placeholder="local-client" onChange={e=>setCaller(e.target.value)}/></label>
    <button className="secondary-button" disabled={busy||!caller} onClick={()=>onAuthorize("read")}>{t("Allow read-only MCP","允许只读 MCP")}</button>
    <button className="secondary-button" disabled={busy||!caller} onClick={()=>onAuthorize("write")}>{t("Allow reads and writes","允许读写")}</button>
    {authorizations.map(auth=><div className="miniapp-mcp-caller" key={auth.caller}><span>{auth.caller} · {auth.access}</span><button className="secondary-button" disabled={busy} onClick={()=>onRevoke(auth.caller)}>{t("Revoke","撤销")}</button></div>)}
    {token && <div className="miniapp-mcp-token"><button className="secondary-button" disabled={busy} onClick={onCopy}>{t("Copy token","复制令牌")}</button>{token.copied ? t("Token copied. Set it as LILE_MCP_CALLER in your MCP client.","已复制令牌，请将它填入 MCP 客户端的 LILE_MCP_CALLER 环境变量。") : t("Token copy failed. Try again.","复制失败，请重试。")}</div>}
  </div>;
}

type Props = Omit<WindowProps, "app"> & {
  pending?: {preview:MiniApp;key:string};
  clearPending: () => void;
  current?: MiniApp;
  onOpen: (app: MiniApp) => void;
  onOpenStandalone?: (app: MiniApp) => void;
  standalone?: boolean;
};

export default function MiniApps(props: Props) {
  const t = useEditorText();
  const {lang} = props;
  const input = useRef<HTMLInputElement>(null);
  const [apps, setApps] = useState<MiniApp[]>();
  const { current, onOpen } = props;
  const [file, setFile] = useState<File>();
  const [selected, setPreview] = useState<MiniApp>();
  const preview = props.pending?.preview ?? (file ? selected : undefined);
  async function inspect(candidate?: File) {
    if (!candidate || busy) return;
    props.clearPending();
    setPreview(undefined);
    setFile(undefined);
    setError(undefined);
    if (!candidate.size || candidate.size > 96 * 1024 * 1024) { setError("size"); return; }
    setBusy(true);
    try {
      const verified = await api.inspectMiniApp(candidate);
      setPreview(verified);
      setFile(candidate);
    } catch { setError("verify"); }
    finally { setBusy(false); }
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"load"|"install"|"verify"|"remove"|"size"|"mcp">();
  const [copyFailed, setCopyFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [mcpAuth, setMcpAuth] = useState<Record<string,{caller:string;access:string}[]>>({});
  const [mcpCallers, setMcpCallers] = useState<Record<string,string>>({});
  const [mcpTokens, setMcpTokens] = useState<Record<string,{caller:string;value:string;copied:boolean}>>({});
  const name = (app: MiniApp) => app.name[lang] || app.name.en;
  async function load() {
    setError(undefined);
    try {
      const found=(await api.miniApps()).apps || [];
      setApps(found);
      const entries=await Promise.all(found.filter(app=>app.mcp?.tools?.length).map(async app=>[app.id,await api.mcpAuthorization(app.id)] as const));
      setMcpAuth(Object.fromEntries(entries.map(([id,value])=>[id,value.authorizations||[]])));
    }
    catch { setError("load"); }
  }
  useEffect(() => {
    void load();
    const refresh = () => { if (!document.hidden) void load(); };
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, []);
  async function install() {
    if ((!file && !props.pending) || !preview || busy) return;
    if (file && (!file.size || file.size > 96 * 1024 * 1024)) { setError("size"); return; }
    setBusy(true);
    setError(undefined);
    try {
      const app = props.pending ? await api.installPending(props.pending.key) : await api.installMiniApp(file!);
      props.clearPending();
      setApps(old => [app, ...(old || []).filter(item => item.id !== app.id)]);
      setFile(undefined);
      onOpen(app);
    } catch { setError("install"); }
    finally { setBusy(false); }
  }
  async function remove(app: MiniApp) {
    if (busy || !await confirmLiteAction(t(`Remove ${name(app)}? Saved data will be kept.`, `移除“${name(app)}”？已保存的数据会保留。`))) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.removeMiniApp(app.id);
      setApps(old => old?.filter(item => item.id !== app.id));
      setMcpTokens(old => { const next={...old}; delete next[app.id]; return next; });
    } catch { setError("remove"); }
    finally { setBusy(false); }
  }
  if (current) return <MiniAppWindow {...props} app={current} standalone={props.standalone}/>;
  return <section className="internal-panel miniapp-library">
    <div className="miniapp-wrap">
      <WindowBar zh={lang === "zh"}><div className="manager-brand">
        <img src="/lite-cowork-icon.png" alt="" width="32" height="32" />
        <strong>Lite Cowork</strong>
        <button className="icon-button" title={t("中文", "English")} onClick={props.onLanguage}><Languages size={17}/></button>
      </div>
      </WindowBar><header><h1>{t("Lite App Manager","轻应用管理器")}</h1>
        <button className="primary-button" disabled={busy} onClick={() => input.current?.click()}>
          <Plus size={16}/> {t("Add .liteapp", "添加 .liteapp")}
        </button>
        <input hidden ref={input} type="file" accept=".liteapp,.lileapp" data-testid="miniapp-file"
          onChange={e => {
            void inspect(e.target.files?.[0]);
            e.target.value = "";
          }}/>
      </header>
      <p>{t("Open an installed app or add a signed package.", "打开已安装的应用，或添加已签名的应用包。")}</p>
      {(file || props.pending) && preview && <div className="miniapp-package">
        {preview.icon?.startsWith("data:image/png;base64,") ? <img width="42" height="42" style={{objectFit:"contain"}} src={preview.icon} alt=""/> : <FileUp size={22}/>}<div><strong>{name(preview)}</strong><small>v{preview.version}</small>
        <p>{file?.name ?? preview.id} · {t("Signature verified", "签名已验证")}</p>
        <AppAccess app={preview}/>
        <p>{t("Review these permissions before installing.", "安装前请确认以上权限。")}</p></div>
        <button className="secondary-button" disabled={busy} onClick={() => {if (props.pending) props.onExit("back");setFile(undefined);setError(undefined);}}>{t("Cancel", "取消")}</button>
        <button className="primary-button" disabled={busy} onClick={install} data-testid="install-miniapp">
          {busy ? t("Installing…","正在安装…") : t("Install and open", "安装并打开")}
        </button>
      </div>}
      {error && <div className="miniapp-error" role="alert">{{
        load: t("Could not load mini apps.", "无法加载小程序。"),
        size: t("Select a nonempty package up to 96 MB.", "请选择不超过 96 MB 的非空安装包。"),
        install: t("Installation failed. Check the publisher, package version and available space.", "安装失败，请检查发布者、安装包版本和可用空间。"),
        verify: t("Cannot verify this package. Choose a .liteapp signed by a trusted publisher.", "无法验证此应用包。请选择受信任发布者签名的 .liteapp 文件。"),
        remove: t("Could not remove the mini app. Close it and try again.", "无法移除小程序，请关闭后再试。"),
        mcp: t("Could not update MCP access or copy the caller token. Try again.", "无法更新 MCP 权限或复制调用方令牌，请重试。"),
      }[error]} {error === "load" && <button onClick={load}>{t("Retry","重试")}</button>}</div>}
      {!!apps?.length && <h2>{t("Installed", "已安装")} · {apps.length}</h2>}
      {!preview && apps?.length === 0 && <div className="miniapp-empty"><Boxes size={36}/>
        <strong>{t("No apps installed", "还没有安装应用")}</strong>
        <p>{t("Add a .liteapp file to get started.", "点击上方的“添加 .liteapp”开始使用。")}</p>
      </div>}
      {apps?.map(app => <article key={app.id} data-testid={`miniapp-${app.id}`}>
        {app.icon ? <img width="42" height="42" style={{objectFit:"contain"}} src={`/api/miniapps/icon/${app.id}`} alt=""/> : <span className="miniapp-icon">{Array.from(name(app))[0]}</span>}
        <div><strong>{name(app)}</strong><small>v{app.version}</small>
          <p>{app.description?.[lang] || app.description?.en}</p>
          <AppAccess app={app}/></div>
        <button className="secondary-button" disabled={busy} onClick={() => onOpen(app)}
          data-testid={`open-miniapp-${app.id}`}>{t("Open","打开")}</button>
        {props.onOpenStandalone && <button className="secondary-button" disabled={busy} onClick={() => props.onOpenStandalone?.(app)}
          data-testid={`open-miniapp-standalone-${app.id}`}>{t("Open separately","独立打开")}</button>}
        {!!app.mcp?.tools?.length && <MCPAccess busy={busy} caller={mcpCallers[app.id]||""} setCaller={value=>setMcpCallers(old=>({...old,[app.id]:value}))} authorizations={mcpAuth[app.id]||[]} token={mcpTokens[app.id]} onAuthorize={access=>{const caller=mcpCallers[app.id];setBusy(true);setError(undefined);void api.setMcpAuthorization(app.id,true,access,caller).then(async ({callerToken})=>{if(!callerToken)throw new Error("missing token");let copied=false;try{await navigator.clipboard.writeText(callerToken);copied=true;}catch{}setMcpAuth(old=>({...old,[app.id]:[...(old[app.id]||[]).filter(x=>x.caller!==caller),{caller,access}]}));setMcpTokens(old=>({...old,[app.id]:{caller,value:callerToken,copied}}));}).catch(()=>setError("mcp")).finally(()=>setBusy(false));}} onRevoke={caller=>{setBusy(true);setError(undefined);void api.setMcpAuthorization(app.id,false,"read",caller).then(()=>{setMcpAuth(old=>({...old,[app.id]:(old[app.id]||[]).filter(x=>x.caller!==caller)}));setMcpTokens(old=>{const next={...old};if(next[app.id]?.caller===caller)delete next[app.id];return next;});}).catch(()=>setError("mcp")).finally(()=>setBusy(false));}} onCopy={()=>{const token=mcpTokens[app.id];if(!token)return;void navigator.clipboard.writeText(token.value).then(()=>setMcpTokens(old=>({...old,[app.id]:{...token,copied:true}}))).catch(()=>setMcpTokens(old=>({...old,[app.id]:{...token,copied:false}})));}}/>}
        {!!app.mcp?.tools?.length && <button className="secondary-button" disabled={busy}
          onClick={() => { setCopyFailed(false);setCopied(false);void api.mcpCommand(app.id).then(({command}) => navigator.clipboard.writeText(command)).then(() => setCopied(true)).catch(() => setCopyFailed(true)); }}
            data-testid={`copy-miniapp-mcp-${app.id}`}>{t("Copy MCP command","复制 MCP 命令")}</button>}
        <button className="icon-button" aria-label={t(`Remove ${name(app)}`, `移除${name(app)}`)}
          title={t("Remove", "移除")} disabled={busy} onClick={() => remove(app)}
          data-testid={`remove-miniapp-${app.id}`}><Trash2 size={16}/></button>
      </article>)}
      {copied && <p role="status">{t("MCP command copied.","已复制 MCP 命令。")}</p>}
      {copyFailed && <p role="alert">{t("Could not copy the MCP command.","无法复制 MCP 命令。")}</p>}
    </div>
  </section>;
}


