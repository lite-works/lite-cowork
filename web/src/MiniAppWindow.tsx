import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, CircleDot, Languages, Settings2 } from "lucide-react";
import { api, type MiniApp } from "./api";
import { useEditorText, type Lang } from "./viewers/language";
import type { OrderReport } from "./word";

export type ArticleDocument = {title: string; body: string; sources?: string[]};
export type WindowProps = {
  app: MiniApp;
  lang: Lang;
  onExit: (action: "back" | "close") => void;
  onSettings: () => void;
  onLanguage: () => void;
  onReport: (report: OrderReport) => void;
  onDocument: (doc: ArticleDocument) => Promise<void>;
};

async function invoke({app, onDocument}: WindowProps, method: string, args: Record<string, unknown>) {
  if (!app.permissions?.includes(method.split(".")[0])) throw new Error("Permission denied");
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
      return navigator.clipboard.writeText(args.text);
    case "openExternal": {
      const url = new URL(String(args.url));
      if (url.protocol !== "https:" || url.username || url.password || url.port ||
          !app.allowedHosts?.includes(url.hostname)) throw new Error("Invalid link");
      await api.openBrowser(url.href);
      return;
    }
    case "storage.get": case "storage.set": case "request": case "ai.generate":
      return (await api.invoke(app.id, method, args)).value;
    default: throw new Error("Unsupported action");
  }
}

export function MiniAppWindow(props: WindowProps) {
  const {app, lang, onReport, onExit} = props;
  const frame = useRef<HTMLIFrameElement>(null);
  const sdkReady = useRef(false);
  const [menu, setMenu] = useState(false);
  const title = useRef<HTMLDivElement>(null);
  const t = useEditorText();
  const name = app.name[lang] || app.name.en;
  const sendLanguage = () => {
    frame.current?.contentWindow?.postMessage({
      type: "lile:language", language: lang === "zh" ? "zh-CN" : "en",
    }, location.origin);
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
      if (event.origin !== location.origin || !frame.current ||
          event.source !== frame.current.contentWindow) return;
      const data = event.data;
      if (data?.type === "lile:ready") {
        sdkReady.current = true;
        return;
      }
      if (data?.type === "lile:exit" && (data.action === "close" || data.action === "back")) {
        onExit(data.action);
        return;
      }
      if (data?.type === "lile:invoke" && typeof data.method === "string" && event.ports[0]) {
        const reply = event.ports[0];
        void invoke(props, data.method, data.args).then(
          value => reply.postMessage({ok: true, value}),
          () => reply.postMessage({ok: false, error: t("Action failed or cancelled", "操作失败或已取消")}),
        ).finally(() => reply.close());
        return;
      }
      if (app.id !== "ordering" || data?.type !== "lile:order-report" ||
          !Array.isArray(data.report?.rows) || !data.report.rows.length ||
          typeof data.report.store !== "string" || typeof data.report.date !== "string") return;
      onReport(data.report);
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [props, onExit, onReport, app.id, t]);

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
    child.postMessage({type: "lile:navigation", action}, location.origin, [port2]);
  };
  return <section className="internal-panel miniapp-view">
    <div className="miniapp-bar">
      <div className="breadcrumbs" ref={title}>
        <button className="miniapp-title" data-testid="miniapp-menu" aria-expanded={menu} onClick={() => setMenu(!menu)}>
          <span>{name}</span><ChevronDown size={15}/>
        </button>
        {menu && <div className="miniapp-options">
          <button className="lang-button" onClick={() => { setMenu(false); props.onLanguage(); }}>
            <Languages size={16}/>{t("简体中文", "English")}
          </button>
          <button data-testid="open-settings" onClick={() => { setMenu(false); props.onSettings(); }}>
            <Settings2 size={16}/>{t("Settings", "设置")}
          </button>
        </div>}
      </div>
      <div className="miniapp-capsule">
        <button data-testid="back-to-miniapps" title={t("Back", "返回")} aria-label={t("Back", "返回")} onClick={() => navigate("back")}><ChevronLeft size={20}/></button>
        <button data-testid="close-miniapp" title={t("Close mini app", "关闭小程序")} aria-label={t("Close mini app", "关闭小程序")} onClick={() => navigate("close")}><CircleDot size={17}/></button>
      </div>
    </div>
    <iframe ref={frame} src={`/api/desktop/miniapps/${app.id}/`} title={name}
      onLoad={sendLanguage} className="internal-panel-frame" />
  </section>;
}
