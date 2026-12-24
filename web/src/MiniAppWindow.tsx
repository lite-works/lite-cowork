import { confirmLiteAction } from "./confirmLiteAction";
import { LiteComposer } from "./LiteComposer";
import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, CircleDot, Languages } from "lucide-react";
import { api, type MiniApp, type Launch } from "./liteAppApi";
import { useEditorText, type Lang } from "./viewers/language";
import { WindowBar } from './WindowBar';

export type ArticleDocument = {title: string; body: string; sources?: string[]};
export type WindowProps = {
  app: MiniApp;
  lang: Lang;
  onExit: (action: "back" | "close") => void;
  onLanguage: () => void;
  onDocument: (doc: ArticleDocument) => Promise<void>;
  standalone?: boolean;
};

async function invoke(session: string, {app, lang, onDocument, standalone}: WindowProps, method: string, args: Record<string, unknown>) {
  if (standalone && (method === "ai.generate" || method === "base.generateText")) throw new Error("AI is unavailable in standalone mode");
  if (!app.permissions?.includes(method.split(".")[0])) throw new Error("Permission denied");
  async function approve(en: string, zh: string, content: string) {
    if (!await confirmLiteAction(`${app.name[lang] || app.name.en} (${app.id})\n\n${lang === "zh" ? zh : en}\n\n${content}`))
      throw new Error("Cancelled");
  }
  switch (method) {
    case "documents.create": {
      const doc = args.input as ArticleDocument;
      if (!doc || typeof doc.title !== "string" || typeof doc.body !== "string" ||
          !doc.title.trim() || !doc.body.trim() || doc.body.length > 1_000_000 ||
          (doc.sources !== undefined && (!Array.isArray(doc.sources) ||
            !doc.sources.every(s => typeof s === "string")))) throw new Error("Invalid document");
      return onDocument(doc);
    }
    case "clipboard.writeText":
      if (typeof args.text !== "string") throw new Error("Invalid text");
      await approve("Copy this text to the clipboard?", "将以下内容复制到剪贴板？", args.text);
      return navigator.clipboard.writeText(args.text);
    case "openExternal": {
      const url = new URL(String(args.url));
      if (url.protocol !== "https:" || url.username || url.password || url.port ||
          !app.allowedHosts?.includes(url.hostname)) throw new Error("Invalid link");
      await approve("Open this link in your browser?", "在浏览器中打开以下链接？", url.href);
      await api.openBrowser(url.href);
      return;
    }
    case "ai.generate": case "base.generateText":
      if (typeof args.prompt !== "string") throw new Error("Invalid prompt");
      await approve("Send this text to the AI provider? Charges may apply.", "将以下内容发送给 AI 服务商？可能产生费用。", args.prompt);
      return (await api.invoke(session,app.id, method, {prompt: args.prompt})).value;
    case "storage.get": case "storage.set": case "storage.getVersioned": case "storage.setVersioned": case "request":
      return (await api.invoke(session,app.id, method, args)).value;
    default: throw new Error("Unsupported action");
  }
}

