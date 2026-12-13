import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Boxes, FileUp, Plus, Trash2 } from "lucide-react";
import { api, type MiniApp } from "./api";
import { MiniAppWindow, type WindowProps } from "./MiniAppWindow";
import { useEditorText } from "./viewers/language";
import "./miniapps.css";

type Props = Omit<WindowProps, "app"> & {
  current?: MiniApp;
  onOpen: (app: MiniApp) => void;
  onBack: () => void;
};

export default function MiniApps(props: Props) {
  const t = useEditorText();
  const {lang} = props;
  const input = useRef<HTMLInputElement>(null);
  const [apps, setApps] = useState<MiniApp[]>();
  const { current, onOpen } = props;
  const [file, setFile] = useState<File>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"load"|"install"|"runtime"|"remove"|"size">();
  const [installed, setInstalled] = useState<MiniApp>();
  const name = (app: MiniApp) => app.name[lang] || app.name.en;
  async function load() {
    setError(undefined);
    try { setApps((await api.miniApps()).apps || []); }
    catch { setError("load"); }
  }
  useEffect(() => { void load(); }, []);
  async function install() {
    if (!file || busy) return;
    if (!file.size || file.size > 96 * 1024 * 1024) { setError("size"); return; }
    setBusy(true);
    setError(undefined);
    try {
      const app = await api.installMiniApp(file);
      setInstalled(app);
      setApps(old => [app, ...(old || []).filter(item => item.id !== app.id)]);
      setFile(undefined);
    } catch (cause) {
      setError(cause instanceof Error && cause.message.startsWith("Ordering runtime") ? "runtime" : "install");
    }
    finally { setBusy(false); }
  }
  async function remove(app: MiniApp) {
    if (busy || !window.confirm(t(`Remove ${name(app)}? Saved data will be kept.`, `移除“${name(app)}”？已保存的数据会保留。`))) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.removeMiniApp(app.id);
      setApps(old => old?.filter(item => item.id !== app.id));
      setInstalled(undefined);
    } catch { setError("remove"); }
    finally { setBusy(false); }
  }
  if (current) return <MiniAppWindow {...props} app={current}/>;
  return <section className="internal-panel miniapp-library">
    <div className="miniapp-wrap">
      <button className="back-link" onClick={props.onBack}><ArrowLeft size={15}/> {t("Workspace", "工作区")}</button>
      <header><h1>{t("Mini Apps", "小程序")}</h1>
        <button className="primary-button" disabled={busy} onClick={() => input.current?.click()}>
          <Plus size={16}/> {t("Choose package", "选择安装包")}
        </button>
        <input hidden ref={input} type="file" accept=".lileapp" data-testid="miniapp-file"
          onChange={e => {
            setFile(e.target.files?.[0]);
            e.target.value = "";
            setError(undefined);
            setInstalled(undefined);
          }}/>
      </header>
      <p>{t("Choose a signed .lileapp file to install or update a mini app.", "选择已签名的 .lileapp 文件，安装或更新小程序。")}</p>
      {file && <div className="miniapp-package">
        <FileUp size={22}/><div><strong>{file.name}</strong>
        <p>{t("Install only packages you trust. They run with access to this workspace.", "请仅安装可信来源的小程序。它们可访问此工作区。")}</p></div>
        <button className="secondary-button" disabled={busy} onClick={() => {setFile(undefined);setError(undefined);}}>{t("Cancel", "取消")}</button>
        <button className="primary-button" disabled={busy} onClick={install} data-testid="install-miniapp">
          {busy ? t("Installing…","正在安装…") : t("Install", "安装")}
        </button>
      </div>}
      {error && <div className="miniapp-error" role="alert">{{
        load: t("Could not load mini apps.", "无法加载小程序。"),
        size: t("Select a nonempty package up to 96 MB.", "请选择不超过 96 MB 的非空安装包。"),
        install: t("Installation failed. Check the publisher, package version and available space.", "安装失败，请检查发布者、安装包版本和可用空间。"),
        runtime: t("Choose the full signed Ordering.lileapp. It includes everything needed for offline ordering.", "请选择完整的签名订货包 Ordering.lileapp，里面包含离线订货所需的运行环境。"),
        remove: t("Could not remove the mini app. Close it and try again.", "无法移除小程序，请关闭后再试。"),
      }[error]} {error === "load" && <button onClick={load}>{t("Retry","重试")}</button>}</div>}
      {installed && <p role="status">{t(`${name(installed)} installed.`, `已安装${name(installed)}。`)}</p>}
      <h2>{t("Installed", "已安装")} {apps?.length ?? ""}</h2>
      {apps?.length === 0 && <div className="miniapp-empty"><Boxes size={36}/>
        <strong>{t("No mini apps installed", "还没有安装小程序")}</strong>
        <p>{t("Choose a package above to add your first mini app.", "点击上方的“选择安装包”，添加第一个小程序。")}</p>
      </div>}
      {apps?.map(app => <article key={app.id} data-testid={`miniapp-${app.id}`}>
        <span className="miniapp-icon">{Array.from(name(app))[0]}</span>
        <div><strong>{name(app)}</strong><small>v{app.version}</small>
          <p>{app.description?.[lang] || app.description?.en}</p></div>
        {app.id === "ordering" && /^0\.[012]\./.test(app.version)
          ? <button className="secondary-button" onClick={() => input.current?.click()}>{t("Update to open", "更新后打开")}</button>
          : <button className="secondary-button" disabled={busy} onClick={() => onOpen(app)}
          data-testid={`open-miniapp-${app.id}`}>{t("Open","打开")}</button>}
        <button className="icon-button" aria-label={t(`Remove ${name(app)}`, `移除${name(app)}`)}
          title={t("Remove", "移除")} disabled={busy} onClick={() => remove(app)}
          data-testid={`remove-miniapp-${app.id}`}><Trash2 size={16}/></button>
      </article>)}
    </div>
  </section>;
}
