import { confirmLiteAction } from "./confirmLiteAction";
import { useEffect, useState } from "react";
import { api as core } from "./api";
import { api, type MiniApp } from "./liteAppApi";
import MiniApps from "./MiniApps";
import { EditorLanguage, initialLanguage } from "./viewers/language";
import type { ArticleDocument } from "./MiniAppWindow";
import { readLiteAppLaunchLocation } from "./liteAppLaunch";
import { miniAppLanguage, saveMiniAppLanguage } from "./liteAppLanguage";
import { getHost } from "./WindowBar";

// The native host creates a separate WebView. Consume its one-use ticket once,
// including under React StrictMode, and never put the ticket in navigation history.
async function initialize() {
  const { ticket, localToken, cleanLocation } = readLiteAppLaunchLocation(location.href);
  history.replaceState(null, "", cleanLocation);
  await core.authLocal(localToken);
  const launch = await api.claim(ticket);
  const current = launch.appId
    ? (await api.miniApps()).apps.find(app => app.id === launch.appId)
    : undefined;
  return { launch, current, standalone:Boolean(launch.standalone) };
}

const startup = initialize();

export default function LiteAppManager() {
  const [lang, setLang] = useState(initialLanguage);
  const [libraryLang, setLibraryLang] = useState(initialLanguage);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState<{ preview: MiniApp; key: string }>();
  const [current, setCurrent] = useState<MiniApp>();
  const [standalone, setStandalone] = useState(false);
  const [devWindow, setDevWindow] = useState<{id:string;workspace:string}>();
  const zh = lang === "zh";
  useEffect(() => {
    let active = true;
    startup.then(({ launch, current, standalone }) => {
      if (!active) return;
      if (launch.preview && launch.pending) setPending({ preview: launch.preview, key: launch.pending });
      setCurrent(current);
      setStandalone(standalone);
      if (launch.devWindowId && launch.devWorkspace) setDevWindow({id:launch.devWindowId,workspace:launch.devWorkspace});
      if (current) setLang(miniAppLanguage(current.id, libraryLang, localStorage));
      setReady(true);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    document.documentElement.lang = zh ? "zh-CN" : "en";
    document.title = current?.name[lang] || current?.name.en || "Lite App Manager";
  }, [lang, current, zh]);

  async function returnToLibrary() {
    try {
      await api.library();
      setPending(undefined);
      setCurrent(undefined);
      setStandalone(false);
      setLang(libraryLang);
    } catch { setFailed(true); }
  }
  useEffect(() => {
    if (!devWindow) return;
    let stopped = false;
    let timer = 0;
    const poll = async () => {
      try {
        const {command} = await api.devWindowEvent(devWindow.workspace, devWindow.id);
        if (command && !stopped) {
          let state:Record<string,unknown> = {visible:true, appId:current?.id || "", standalone, state:current ? "open" : "manager"};
          let png = "";
          if (command.action === "language_toggle") {
            const next = lang === "zh" ? "en" : "zh";
            if (current) saveMiniAppLanguage(current.id, next, localStorage);
            else { localStorage.setItem("lile-lang", next); setLibraryLang(next); }
            setLang(next);
          } else if (command.action === "back_to_library") await returnToLibrary();
          else if (command.action === "close") state.state = "closing";
          else if (command.action === "screenshot") {
            const bridge = getHost();
            if (!bridge) throw new Error("native screenshot bridge is unavailable");
            const id = command.id;
            png = await new Promise<string>((resolve,reject) => {
              const timeout = window.setTimeout(() => { window.removeEventListener("lile-host-message",receive); reject(new Error("screenshot timed out")); },10000);
              const receive = (event:Event) => {
                const value = (event as CustomEvent<string>).detail;
                const prefix = `lc:mcp-frame:${id}:`;
                if (typeof value !== "string" || !value.startsWith(prefix)) return;
                window.clearTimeout(timeout); window.removeEventListener("lile-host-message",receive);
                const data = value.slice(prefix.length);
                if (!data.startsWith("data:image/png;base64,")) reject(new Error("invalid screenshot"));
                else resolve(data.slice("data:image/png;base64,".length));
              };
              window.addEventListener("lile-host-message",receive);
              bridge.postMessage(`lc:mcp-capture:${id}`);
            });
          } else if (command.action === "open_app" && command.appId) {
            if (command.standalone) throw new Error("standalone apps are launched by the host ticket");
            const found = (await api.miniApps()).apps.find(item => item.id === command.appId);
            if (!found) throw new Error("installed app is unavailable");
            setCurrent(found); setLang(miniAppLanguage(found.id,libraryLang,localStorage));
          } else throw new Error("unsupported fixed LiteApp window action");
          await api.devWindowResult(devWindow.workspace,devWindow.id,{id:command.id,state,png});
          if (command.action === "close") window.setTimeout(() => getHost()?.postMessage("lc:close"),100);
        }
      } catch { /* A timed out action remains fail-closed on the host. */ }
      if (!stopped) timer = window.setTimeout(poll,150);
    };
    void poll();
    return () => { stopped=true; window.clearTimeout(timer); };
  },[devWindow,current,standalone,lang,libraryLang]);
  async function saveDocument(doc: ArticleDocument) {
    if (!await confirmLiteAction((zh ? "保存文档？" : "Save document?") + "\n" + doc.title)) throw new Error("Cancelled");
    const { makeArticleWord } = await import("./word");
    const bytes = await makeArticleWord(doc, lang);
    const link = document.createElement("a");
    link.download = doc.title.replace(/[\\/:*?"<>|]/g, "-").slice(0, 100) + ".docx";
    link.href = URL.createObjectURL(new Blob([new Uint8Array(bytes)], {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    }));
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  }
  return <EditorLanguage.Provider value={lang}>
    <main className="lite-manager">
      {failed ? <p role="alert">{zh ? "请从 Lite Cowork 重新打开 Lite Apps，并检查应用包的签名。" : "Reopen Lite Apps from Lite Cowork and check the package signature."}</p>
        : !ready ? <p role="status">{zh ? "正在打开…" : "Opening…"}</p>
        : <MiniApps lang={lang} pending={pending} clearPending={() => setPending(undefined)}
            current={current} standalone={standalone} onOpen={app => {setStandalone(false);setCurrent(app);setLang(miniAppLanguage(app.id,libraryLang,localStorage));}}
            onOpenStandalone={app => { void api.openManager(app.id,true); }} onExit={returnToLibrary}
            onLanguage={() => {
              const next = zh ? "en" : "zh";
              if (current) saveMiniAppLanguage(current.id, next, localStorage);
              else {
                localStorage.setItem("lile-lang", next);
                setLibraryLang(next);
              }
              setLang(next);
            }} onDocument={saveDocument}/>}
    </main>
  </EditorLanguage.Provider>;
}
