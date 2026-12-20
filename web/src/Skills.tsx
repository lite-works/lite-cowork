import { useEffect, useRef, useState } from "react";
import { BarChart3, Brain, ChartNoAxesCombined, FileText, FolderOpen, Presentation, Puzzle, Telescope, X, type LucideIcon } from "lucide-react";
import { api } from "./api";
import type { Skill } from "./types";
import { useEditorText } from "./viewers/language";

const icons = new Map<string, LucideIcon>([
  ["data-analysis", BarChart3], ["docs", FileText], ["ppt", Presentation],
  ["report", ChartNoAxesCombined], ["research", Telescope], ["second-brain", Brain],
]);

export function SkillIcon({ name, size = 18 }: { name: string; size?: number }) {
  const Icon = icons.get(name) ?? Puzzle;
  return <Icon size={size} strokeWidth={1.75} aria-hidden="true" />;
}

export function Skills({ skills, refresh, close }: {
  skills: Skill[]; refresh: () => Promise<unknown>; close: () => void;
}) {
  const t = useEditorText();
  const [paste, setPaste] = useState(false);
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [added, setAdded] = useState("");
  const selected = useRef<HTMLDivElement>(null);
  const browse = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    if (added) selected.current?.scrollIntoView({block: "nearest"});
  }, [added, skills]);

  function resetPath() {
    setPaste(false);
    setPath("");
    setError("");
    browse.current?.focus();
  }

  async function update(skill?: Skill, folder = "") {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (skill) {
        await api.toggleSkill(skill.name, !skill.enabled);
      } else {
        const result = await api.importSkill(folder);
        if ("cancelled" in result) return;
        setAdded(result.name);
        setPaste(false);
        setPath("");
      }
      await refresh();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "";
      setAdded("");
      if (skill) setError(t("Couldn’t update this skill. Try again.", "无法更新此技能，请重试。"));
      else if (/already exists|built in/i.test(message))
        setError(t("This skill already exists. Choose another folder.", "此技能已存在，请选择其他文件夹。"));
      else if (/SKILL\.md|description|frontmatter/i.test(message))
        setError(t("Choose a folder with a valid SKILL.md at its top level.", "请选择根目录中含有效 SKILL.md 的文件夹。"));
      else setError(t("Couldn’t import this folder. Check its name and contents or choose another folder.", "无法导入。请检查文件夹名称和内容，或选择其他文件夹。"));
    } finally {
      setBusy(false);
    }
  }

  return <dialog ref={dialog} className="modal-card skills-dialog" aria-labelledby="skills-title"
    onCancel={e => { e.preventDefault(); if (!busy) paste ? resetPath() : close(); }}
    onClick={e => { if (e.target === e.currentTarget && !busy) close(); }}>
    <section>
      <header className="modal-head">
        <h2 id="skills-title">{t("Skills", "技能")}</h2>
        <button type="button" className="icon-button" onClick={close} disabled={busy} aria-label={t("Close", "关闭")}><X size={18}/></button>
      </header>
      <div className="skill-manager">
        {skills.map(skill => <div key={skill.name} ref={added === skill.name ? selected : undefined}
          className={"skill-manage-row" + (added === skill.name ? " imported" : "")}>
          <SkillIcon name={skill.name}/>
          <div className="skill-info"><b>{skill.name}</b><span>{skill.description}</span></div>
          <button type="button" role="switch" aria-checked={skill.enabled} aria-label={skill.name}
            className={"toggle" + (skill.enabled ? " on" : "")} disabled={busy}
            onClick={() => void update(skill)}><i/></button>
        </div>)}
        {!skills.length && <p>{t("No skills installed.", "尚未安装技能。")}</p>}
      </div>
      <footer>
        {error && <p role="alert">{error}</p>}
        {added && <p role="status">{t("Imported", "已导入")} {added}</p>}
        <p id="folder-help">{t("Choose the folder containing SKILL.md.", "请选择包含 SKILL.md 的文件夹。")}</p>
        {paste ? <form onSubmit={e => {e.preventDefault(); if (path.trim()) void update(undefined, path.trim());}}>
          <label>{t("Skill folder path", "技能文件夹路径")}
            <input autoFocus value={path} disabled={busy} onChange={e => setPath(e.target.value)} aria-describedby="folder-help"/>
          </label>
          <button type="button" className="secondary-button" disabled={busy} onClick={resetPath}>{t("Cancel","取消")}</button>
          <button className="primary-button" disabled={busy || !path.trim()}>{t("Import","导入")}</button>
        </form> : <div>
          <button ref={browse} type="button" className="primary-button import-skill" disabled={busy}
            aria-describedby="folder-help" onClick={() => void update()}><FolderOpen size={17}/>
            {error ? t("Choose another folder…","选择其他文件夹…") : t("Import skill…","导入技能…")}</button>
          <button type="button" className="secondary-button" disabled={busy} onClick={() => {setError(""); setPaste(true);}}>
            {t("Paste a folder path","粘贴文件夹路径")}
          </button>
        </div>}
      </footer>
    </section>
  </dialog>;
}
