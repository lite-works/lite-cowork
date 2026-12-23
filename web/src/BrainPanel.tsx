import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Brain,
  Check,
  ChevronDown,
  CircleAlert,
  FilePlus2,
  Lightbulb,
  LoaderCircle,
  LockKeyhole,
  Pencil,
  Plus,
  Search,
  Share2,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  X,
} from "lucide-react";
import type { Skill } from "./types";
import { useEditorText } from "./viewers/language";
import "./brain.css";

export type BrainPanelProps = {
  workspace: string;
  skills: Skill[];
  onClose: () => void;
  backToSettings?: boolean;
};

type BrainNote = {
  id: string;
  workspace: string;
  skill: string;
  title: string;
  content: string;
  shared: boolean;
  created: string;
  updated: string;
};

type Learning = {
  id: string;
  taskId: string;
  workspace: string;
  scopeSkill: string;
  taskSkill: string;
  engine: string;
  outcome: string;
  added: number;
  modified: number;
  deleted: number;
  fileTypes: Record<string, number>;
  feedback: "" | "positive" | "negative";
  promoted: boolean;
  created: string;
};

type Preference = {
  engine?: string;
  skill?: string;
  scores: Record<string, number>;
  sampleSize: number;
};

type BrainData = {
  notes: BrainNote[];
  learnings: Learning[];
  autoImprove: boolean;
  preference: Preference;
};

const emptyData: BrainData = {
  notes: [],
  learnings: [],
  autoImprove: false,
  preference: { scores: {}, sampleSize: 0 },
};

async function send<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    credentials: "same-origin",
    ...init,
    headers: {
      ...(init?.body instanceof FormData
        ? {}
        : { "Content-Type": "application/json" }),
      ...init?.headers,
    },
  });
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try {
      message = (await response.json()).error || message;
    } catch {
      // Use the HTTP status when the response is not JSON.
    }
    throw new Error(message);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

function scopeName(skill: string, t: (english: string, chinese: string) => string) {
  return skill ? `${skill} ${t("skill", "技能")}` : t("Workspace memory", "工作区记忆");
}

function outcomeName(outcome: string, t: (english: string, chinese: string) => string) {
  if (outcome === "applied") return t("Applied", "已应用");
  if (outcome === "done") return t("Ready to review", "可供检查");
  if (outcome === "error") return t("Stopped with an error", "因错误而停止");
  if (outcome === "cancelled") return t("Cancelled", "已取消");
  return outcome;
}

