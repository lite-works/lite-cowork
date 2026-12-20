<<<<<<< HEAD
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, Check, FileText, LoaderCircle, Save, X } from 'lucide-react';
=======
import { confirmAction } from "../confirmAction";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, Check, FileText, LoaderCircle, Save, Undo2, X } from 'lucide-react';
>>>>>>> origin/main
import { api } from '../api';
import { useEditorText } from './language';
import { DiscardDialog } from './DiscardDialog';
import './editor-toolbar.css';

const OfficeDocumentEditor = lazy(() => import('./OfficeEditor').then(module => ({ default: module.OfficeDocumentEditor })));
const PdfEditor = lazy(() => import('./PdfEditor').then(module => ({ default: module.PdfEditor })));
const WritingEditor = lazy(() => import('./WritingEditor').then(module => ({ default: module.WritingEditor })));

type EditorValue = string | Uint8Array;
type AccessMode = 'ask' | 'auto' | 'full';

function baseName(path: string) {
  return path.split(/[\\/]/).pop() || 'document';
}

function stem(name: string) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

function textKind(kind: string) {
  return !['docx', 'pptx', 'xlsx', 'pdf'].includes(kind);
}

function opensInEditor(draft: boolean, readOnly: boolean, kind: string) {
  return draft || (!readOnly && ['md', 'markdown'].includes(kind.toLowerCase()));
}

function initialValue(source: Uint8Array, kind: string): EditorValue {
  return textKind(kind) ? new TextDecoder('utf-8').decode(source) : source.slice();
}

function asBytes(value: EditorValue) {
  return typeof value === 'string' ? new TextEncoder().encode(value) : value.slice();
}

function savedBytes(value: EditorValue, source: Uint8Array) {
  // Keep an existing UTF-8 signature without exposing it as an editable character.
  if (typeof value === 'string' && source[0] === 0xef && source[1] === 0xbb && source[2] === 0xbf)
    return asBytes('\ufeff' + value);
  return asBytes(value);
}