export function MiniAppWindow(props: WindowProps) {
  const [launch,setLaunch] = useState<Launch>();
  const [failed,setFailed] = useState(false);
  const t = useEditorText();
  useEffect(() => {
    let disposed = false;
    let active: Launch | undefined;
    let timer: number | undefined;
    let resourcePrefix = "";
    const close = () => {
      disposed = true;
      window.clearInterval(timer);
      if (resourcePrefix) (window as any).chrome?.webview?.postMessage?.("lc:lite-unregister:" + resourcePrefix);
      if (active) void api.session(active.session,"close").catch(() => {});
      active = undefined;
    };
    window.addEventListener("pagehide",close);
    void api.launch(props.app.id,!props.standalone).then(async value => {
      if (disposed) { void api.session(value.session,"close").catch(() => {}); return; }
      const webview = (window as any).chrome?.webview;
      const candidate = new URL(value.url);
      const expected = `${candidate.origin}/lite/${value.app.id}/`;
      if (!webview?.postMessage) {
        active = value;
        setLaunch(value);
        timer = window.setInterval(() => { void api.session(value.session,"check").catch(() => { if (!disposed) { close(); setFailed(true); } }); },3000);
        return;
      }
      if (location.pathname !== "/api/desktop" || (location.search !== "?liteapps=" && location.search !== "?liteapps=1") || candidate.href !== expected) throw new Error("Trusted desktop host is unavailable");
      const registered = await new Promise<boolean>(resolve => {
        const timeout = window.setTimeout(() => finish(false), 2000);
        const receive = (event: MessageEvent) => { if (event.data === "lc:lite-registered:" + expected) finish(true); };
        const finish = (ok: boolean) => { window.clearTimeout(timeout); webview.removeEventListener("message", receive); resolve(ok); };
        webview.addEventListener("message", receive);
        webview.postMessage("lc:lite-register:" + expected);
      });
      if (!registered || disposed) { void api.session(value.session,"close").catch(() => {}); if (!disposed) setFailed(true); return; }
      resourcePrefix = expected;
      active = value;
      setLaunch(value);
      timer = window.setInterval(() => {
        void api.session(value.session,"check").catch(() => { if (!disposed) {close();setFailed(true);} });
      },3000);
    }).catch(() => { if (!disposed) setFailed(true); });
    return () => { window.removeEventListener("pagehide",close); close(); };
  },[props.app.id]);
  if (failed) return <section className="internal-panel"><p role="alert">{t("Open this app from Lite Cowork, or choose Manage apps to switch apps. Reinstall the signed package if needed.", "请从 Lite Cowork 打开此应用，或选择“管理应用”切换应用。如有需要，请重新安装签名包。")}</p>
    <button className="secondary-button" onClick={() => props.onExit("back")}>{t("Back to apps","返回应用列表")}</button></section>;
  if (!launch || launch.app.id !== props.app.id) return <p role="status">{t("Verifying app…","正在验证应用…")}</p>;
  return <AuthorizedWindow {...props} app={launch.app} launch={launch}/>;
}