export function BrainPanel({ workspace, skills, onClose, backToSettings }: BrainPanelProps) {
  const t = useEditorText();
  const translateRef = useRef(t);
  translateRef.current = t;
  const enabledSkills = useMemo(
    () => skills.filter((skill) => skill.enabled),
    [skills],
  );
  const [scopeSkill, setScopeSkill] = useState("");
  const [data, setData] = useState<BrainData>(emptyData);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [shared, setShared] = useState(false);
  const [sharingPromoted, setSharingPromoted] = useState(false);
  const [showComposer, setShowComposer] = useState(false);
  const newNoteButton = useRef<HTMLButtonElement>(null);
  const noteTitle = useRef<HTMLInputElement>(null);
  const searchField = useRef<HTMLInputElement>(null);

  // Keep the scope and New note row together when the header reflows.
  useEffect(() => {
    const button = newNoteButton.current;
    const panel = button?.closest(".brain-panel");
    if (!button || !panel) return;
    const observer = new ResizeObserver(() => {
      const edge = panel.getBoundingClientRect().top;
      const row = button.getBoundingClientRect();
      if (row.top < edge && row.bottom > edge) {
        panel.scrollTop -= edge - row.top + 8;
      }
    });
    observer.observe(panel);
    return () => observer.disconnect();
  }, [workspace]);

  useEffect(() => {
    if (!showComposer) return;
    const field = noteTitle.current;
    field?.focus({ preventScroll: true });
    field?.closest(".brain-editor")?.scrollIntoView({ block: "nearest" });
  }, [showComposer, editing]);

  useEffect(() => {
    setScopeSkill("");
    setData(emptyData);
    setEditing(null);
    setShowComposer(false);
  }, [workspace]);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      if (!workspace) {
        setData(emptyData);
        return;
      }
      setLoading(true);
      try {
        const params = new URLSearchParams({
          workspace,
          skill: scopeSkill,
        });
        if (search.trim()) params.set("q", search.trim());
        const result = await send<BrainData>(`/api/brain?${params}`, {
          signal,
        });
        setData({ ...emptyData, ...result });
        setError("");
      } catch (reason) {
        if (signal?.aborted) return;
        setError(
          reason instanceof Error ? reason.message : translateRef.current("Unable to load memory", "无法加载记忆"),
        );
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [workspace, scopeSkill, search],
  );

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => void load(controller.signal), 140);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [load]);

  const resetForm = () => {
    if (showComposer) newNoteButton.current?.focus();
    setEditing(null);
    setTitle("");
    setContent("");
    setShared(false);
    setShowComposer(false);
  };

  const editNote = (note: BrainNote) => {
    setEditing(note.id);
    setTitle(note.title);
    setContent(note.content);
    setShared(note.shared);
    setShowComposer(true);
  };

  const saveNote = async () => {
    if (!workspace || !title.trim() || !content.trim()) return;
    setSaving(true);
    try {
      const body = JSON.stringify({
        id: editing || undefined,
        workspace,
        skill: scopeSkill,
        title,
        content,
        shared,
      });
      await send(editing ? "/api/brain" : "/api/brain", {
        method: editing ? "PUT" : "POST",
        body,
      });
      resetForm();
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t("Unable to save note", "无法保存笔记"));
    } finally {
      setSaving(false);
    }
  };

  const deleteNote = async (note: BrainNote) => {
    if (!window.confirm(t(`Move “${note.title}” to deleted notes?`, `将“${note.title}”移至已删除笔记？`))) return;
    setSaving(true);
    try {
      const params = new URLSearchParams({
        workspace,
        skill: scopeSkill,
        id: note.id,
      });
      await send(`/api/brain?${params}`, { method: "DELETE" });
      if (editing === note.id) resetForm();
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t("Unable to delete note", "无法删除笔记"));
    } finally {
      setSaving(false);
    }
  };

  const setFeedback = async (learning: Learning, feedback: "positive" | "negative") => {
    setSaving(true);
    try {
      await send("/api/brain", {
        method: "POST",
        body: JSON.stringify({
          action: "feedback",
          workspace,
          skill: scopeSkill,
          scopeSkill: learning.scopeSkill,
          learningId: learning.id,
          feedback: learning.feedback === feedback ? "" : feedback,
        }),
      });
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t("Unable to save feedback", "无法保存反馈"));
    } finally {
      setSaving(false);
    }
  };

  const promote = async (learning: Learning) => {
    setSaving(true);
    try {
      await send("/api/brain", {
        method: "POST",
        body: JSON.stringify({
          action: "promote",
          workspace,
          skill: scopeSkill,
          scopeSkill: learning.scopeSkill,
          learningId: learning.id,
          shared: sharingPromoted,
        }),
      });
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t("Unable to promote learning", "无法提升此学习模式"));
    } finally {
      setSaving(false);
    }
  };

  const setAutoImprove = async (enabled: boolean) => {
    setSaving(true);
    try {
      await send("/api/brain", {
        method: "POST",
        body: JSON.stringify({
          action: "settings",
          workspace,
          skill: scopeSkill,
          autoImprove: enabled,
        }),
      });
      await load();
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : t("Unable to update preferences", "无法更新偏好设置"),
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="brain-panel" aria-label={t("Second Brain", "第二大脑")}>
      <header className="brain-header">
        <button className="brain-back" data-testid="brain-back" onClick={onClose}>
          <ArrowLeft size={16} />
          <span>{backToSettings ? t("Back to settings", "返回设置") : t("Back to workspace", "返回工作区")}</span>
        </button>
        <div className="brain-heading">
          <div className="brain-mark">
            <Brain size={20} />
          </div>
          <div>
            <div className="brain-eyebrow">{t("LOCAL MEMORY", "本地记忆")}</div>
            <h1>{t("Second Brain", "第二大脑")}</h1>
          </div>
        </div>
        <p className="brain-intro">
          {t("Notes stay on this PC unless you share them with a skill.", "未与技能共享的笔记仅保存在本机。")}
        </p>
      </header>

      {!workspace ? (
        <div className="brain-empty-state">
          <div className="brain-empty-icon"><Brain size={22} /></div>
          <h2>{t("Select a workspace", "选择工作区")}</h2>
          <p>{t("Choose a workspace in Lite Cowork before managing its local memory.", "请先在 Lite Cowork 中选择工作区，再管理其本地记忆。")}</p>
        </div>
      ) : (
        <div className="brain-content">
          <section className="brain-controls">
            <label className="brain-scope-label" htmlFor="brain-scope">
              {t("MEMORY SCOPE", "记忆范围")}
            </label>
            <div className="brain-controls-row">
              <label className="brain-scope-select">
                <select
                  id="brain-scope"
                  value={scopeSkill}
                  onChange={(event) => {
                    setScopeSkill(event.target.value);
                    resetForm();
                  }}
                >
                  <option value="">{t("Workspace-wide · agent memory", "整个工作区 · 智能体记忆")}</option>
                  {enabledSkills.map((skill) => (
                    <option value={skill.name} key={skill.name}>
                      {skill.name} · {t("skill memory", "技能记忆")}
                    </option>
                  ))}
                </select>
                <ChevronDown size={15} />
              </label>
              <button
                ref={newNoteButton}
                aria-expanded={showComposer && !editing}
                className="brain-new-button"
                onClick={() => {
                  if (showComposer && !editing) resetForm();
                  else {
                    setEditing(null);
                    setTitle("");
                    setContent("");
                    setShared(false);
                    setShowComposer(true);
                  }
                }}
              >
                {showComposer && !editing ? <X size={15} /> : <Plus size={15} />}
                {showComposer && !editing ? t("Close editor", "关闭编辑器") : t("New note", "新建笔记")}
              </button>
            </div>
            <div className="brain-scope-caption">
              <LockKeyhole size={13} />
              <span>
                {scopeSkill
                  ? t(`Private to this workspace and the ${scopeSkill} skill.`, `仅此工作区和 ${scopeSkill} 技能可用。`)
                  : t("Private to this workspace and available as agent-level memory.", "仅此工作区可用，并作为智能体级记忆提供。")}
              </span>
            </div>
          </section>

          {showComposer && (
            <section className="brain-editor">
              <div className="brain-editor-title">
                <div>
                  <span className="brain-section-kicker">
                    {editing ? t("EDIT MEMORY", "编辑记忆") : t("NEW MEMORY", "新建记忆")}
                  </span>
                  <h2>{editing ? t("Edit note", "编辑笔记") : t("New note", "新建笔记")}</h2>
                </div>
                <button className="brain-icon-button" onClick={resetForm} aria-label={t("Close editor", "关闭编辑器")}>
                  <X size={16} />
                </button>
              </div>
              <label className="brain-field">
                <span>{t("Title", "标题")}</span>
                <input
                  ref={noteTitle}
                  maxLength={160}
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder={t("A concise, searchable title", "简洁且便于搜索的标题")}
                />
              </label>
              <label className="brain-field">
                <span>{t("Note", "笔记")}</span>
                <textarea
                  maxLength={12000}
                  rows={5}
                  value={content}
                  onChange={(event) => setContent(event.target.value)}
                  placeholder={t("Add a reusable fact, decision, preference, or lesson…", "添加可复用的事实、决定、偏好或经验…")}
                />
              </label>
              <label className="brain-check-row">
                <input
                  type="checkbox"
                  checked={shared}
                  onChange={(event) => setShared(event.target.checked)}
                />
                <span className="brain-check-icon"><Share2 size={14} /></span>
                <span>
                  <b>{t("Share with this skill", "与此技能共享")}</b>
                  <small>{t("May be added to matching prompts as untrusted reference text.", "可能作为不可信参考文本添加到匹配的提示中。")}</small>
                </span>
              </label>
              <div className="brain-editor-actions">
                <span>{content.length.toLocaleString()} / {12000}</span>
                <button
                  className="brain-save-button"
                  disabled={saving || !title.trim() || !content.trim()}
                  onClick={() => void saveNote()}
                >
                  {saving ? <LoaderCircle className="brain-spin" size={15} /> : <Check size={15} />}
                  {t("Save note", "保存笔记")}
                </button>
              </div>
            </section>
          )}

          <div className="brain-list-heading">
            <div>
              <span className="brain-section-kicker">{scopeName(scopeSkill, t).toUpperCase()}</span>
              <h2>{t("Saved memories", "已保存的记忆")} <span>{data.notes.length}</span></h2>
            </div>
            <label className="brain-search">
              <Search size={15} />
              <input
                ref={searchField}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={t("Search this scope", "搜索此范围")}
                aria-label={t("Search memories", "搜索记忆")}
              />
              {search && <button onClick={() => { setSearch(""); searchField.current?.focus(); }} aria-label={t("Clear search", "清除搜索")}><X size={13} /></button>}
            </label>
          </div>

          {error && (
            <div className="brain-error" role="alert">
              <CircleAlert size={15} />
              <span>{error}</span>
              <button onClick={() => setError("")} aria-label={t("Dismiss error", "关闭错误提示")}><X size={14} /></button>
            </div>
          )}

          {loading && !data.notes.length ? (
            <div className="brain-loading"><LoaderCircle className="brain-spin" size={18} /> {t("Loading local memory…", "正在加载本地记忆…")}</div>
          ) : data.notes.length ? (
            <div className="brain-note-list">
              {data.notes.map((note) => (
                <article className="brain-note-card" key={note.id}>
                  <div className="brain-note-topline">
                    <div className="brain-note-badges">
                      <span className={`brain-badge ${note.shared ? "shared" : "private"}`}>
                        {note.shared ? <Share2 size={12} /> : <LockKeyhole size={12} />}
                        {note.shared ? t("Shared with skill", "与技能共享") : t("Private", "私有")}
                      </span>
                      <time dateTime={note.updated}>{new Date(note.updated).toLocaleDateString(t("en-CA", "zh-CN"))}</time>
                    </div>
                    <div className="brain-note-actions">
                      <button className="brain-icon-button" onClick={() => editNote(note)} aria-label={t(`Edit ${note.title}`, `编辑${note.title}`)}><Pencil size={14} /></button>
                      <button className="brain-icon-button danger" disabled={saving} onClick={() => void deleteNote(note)} aria-label={t(`Delete ${note.title}`, `删除${note.title}`)}><Trash2 size={14} /></button>
                    </div>
                  </div>
                  <h3>{note.title}</h3>
                  <p>{note.content}</p>
                </article>
              ))}
            </div>
          ) : (
            <div className="brain-empty-list">
              <div className="brain-empty-icon"><FilePlus2 size={20} /></div>
              <h3>{search ? t("No matching memories", "没有匹配的记忆") : t("No saved memories yet", "暂无已保存的记忆")}</h3>
              <p>
                {search
                  ? t("Try another search in this workspace and scope.", "请在此工作区和范围内尝试其他搜索词。")
                  : t("Save a decision, reusable fact, preference, or lesson for this scope.", "为此范围保存决定、可复用的事实、偏好或经验。")}
              </p>
              {!search && (
                <button onClick={() => setShowComposer(true)}><Plus size={14} /> {t("Add a memory", "添加记忆")}</button>
              )}
            </div>
          )}

          <section className="brain-improve-card">
            <div className="brain-improve-icon"><Sparkles size={16} /></div>
            <div className="brain-improve-copy">
              <b>{t("Improve from task outcomes", "根据任务结果改进")}</b>
              <span>
                {t("Learn from applied results and your feedback using metadata only. Prompts, file contents, reports, and error text are not saved.", "仅使用元数据从已应用的结果和你的反馈中学习。不会保存提示内容、文件内容、报告或错误文本。")}
              </span>
              {data.autoImprove && (data.preference.engine || data.preference.skill) && (
                <small className="brain-preference-summary">
                  {t("Current signals: ", "当前信号：")}{data.preference.engine || t("no engine preference", "无引擎偏好")}
                  {data.preference.skill ? ` · ${data.preference.skill} ${t("skill", "技能")}` : ""}
                  {data.preference.sampleSize ? ` · ${data.preference.sampleSize} ${t("outcomes", "个结果")}` : ""}
                </small>
              )}
            </div>
            <label className="brain-switch" title={t("Enable local preference suggestions", "启用本地偏好建议")}>
              <input
                type="checkbox"
                aria-label={t("Improve from task outcomes", "根据任务结果改进")}
                checked={data.autoImprove}
                disabled={saving}
                onChange={(event) => void setAutoImprove(event.target.checked)}
              />
              <i />
              <span>{data.autoImprove ? t("On", "开") : t("Off", "关")}</span>
            </label>
          </section>

          <section className="brain-learnings">
            <div className="brain-list-heading">
              <div>
                <span className="brain-section-kicker">{t("LOCAL TASK HISTORY", "本地任务历史")}</span>
                <h2>{t("Reusable patterns", "可复用模式")} <span>{data.learnings.length}</span></h2>
              </div>
              <span className="brain-metadata-only"><Lightbulb size={13} /> {t("Metadata only", "仅元数据")}</span>
            </div>
            {data.learnings.length ? (
              <div className="brain-learning-list">
                {data.learnings.map((learning) => (
                  <article className="brain-learning-card" key={learning.id}>
                    <div className="brain-learning-main">
                      <div className="brain-learning-line">
                        <span className={`brain-outcome ${learning.outcome}`}>{outcomeName(learning.outcome, t)}</span>
                        <span>{learning.engine}</span>
                        {learning.taskSkill && <span>{learning.taskSkill}</span>}
                        <span>{new Date(learning.created).toLocaleDateString(t("en-CA", "zh-CN"))}</span>
                      </div>
                      <p>
                        {learning.added} {t("added", "新增")} · {learning.modified} {t("modified", "修改")} · {learning.deleted} {t("deleted", "删除")}
                        {Object.keys(learning.fileTypes || {}).length > 0 && (
                          <> · {Object.entries(learning.fileTypes).map(([type, count]) => `${type} ${count}`).join(", ")}</>
                        )}
                      </p>
                      <small>{t("Scope: ", "范围：")}{scopeName(learning.scopeSkill, t)}</small>
                    </div>
                    <div className="brain-learning-actions">
                      <button
                        className={`brain-feedback ${learning.feedback === "positive" ? "selected" : ""}`}
                        disabled={saving}
                        title={t("This pattern helped", "此模式有帮助")}
                        onClick={() => void setFeedback(learning, "positive")}
                      ><ThumbsUp size={14} /></button>
                      <button
                        className={`brain-feedback ${learning.feedback === "negative" ? "selected" : ""}`}
                        disabled={saving}
                        title={t("This pattern did not help", "此模式没有帮助")}
                        onClick={() => void setFeedback(learning, "negative")}
                      ><ThumbsDown size={14} /></button>
                      {learning.promoted ? (
                        <span className="brain-promoted"><Check size={13} /> {t("Saved", "已保存")}</span>
                      ) : (
                        <button
                          className="brain-promote"
                          disabled={saving || learning.feedback !== "positive" || learning.outcome !== "applied"}
                          title={learning.outcome !== "applied" ? t("Only applied results can become reusable memory", "只有已应用的结果才能转为可复用记忆") : learning.feedback === "positive" ? t("Promote to a reusable note", "提升为可复用笔记") : t("Give positive feedback before promoting", "请先提供正面反馈再进行提升")}
                          onClick={() => void promote(learning)}
                        ><Plus size={13} /> {t("Promote", "提升")}</button>
                      )}
                    </div>
                  </article>
                ))}
              </div>
            ) : (
              <div className="brain-learning-empty">
                <Lightbulb size={16} />
                <span>{t("Applied and completed tasks will leave metadata-only patterns here.", "已应用和已完成的任务会在此留下仅含元数据的模式。")}</span>
              </div>
            )}
            <label className="brain-share-promotion">
              <input type="checkbox" checked={sharingPromoted} onChange={(event) => setSharingPromoted(event.target.checked)} />
              <span>{scopeSkill
                ? t(`Mark promoted notes shared with ${scopeSkill}`, `将提升的笔记标记为与 ${scopeSkill} 技能共享`)
                : t("Mark promoted notes shared with the workspace agent", "将提升的笔记标记为与工作区智能体共享")}</span>
            </label>
          </section>
        </div>
      )}
    </section>
  );
}