function sameValue(left: EditorValue, right: EditorValue) {
  if (typeof left !== typeof right) return false;
  if (typeof left === 'string' && typeof right === 'string') return left === right;
  const a = left as Uint8Array;
  const b = right as Uint8Array;
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

function mimeFor(kind: string) {
  if (kind === 'docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (kind === 'pptx') return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  if (kind === 'xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (kind === 'pdf') return 'application/pdf';
  if (kind === 'csv') return 'text/csv;charset=utf-8';
  if (kind === 'md' || kind === 'markdown') return 'text/markdown;charset=utf-8';
  return 'text/plain;charset=utf-8';
}

function copyFilename(input: string, kind: string) {
  const name = input.trim().split(/[\\/]/).pop() || `document-edited.${kind}`;
  return name.toLowerCase().endsWith(`.${kind}`) ? name : `${name}.${kind}`;
}

function fileData(value: EditorValue, kind: string) {
  return new Blob([asBytes(value).buffer as ArrayBuffer], { type: mimeFor(kind) });
}

async function sha256(bytes: Uint8Array) {
  const digest = await crypto.subtle.digest('SHA-256', bytes.slice().buffer as ArrayBuffer);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function responseError(response: Response) {
  let message = `${response.status} ${response.statusText}`;
  try { message = (await response.json()).error || message; } catch { /* Keep the HTTP status. */ }
  return new Error(message);
}

function controlName(input: string, kind: string, readOnly: boolean) {
  const name = stem(baseName(input));
  const suffix = readOnly ? 'copy' : 'edited';
  const previous = new RegExp(`-${suffix}(?:-([0-9]{1,8}))?$`, 'i').exec(name);
  const next = previous ? `${name.slice(0, previous.index)}-${suffix}-${Number(previous[1] ?? 1) + 1}` : `${name}-${suffix}`;
  return `${next}.${kind}`;
}

export function DocumentEditor({
  draft = false,
  saveAs,
  workspace,
  path,
  location,
  kind,
  source,
  readOnly = false,
  viewer,
  onSaved,
  onInPlaceSaved,
  onClose,
  onDirtyChange,
  documentId,
}: {
  draft?: boolean;
  saveAs?: (content: Uint8Array) => Promise<void>;
  workspace: string;
  path: string;
  location?: string;
  kind: string;
  source: Uint8Array;
  readOnly?: boolean;
  viewer: ReactNode;
  onSaved: (path: string, useWorkspaceFile: boolean) => void;
  onInPlaceSaved: () => void;
  onClose: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  documentId?: string;
}) {
  const t = useEditorText();
  const [editing, setEditing] = useState(() => opensInEditor(draft, readOnly, kind));
  const baseValue = useMemo(() => initialValue(source, kind), [source, kind]);
  const [value, setValue] = useState<EditorValue>(() => initialValue(source, kind));
  const copyDialog = useRef<HTMLDialogElement>(null);
  const [copyName, setCopyName] = useState(() => controlName(path, kind, readOnly));
  const [accessMode, setAccessMode] = useState<AccessMode>('ask');
  const [accessReady, setAccessReady] = useState(false);
  const [confirmedOverwrite, setConfirmedOverwrite] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
<<<<<<< HEAD
=======
  const [showOriginal, setShowOriginal] = useState(true);
  const canCompare = editing && (kind === 'docx' || kind === 'pptx');
>>>>>>> origin/main
  const [officePending, setOfficePending] = useState(false);
  const officeFlushRef = useRef<(() => Promise<Uint8Array>) | null>(null);
  const dirty = !sameValue(value, baseValue) || officePending;
  const registerOfficeFlush = useCallback((flush: () => Promise<Uint8Array>) => { officeFlushRef.current = flush; }, []);
  const visibleError = error
    .replace(/^Could not read save mode|^无法读取保存模式/, t('Could not read save mode', '无法读取保存模式'))
    .replace(/^Save failed|^保存失败/, t('Save failed', '保存失败'))
    .replace(/^Could not save copy|^另存失败/, t('Could not save copy', '另存失败'));

  useEffect(() => {
    setValue(initialValue(source, kind));
    setCopyName(controlName(path, kind, readOnly));
    setEditing(opensInEditor(draft, readOnly, kind));
    setShowOriginal(true);
    setConfirmedOverwrite(false);
    setError('');
  }, [source, path, kind, readOnly, draft]);

  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);

  useEffect(() => {
    if (saveAs || !editing || readOnly || accessReady) return;
    let active = true;
    fetch('/api/access', { credentials: 'same-origin' }).then(async response => {
      if (!response.ok) throw await responseError(response);
      return response.json() as Promise<{ mode?: AccessMode }>;
    }).then(result => {
      if (!active) return;
      setAccessMode(result.mode === 'auto' || result.mode === 'full' ? result.mode : 'ask');
      setAccessReady(true);
    }).catch(e => {
      if (!active) return;
      setAccessMode('ask');
      setAccessReady(true);
      setError(e instanceof Error ? t('Could not read save mode', '无法读取保存模式') + ' · ' + e.message : t('Could not read save mode', '无法读取保存模式。'));
    });
    return () => { active = false; };
  }, [editing, readOnly, accessReady, saveAs, t]);

  const onEdit = () => {
    if (readOnly) return;
    setError('');
    setEditing(true);
  };

<<<<<<< HEAD
  const [discarding, setDiscarding] = useState(false);
  const onDiscard = () => {
    setDiscarding(false);
=======
  const onDiscard = async () => {
    if (dirty && !(await confirmAction(t('Discard unsaved changes?', '放弃尚未保存的修改吗？'), t('Discard changes','放弃修改'), t('Keep editing','继续编辑')))) return;
>>>>>>> origin/main
    setValue(baseValue);
    setOfficePending(false);
    setError('');
    setEditing(false);
  };

  const saveInPlace = useCallback(async () => {
    if (readOnly || !editing || !dirty || saving || !accessReady) return;
    if (accessMode === 'ask' && !confirmedOverwrite) {
      if (!(await confirmAction(t(`Overwrite the original file “${path}”?`, `确定覆盖原文件“${path}”吗？`), t("Overwrite", "覆盖"), t("Cancel", "取消")))) return;
      setConfirmedOverwrite(true);
    }
    setSaving(true);
    setError('');
    try {
      const finalValue = kind === 'xlsx' || kind === 'docx' || kind === 'pptx'
        ? await (officeFlushRef.current?.() ?? Promise.resolve(asBytes(value)))
        : savedBytes(value, source);
      const headers: Record<string, string> = {
        'Content-Type': mimeFor(kind),
        'X-Original-SHA256': await sha256(source),
      };
      if (accessMode === 'ask') headers['X-Confirm-Write'] = 'yes';
      const query = new URLSearchParams({ workspace, path });
      const response = await fetch(`/api/file?${query.toString()}`, {
        method: 'PUT',
        credentials: 'same-origin',
        headers,
        body: fileData(finalValue, kind),
      });
      if (!response.ok) throw await responseError(response);
      setEditing(false);
      setConfirmedOverwrite(false);
      onInPlaceSaved();
    } catch (e) {
      setError(e instanceof Error ? t('Save failed', '保存失败') + ' · ' + e.message : t('Save failed', '文件保存失败。'));
    } finally {
      setSaving(false);
    }
  }, [readOnly, editing, dirty, saving, accessReady, accessMode, confirmedOverwrite, path, kind, source, workspace, value, onInPlaceSaved, t]);

  useEffect(() => {
    if (!dirty || !editing) return;
    const preventClose = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', preventClose);
    return () => window.removeEventListener('beforeunload', preventClose);
  }, [dirty, editing]);

  const saveCopy = useCallback(async () => {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      const finalValue = editing && (kind === 'xlsx' || kind === 'docx' || kind === 'pptx')
        ? await (officeFlushRef.current?.() ?? Promise.resolve(asBytes(value)))
        : editing ? savedBytes(value, source) : source;
      if (saveAs) {
        await saveAs(editing && dirty ? finalValue : source);
        return;
      }
      const { files } = await api.files(workspace);
      const desired = copyFilename(copyName, kind);
      const dot = desired.lastIndexOf('.');
      const fileStem = desired.slice(0, dot);
      const ext = desired.slice(dot);
      const occupied = new Set(files.map(file => file.toLowerCase()));
      let unique = desired;
      for (let number = 2; occupied.has(unique.toLowerCase()); number++) unique = `${fileStem}-${number}${ext}`;
      const result = await api.upload(workspace, new File([fileData(finalValue, kind)], unique, { type: mimeFor(kind) }));
<<<<<<< HEAD
=======
      copyDialog.current?.close();
>>>>>>> origin/main
      onSaved(result.path, true);
    } catch (e) {
      setError(e instanceof Error ? t('Could not save copy', '另存失败') + ' · ' + e.message : t('Could not save copy', '文件副本保存失败。'));
    } finally {
      setSaving(false);
    }
  }, [saving, workspace, copyName, kind, value, baseValue, editing, onSaved, t, saveAs, source, dirty]);

  useEffect(() => {
    if (!editing || readOnly) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (copyDialog.current?.open) return;
        void (saveAs ? saveCopy() : saveInPlace());
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editing, readOnly, saveAs, saveCopy, saveInPlace]);

  const requestCopy = () => {
    if (saveAs) return void saveCopy();
    setError('');
    setCopyName(controlName(path, kind, readOnly));
    copyDialog.current?.showModal();
    requestAnimationFrame(() => copyDialog.current?.querySelector('input')?.select());
  };

  const editorContent = () => {
    const update = (next: EditorValue) => setValue(next);
    if (textKind(kind)) return <WritingEditor documentId={documentId} value={typeof value === 'string' ? value : ''} path={path} onChange={text => update(text)}/>;
    if (kind === 'pdf') return <PdfEditor bytes={value instanceof Uint8Array ? value : source} onChange={bytes => update(bytes)}/>;
    return <OfficeDocumentEditor kind={kind as 'docx' | 'pptx' | 'xlsx'} bytes={value instanceof Uint8Array ? value : source} readOnly={false} saving={saving} onChange={bytes => update(bytes)} registerFlush={registerOfficeFlush} onPendingChange={setOfficePending} documentId={documentId}/>;
  };

  return <div className={`document-editor${saving ? ' is-saving' : ''}`}>
<<<<<<< HEAD
    {discarding && <DiscardDialog path={path} closing={false} cancel={() => setDiscarding(false)} discard={onDiscard}/>}
    <div className="document-editor-toolbar">
      <div className="document-editor-file">
        <div className="document-editor-file-main"><FileText size={15}/><span className="document-editor-name">{path}</span></div>
        {location && <div className="document-editor-location"><span>{t('Location', '位置')}</span><bdi title={location}>{location}</bdi></div>}
      </div>
      {!saveAs && <label className="document-copy-name"><span>{t('Copy name', '副本文件名')}</span><input data-testid="copy-name" aria-label={t('Copy name', '副本文件名')} value={copyName} onChange={event => setCopyName(event.target.value)}/></label>}
=======
    <div className="document-editor-toolbar file-viewer-header">
      <div className="document-editor-file file-name"><FileText size={17}/><span title={path}>{path}</span>{dirty && editing && <i data-testid="dirty-indicator">{t('Unsaved', '未保存')}</i>}</div>
>>>>>>> origin/main
      {!editing ? <div className="document-editor-actions">
        {!readOnly && <button data-testid="edit-document" className="document-button document-primary" type="button" onClick={onEdit}>{t('Edit', '编辑')}</button>}
        <button data-testid="save-copy" className="document-button" type="button" disabled={saving} onClick={requestCopy}><Save size={13}/>{saving ? t('Saving…', '保存中…') : saveAs ? t('Save As…', '另存为…') : t('Save a copy', '另存副本')}</button>
      </div> : <div className="document-editor-actions">
<<<<<<< HEAD
        {dirty && <span className="document-editor-unsaved" data-testid="dirty-indicator" role="status" aria-live="polite">{t('Unsaved', '未保存')}</span>}
        {!saveAs && <button data-testid="save-in-place" className="document-button document-primary" type="button" disabled={saving || !dirty || !accessReady} onClick={() => void saveInPlace()}><Check size={13}/>{saving ? t('Saving…', '保存中…') : t('Save', '保存')}</button>}
        <button data-testid="save-copy" className="document-button" type="button" disabled={saving} onClick={() => void saveCopy()}><Save size={13}/>{saving ? t('Saving…', '保存中…') : saveAs ? t('Save As…', '另存为…') : t('Save a copy', '另存副本')}</button>
        <button data-testid="discard-edit" className="document-button document-muted" type="button" disabled={saving} onClick={() => dirty ? setDiscarding(true) : onDiscard()}><X size={13}/>{t('Discard', '放弃')}</button>
=======
        {canCompare && <button type="button" className="document-button" aria-pressed={showOriginal} onClick={() => setShowOriginal(open => !open)}>
          {t('Original layout', '原始版式')}
        </button>}
        {!saveAs && <button data-testid="save-in-place" className="document-button document-primary" type="button" disabled={saving || !dirty || !accessReady} onClick={() => void saveInPlace()}><Check size={13}/>{saving ? t('Saving…', '保存中…') : t('Save', '保存')}</button>}
        <button data-testid="save-copy" className="document-button" type="button" disabled={saving} onClick={requestCopy}><Save size={13}/>{saving ? t('Saving…', '保存中…') : saveAs ? t('Save As…', '另存为…') : t('Save a copy', '另存副本')}</button>
        <button data-testid="discard-edit" className="document-button document-muted" type="button" disabled={saving} onClick={onDiscard}><Undo2 size={15}/>{t('Discard', '放弃')}</button>
>>>>>>> origin/main
      </div>}
      <button className="icon-button" type="button" disabled={saving} onClick={onClose} aria-label={t('Close preview', '关闭预览')}><X size={18}/></button>
    </div>
    {!saveAs && <dialog className="copy-dialog" ref={copyDialog} aria-labelledby="copy-title"
      onCancel={event => { if (saving) event.preventDefault(); }}>
      <form onSubmit={event => { event.preventDefault(); if (copyName.trim()) void saveCopy(); }}>
        <h2 id="copy-title">{t('Save a copy', '另存副本')}</h2>
        <label className="document-copy-name">
          <span>{t('Copy name', '副本文件名')}</span>
          <input data-testid="copy-name" required disabled={saving} value={copyName} onChange={event => setCopyName(event.target.value)}/>
        </label>
        <p>{t('The original stays unchanged. Duplicate names get a number.', '保留原文件。遇到重名时自动添加序号。')}</p>
        {error && <div className="document-editor-error" role="alert">{visibleError}</div>}
        <footer>
          <button type="button" className="document-button" disabled={saving} onClick={() => copyDialog.current?.close()}>{t('Cancel', '取消')}</button>
          <button type="submit" data-testid="confirm-copy" className="document-button document-primary" disabled={saving || !copyName.trim()}>{saving ? t('Saving…', '保存中…') : t('Save a copy', '另存副本')}</button>
        </footer>
      </form>
    </dialog>}
    {error && <div className="document-editor-error" role="alert"><AlertCircle size={14}/>{visibleError}</div>}
    <div className={canCompare && showOriginal ? 'document-editor-content comparing' : 'document-editor-content'}>
      {canCompare && showOriginal && <section className="original-layout">
        <header>{t('Original file · Edits appear on save', '原文件 · 保存后显示更改')}</header>
        <Suspense fallback={<div className="viewer-loading">{t('Opening preview…', '正在打开预览…')}</div>}>{viewer}</Suspense>
      </section>}
      {editing ? <Suspense key="editor" fallback={<div className="viewer-loading"><LoaderCircle className="spin"/> {t('Opening editor…', '正在打开编辑器…')}</div>}>{editorContent()}</Suspense> : viewer}
    </div>
  </div>;
}