function AuthorizedWindow(props: WindowProps & {launch: Launch}) {
  const {app, lang, onExit, launch} = props;
  const origin = new URL(launch.url).origin;
  const frame = useRef<HTMLIFrameElement>(null);
  const [openRequest,setOpenRequest] = useState(0);
  const [openPrompt,setOpenPrompt] = useState("");
  const [agentReady,setAgentReady] = useState(false);
  const sdkReady = useRef(false);
  const [menu, setMenu] = useState(false);
  const title = useRef<HTMLDivElement>(null);
  const t = useEditorText();
  const name = app.name[lang] || app.name.en;
  const sendLanguage = () => {
    frame.current?.contentWindow?.postMessage({
      type: "lile:language", language: lang === "zh" ? "zh-CN" : "en",
    }, origin);
  };
  useEffect(sendLanguage, [lang]);
  useEffect(() => {
    function dismiss(e: Event) {
      if (!title.current?.contains(e.target as Node)) setMenu(false);
    }
    function escape(e: KeyboardEvent) { if (e.key === "Escape") setMenu(false); }
    function blur() { setMenu(false); }
    document.addEventListener("pointerdown", dismiss);
    window.addEventListener("keydown", escape);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      window.removeEventListener("keydown", escape);
      window.removeEventListener("blur", blur);
    };
  }, []);
  useEffect(() => {
    function receive(event: MessageEvent) {
      if (event.origin !== origin || !frame.current ||
          event.source !== frame.current.contentWindow) return;
      const data = event.data;
      if (data?.type === "lite:agent:open" && !props.standalone) {
        setOpenPrompt(typeof data.prompt === "string" && data.prompt.length <= 4000 ? data.prompt : "");
        setOpenRequest(n => n+1);
      }
      if (data?.type === "lite:agent:ready" && !props.standalone) setAgentReady(true);
      if (data?.type === "lile:ready") {
        sdkReady.current = true;
        const prefix = `lile:miniapp:${app.id}:`;
        const values = Object.fromEntries(Object.keys(localStorage)
          .filter(key => key.startsWith(prefix)).map(key => [key.slice(prefix.length),localStorage.getItem(key)]));
        frame.current.contentWindow?.postMessage({type:"lite:restore",values},origin);
        sendLanguage();
        return;
      }
      if (data?.type === "lite:store" && typeof data.key === "string" && data.key.length <= 256) {
        const key = `lile:miniapp:${app.id}:${data.key}`;
        if (data.value === null) localStorage.removeItem(key);
        else if (typeof data.value === "string" && data.value.length <= 1000000) localStorage.setItem(key,data.value);
        return;
      }
      if (data?.type === "lile:exit" && (data.action === "close" || data.action === "back")) {
        onExit(data.action);
        return;
      }
      if (data?.type === "lile:invoke" && typeof data.method === "string" && event.ports[0]) {
        const reply = event.ports[0];
        void invoke(launch.session,props, data.method, data.args).then(
          value => reply.postMessage({ok: true, value}),
          (error: unknown) => {
            const code = error && typeof error === "object" && "code" in error && error.code === "storage_conflict" ? "storage_conflict" : undefined;
            reply.postMessage({ok: false, error: t("Action failed or cancelled", "操作失败或已取消"), ...(code ? {code} : {})});
          },
        ).finally(() => reply.close());
        return;
      }
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [props, onExit, app.id, t]);

  const navigate = (action: "back" | "close") => {
    const child = frame.current?.contentWindow;
    if (!child) return;
    const {port1, port2} = new MessageChannel();
    // Legacy static packages have no SDK navigation handler.
    const timer = setTimeout(() => {
      port1.close();
      if (!sdkReady.current && frame.current?.contentWindow === child) onExit(action);
    }, 800);
    port1.onmessage = () => { clearTimeout(timer); port1.close(); };
    child.postMessage({type: "lile:navigation", action}, origin, [port2]);
  };
  return <section className="internal-panel miniapp-view">
    <WindowBar zh={props.lang === "zh"}><div className="miniapp-bar">
      <div className="breadcrumbs" ref={title}>
        <button className="miniapp-title" data-testid="miniapp-menu" aria-expanded={menu} onClick={() => setMenu(!menu)}>
          {app.icon && <img width="23" height="23" style={{objectFit:"contain"}} src={`/api/miniapps/icon/${app.id}`} alt=""/>}<span>{name}</span><ChevronDown size={15}/>
        </button>
        {menu && <div className="miniapp-options">
          <button className="lang-button" onClick={() => { setMenu(false); props.onLanguage(); }}>
            <Languages size={16}/>{t("简体中文", "English")}
          </button>
        </div>}
      </div>
      <button className="miniapp-language" onClick={props.onLanguage} aria-label={t("Switch to Chinese", "切换到英文")}>
        <Languages size={16}/>{t("中文", "English")}
      </button>
      <div className="miniapp-capsule">
        <button data-testid="back-to-miniapps" title={t("Back", "返回")} aria-label={t("Back", "返回")} onClick={() => navigate("back")}><ChevronLeft size={20}/></button>
        <button data-testid="close-miniapp" title={t("Close mini app", "关闭小程序")} aria-label={t("Close mini app", "关闭小程序")} onClick={() => navigate("close")}><CircleDot size={17}/></button>
      </div>
    </div>
    </WindowBar><iframe ref={frame} sandbox="allow-scripts allow-same-origin" src={launch.url + "#host=" + encodeURIComponent(location.origin) + (props.standalone ? "" : "&embedded=1")} title={name}
      onLoad={sendLanguage} className="internal-panel-frame" />
    {!props.standalone && agentReady && <LiteComposer openRequest={openRequest} initialPrompt={openPrompt} frame={frame} launch={launch} lang={lang}/>}
  </section>;
}


