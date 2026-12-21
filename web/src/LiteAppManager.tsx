import { confirmLiteAction } from "./confirmLiteAction";
import { useEffect, useState } from "react";
import { api as core } from "./api";
import { api, type MiniApp } from "./liteAppApi";
import MiniApps from "./MiniApps";
import { EditorLanguage, initialLanguage } from "./viewers/language";
import type { ArticleDocument } from "./MiniAppWindow";
import { readLiteAppLaunchLocation } from "./liteAppLaunch";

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
  return { launch, current };
}

const startup = initialize();

export default function LiteAppManager() {
  const [lang, setLang] = useState(initialLanguage);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState<{ preview: MiniApp; key: string }>();
  const [current, setCurrent] = useState<MiniApp>();
  const zh = lang === "zh";
  useEffect(() => {
    let active = true;
    startup.then(({ launch, current }) => {
      if (!active) return;
      if (launch.preview && launch.pending) setPending({ preview: launch.preview, key: launch.pending });
      setCurrent(current);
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
    } catch { setFailed(true); }
  }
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
            current={current} onOpen={setCurrent} onExit={returnToLibrary}
            onLanguage={() => {
              const next = zh ? "en" : "zh";
              localStorage.setItem("lile-lang", next);
              setLang(next);
            }} onDocument={saveDocument}/>}
    </main>
  </EditorLanguage.Provider>;
}
