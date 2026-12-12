import { useCallback, useEffect, useMemo, useState } from "react";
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
import "./brain.css";

export type BrainPanelProps = {
  workspace: string;
  skills: Skill[];
  onClose: () => void;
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

function scopeName(skill: string) {
  return skill ? `${skill} skill` : "Workspace memory";
}

function outcomeName(outcome: string) {
  if (outcome === "applied") return "Applied";
  if (outcome === "done") return "Ready to review";
  if (outcome === "error") return "Stopped with an error";
  if (outcome === "cancelled") return "Cancelled";
  return outcome;
}

export function BrainPanel({ workspace, skills, onClose }: BrainPanelProps) {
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
          reason instanceof Error ? reason.message : "Unable to load memory",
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
      setError(reason instanceof Error ? reason.message : "Unable to save note");
    } finally {
      setSaving(false);
    }
  };

  const deleteNote = async (note: BrainNote) => {
    if (!window.confirm(`Move “${note.title}” to deleted notes?`)) return;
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
      setError(reason instanceof Error ? reason.message : "Unable to delete note");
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
      setError(reason instanceof Error ? reason.message : "Unable to save feedback");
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
      setError(reason instanceof Error ? reason.message : "Unable to promote learning");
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
        reason instanceof Error ? reason.message : "Unable to update preferences",
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="brain-panel" aria-label="Second Brain">
      <header className="brain-header">
        <button className="brain-back" onClick={onClose}>
          <ArrowLeft size={16} />
          <span>Back to workspace</span>
        </button>
        <div className="brain-heading">
          <div className="brain-mark">
            <Brain size={20} />
          </div>
          <div>
            <div className="brain-eyebrow">LOCAL MEMORY</div>
            <h1>Second Brain</h1>
          </div>
        </div>
        <p className="brain-intro">
          Keep useful notes on this PC. Memory stays local unless you mark a note
          shared with a skill.
        </p>
      </header>

      {!workspace ? (
        <div className="brain-empty-state">
          <div className="brain-empty-icon"><Brain size={22} /></div>
          <h2>Select a workspace</h2>
          <p>Choose a workspace in Lile before managing its local memory.</p>
        </div>
      ) : (
        <div className="brain-content">
          <section className="brain-controls">
            <label className="brain-scope-label" htmlFor="brain-scope">
              MEMORY SCOPE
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
                  <option value="">Workspace-wide · agent memory</option>
                  {enabledSkills.map((skill) => (
                    <option value={skill.name} key={skill.name}>
                      {skill.name} · skill memory
                    </option>
                  ))}
                </select>
                <ChevronDown size={15} />
              </label>
              <button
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
                {showComposer && !editing ? "Close editor" : "New note"}
              </button>
            </div>
            <div className="brain-scope-caption">
              <LockKeyhole size={13} />
              <span>
                {scopeSkill
                  ? `Private to this workspace and the ${scopeSkill} skill.`
                  : "Private to this workspace and available as agent-level memory."}
              </span>
            </div>
          </section>

          {showComposer && (
            <section className="brain-editor">
              <div className="brain-editor-title">
                <div>
                  <span className="brain-section-kicker">
                    {editing ? "EDIT MEMORY" : "NEW MEMORY"}
                  </span>
                  <h2>{editing ? "Refine a useful note" : "Capture something useful"}</h2>
                </div>
                <button className="brain-icon-button" onClick={resetForm} aria-label="Close editor">
                  <X size={16} />
                </button>
              </div>
              <label className="brain-field">
                <span>Title</span>
                <input
                  maxLength={160}
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder="A concise, searchable title"
                />
              </label>
              <label className="brain-field">
                <span>Note</span>
                <textarea
                  maxLength={12000}
                  rows={5}
                  value={content}
                  onChange={(event) => setContent(event.target.value)}
                  placeholder="Add a reusable fact, decision, preference, or lesson…"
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
                  <b>Share with this skill</b>
                  <small>May be added to matching prompts as untrusted reference text.</small>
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
                  Save note
                </button>
              </div>
            </section>
          )}

          <section className="brain-improve-card">
            <div className="brain-improve-icon"><Sparkles size={16} /></div>
            <div className="brain-improve-copy">
              <b>Improve from task outcomes</b>
              <span>
                Learn from applied results and your feedback using metadata only.
                Prompts, file contents, reports, and error text are not saved.
              </span>
              {data.autoImprove && (data.preference.engine || data.preference.skill) && (
                <small className="brain-preference-summary">
                  Current signals: {data.preference.engine || "no engine preference"}
                  {data.preference.skill ? ` · ${data.preference.skill} skill` : ""}
                  {data.preference.sampleSize ? ` · ${data.preference.sampleSize} outcomes` : ""}
                </small>
              )}
            </div>
            <label className="brain-switch" title="Enable local preference suggestions">
              <input
                type="checkbox"
                checked={data.autoImprove}
                disabled={saving}
                onChange={(event) => void setAutoImprove(event.target.checked)}
              />
              <i />
              <span>{data.autoImprove ? "On" : "Off"}</span>
            </label>
          </section>

          <div className="brain-list-heading">
            <div>
              <span className="brain-section-kicker">{scopeName(scopeSkill).toUpperCase()}</span>
              <h2>Saved memories <span>{data.notes.length}</span></h2>
            </div>
            <label className="brain-search">
              <Search size={15} />
              <input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search this scope"
                aria-label="Search memories"
              />
              {search && <button onClick={() => setSearch("")} aria-label="Clear search"><X size={13} /></button>}
            </label>
          </div>

          {error && (
            <div className="brain-error" role="alert">
              <CircleAlert size={15} />
              <span>{error}</span>
              <button onClick={() => setError("")} aria-label="Dismiss error"><X size={14} /></button>
            </div>
          )}

          {loading && !data.notes.length ? (
            <div className="brain-loading"><LoaderCircle className="brain-spin" size={18} /> Loading local memory…</div>
          ) : data.notes.length ? (
            <div className="brain-note-list">
              {data.notes.map((note) => (
                <article className="brain-note-card" key={note.id}>
                  <div className="brain-note-topline">
                    <div className="brain-note-badges">
                      <span className={`brain-badge ${note.shared ? "shared" : "private"}`}>
                        {note.shared ? <Share2 size={12} /> : <LockKeyhole size={12} />}
                        {note.shared ? "Shared with skill" : "Private"}
                      </span>
                      <time dateTime={note.updated}>{new Date(note.updated).toLocaleDateString()}</time>
                    </div>
                    <div className="brain-note-actions">
                      <button className="brain-icon-button" onClick={() => editNote(note)} aria-label={`Edit ${note.title}`}><Pencil size={14} /></button>
                      <button className="brain-icon-button danger" disabled={saving} onClick={() => void deleteNote(note)} aria-label={`Delete ${note.title}`}><Trash2 size={14} /></button>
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
              <h3>{search ? "No matching memories" : "A quiet place to start"}</h3>
              <p>
                {search
                  ? "Try another search in this workspace and scope."
                  : "Save a decision, reusable fact, preference, or lesson for this scope."}
              </p>
              {!search && (
                <button onClick={() => setShowComposer(true)}><Plus size={14} /> Add a memory</button>
              )}
            </div>
          )}

          <section className="brain-learnings">
            <div className="brain-list-heading">
              <div>
                <span className="brain-section-kicker">LOCAL TASK HISTORY</span>
                <h2>Reusable patterns <span>{data.learnings.length}</span></h2>
              </div>
              <span className="brain-metadata-only"><Lightbulb size={13} /> Metadata only</span>
            </div>
            {data.learnings.length ? (
              <div className="brain-learning-list">
                {data.learnings.map((learning) => (
                  <article className="brain-learning-card" key={learning.id}>
                    <div className="brain-learning-main">
                      <div className="brain-learning-line">
                        <span className={`brain-outcome ${learning.outcome}`}>{outcomeName(learning.outcome)}</span>
                        <span>{learning.engine}</span>
                        {learning.taskSkill && <span>{learning.taskSkill}</span>}
                        <span>{new Date(learning.created).toLocaleDateString()}</span>
                      </div>
                      <p>
                        {learning.added} added · {learning.modified} modified · {learning.deleted} deleted
                        {Object.keys(learning.fileTypes || {}).length > 0 && (
                          <> · {Object.entries(learning.fileTypes).map(([type, count]) => `${type} ${count}`).join(", ")}</>
                        )}
                      </p>
                      <small>Scope: {scopeName(learning.scopeSkill)}</small>
                    </div>
                    <div className="brain-learning-actions">
                      <button
                        className={`brain-feedback ${learning.feedback === "positive" ? "selected" : ""}`}
                        disabled={saving}
                        title="This pattern helped"
                        onClick={() => void setFeedback(learning, "positive")}
                      ><ThumbsUp size={14} /></button>
                      <button
                        className={`brain-feedback ${learning.feedback === "negative" ? "selected" : ""}`}
                        disabled={saving}
                        title="This pattern did not help"
                        onClick={() => void setFeedback(learning, "negative")}
                      ><ThumbsDown size={14} /></button>
                      {learning.promoted ? (
                        <span className="brain-promoted"><Check size={13} /> Saved</span>
                      ) : (
                        <button
                          className="brain-promote"
                          disabled={saving || learning.feedback !== "positive" || learning.outcome !== "applied"}
                          title={learning.outcome !== "applied" ? "Only applied results can become reusable memory" : learning.feedback === "positive" ? "Promote to a reusable note" : "Give positive feedback before promoting"}
                          onClick={() => void promote(learning)}
                        ><Plus size={13} /> Promote</button>
                      )}
                    </div>
                  </article>
                ))}
              </div>
            ) : (
              <div className="brain-learning-empty">
                <Lightbulb size={16} />
                <span>Applied and completed tasks will leave metadata-only patterns here.</span>
              </div>
            )}
            <label className="brain-share-promotion">
              <input type="checkbox" checked={sharingPromoted} onChange={(event) => setSharingPromoted(event.target.checked)} />
              <span>Mark promoted notes shared with {scopeSkill || "the workspace agent"}</span>
            </label>
          </section>
        </div>
      )}
    </section>
  );
}
