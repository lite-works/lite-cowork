import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, Check, FileText, LoaderCircle, Save, X } from 'lucide-react';
import { api } from '../api';
import { useEditorText } from './language';
import { DiscardDialog } from './DiscardDialog';
import { DevMcpOperation, respondDevMcpOperation } from '../devMcp';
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
  const fallback = `${stem(baseName(input))}-${readOnly ? 'copy' : 'edited'}.${kind}`;
  return fallback;
}

export function DocumentEditor({
  onClose,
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
  onDirtyChange,
  documentId,
  debugMCP = false,
}: {
  onClose?: () => void;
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
  onDirtyChange?: (dirty: boolean) => void;
  documentId?: string;
  debugMCP?: boolean;
}) {
  const t = useEditorText();
  const [editing, setEditing] = useState(draft);
  const baseValue = useMemo(() => initialValue(source, kind), [source, kind]);
  const [value, setValue] = useState<EditorValue>(() => initialValue(source, kind));
  const [copyName, setCopyName] = useState(() => controlName(path, kind, readOnly));
  const [accessMode, setAccessMode] = useState<AccessMode>('ask');
  const [accessReady, setAccessReady] = useState(false);
  const [confirmedOverwrite, setConfirmedOverwrite] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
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
    setEditing(draft);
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

  const [discarding, setDiscarding] = useState(false);
  const onDiscard = () => {
    setDiscarding(false);
    setValue(baseValue);
    setOfficePending(false);
    setError('');
    setEditing(false);
    onClose?.();
  };

  const saveInPlace = useCallback(async () => {
    if (readOnly || !editing || !dirty || saving || !accessReady) return;
    if (accessMode === 'ask' && !confirmedOverwrite) {
      if (!window.confirm(t(`Overwrite the original file “${path}”?`, `确定覆盖原文件“${path}”吗？`))) return;
      setConfirmedOverwrite(true);
    }
    setSaving(true);
    setError('');
    try {
      const finalValue = kind === 'pdf' || kind === 'xlsx' || kind === 'docx' || kind === 'pptx'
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

  const saveCopy = useCallback(async (requestedName?: string): Promise<{ok:boolean;path?:string;error?:string}> => {
    if (saving) return {ok:false,error:'save is already in progress'};
    setSaving(true);
    setError('');
    try {
      const finalValue = editing && (kind === 'pdf' || kind === 'xlsx' || kind === 'docx' || kind === 'pptx')
        ? await (officeFlushRef.current?.() ?? Promise.resolve(asBytes(value)))
        : editing ? savedBytes(value, source) : source;
      if (saveAs) {
        await saveAs(editing && dirty ? finalValue : source);
        return {ok:true};
      }
      const { files } = await api.files(workspace);
      const desired = copyFilename(requestedName ?? copyName, kind);
      const dot = desired.lastIndexOf('.');
      const fileStem = desired.slice(0, dot);
      const ext = desired.slice(dot);
      const occupied = new Set(files.map(file => file.toLowerCase()));
      let unique = desired;
      for (let number = 2; occupied.has(unique.toLowerCase()); number++) unique = `${fileStem}-${number}${ext}`;
      const result = await api.upload(workspace, new File([fileData(finalValue, kind)], unique, { type: mimeFor(kind) }));
      onSaved(result.path, true);
      return {ok:true,path:result.path};
    } catch (e) {
      const message = e instanceof Error ? t('Could not save copy', '另存失败') + ' · ' + e.message : t('Could not save copy', '文件副本保存失败。');
      setError(message);
      return {ok:false,error:message};
    } finally {
      setSaving(false);
    }
  }, [saving, workspace, copyName, kind, value, baseValue, editing, onSaved, t, saveAs, source, dirty]);

  useEffect(() => {
    if (!debugMCP) return;
    const receive = (event: Event) => {
      const operation = (event as CustomEvent<DevMcpOperation>).detail;
      if (!operation || operation.path !== path) return;
      const respond = (result: {ok:boolean;error?:string;path?:string;dialog?:string|null}) =>
        respondDevMcpOperation({id:operation.id,...result});
      if (operation.action === 'start_edit') {
        if (readOnly) return respond({ok:false,error:'this document is read-only'});
        if (!editing) onEdit();
        requestAnimationFrame(() => respond({ok:true}));
      } else if (operation.action === 'save_copy') {
        void saveCopy(operation.name).then(respond);
      } else if (operation.action === 'discard') {
        if (!editing) return respond({ok:false,error:'the document is not being edited'});
        setDiscarding(true);
        requestAnimationFrame(() => respond({ok:true,dialog:'discard'}));
      } else if (operation.action === 'resolve_discard') {
        if (!discarding || !operation.choice) return respond({ok:false,error:'no discard dialog is open'});
        if (operation.choice === 'confirm') onDiscard();
        else setDiscarding(false);
        requestAnimationFrame(() => respond({ok:true,dialog:null}));
      }
    };
    window.addEventListener('lile-dev-mcp-operation', receive);
    const root = document.querySelector<HTMLElement>('[data-testid="document-editor"]');
    root?.setAttribute('data-dev-mcp-ready', 'true');
    return () => {
      window.removeEventListener('lile-dev-mcp-operation', receive);
      root?.removeAttribute('data-dev-mcp-ready');
    };
  }, [debugMCP,path,readOnly,editing,discarding,saveCopy,onEdit,onDiscard]);

  useEffect(() => {
    if (!editing || readOnly) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void (saveAs || kind === 'pdf' ? saveCopy() : saveInPlace());
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editing, readOnly, saveAs, saveCopy, saveInPlace]);

  const editorContent = () => {
    const update = (next: EditorValue) => setValue(next);
    if (textKind(kind)) return <WritingEditor documentId={documentId} value={typeof value === 'string' ? value : ''} path={path} onChange={text => update(text)}/>;
    if (kind === 'pdf') return <PdfEditor registerFlush={registerOfficeFlush} onPendingChange={setOfficePending} bytes={value instanceof Uint8Array ? value : source} onChange={bytes => update(bytes)}/>;
    return <OfficeDocumentEditor debugMCP={debugMCP} documentPath={path} kind={kind as 'docx' | 'pptx' | 'xlsx'} bytes={value instanceof Uint8Array ? value : source} readOnly={false} saving={saving} onChange={bytes => update(bytes)} registerFlush={registerOfficeFlush} onPendingChange={setOfficePending} documentId={documentId}/>;
  };

  return <div data-testid="document-editor" className={`document-editor${saving ? ' is-saving' : ''}`}>
    {discarding && <DiscardDialog path={path} closing={false} cancel={() => setDiscarding(false)} discard={onDiscard}/>}
    <div className="document-editor-toolbar">
      <div className="document-editor-file">
        <div className="document-editor-file-main"><FileText size={15}/><span className="document-editor-name">{path}</span></div>
        {location && <div className="document-editor-location"><span>{t('Location', '位置')}</span><bdi title={location}>{location}</bdi></div>}
      </div>
      {!saveAs && <label className="document-copy-name"><span>{t('Copy name', '副本文件名')}</span><input data-testid="copy-name" aria-label={t('Copy name', '副本文件名')} value={copyName} onChange={event => setCopyName(event.target.value)}/></label>}
      {!editing ? <div className="document-editor-actions">
        {!readOnly && <button data-testid="edit-document" className="document-button document-primary" type="button" onClick={onEdit}>{t('Edit', '编辑')}</button>}
        <button data-testid="save-copy" className="document-button" type="button" disabled={saving} onClick={() => void saveCopy()}><Save size={13}/>{saving ? t('Saving…', '保存中…') : saveAs ? t('Save As…', '另存为…') : t('Save a copy', '另存副本')}</button>
      </div> : <div className="document-editor-actions">
        {dirty && <span className="document-editor-unsaved" data-testid="dirty-indicator" role="status" aria-live="polite">{t('Unsaved', '未保存')}</span>}
        {!saveAs && kind !== 'pdf' && <button data-testid="save-in-place"  className="document-button document-primary" type="button" disabled={saving || !dirty || !accessReady} onClick={() => void saveInPlace()}><Check size={13}/>{saving ? t('Saving…', '保存中…') : t('Save', '保存')}</button>}
        <button data-testid="save-copy" className="document-button" type="button" disabled={saving} onClick={() => void saveCopy()}><Save size={13}/>{saving ? t('Saving…', '保存中…') : saveAs ? t('Save As…', '另存为…') : t('Save a copy', '另存副本')}</button>
        <button data-testid="discard-edit" className="document-button document-muted" type="button" disabled={saving} onClick={() => dirty ? setDiscarding(true) : onDiscard()}><X size={13}/>{t('Discard', '放弃')}</button>
      </div>}
    </div>
    {error && <div className="document-editor-error" role="alert"><AlertCircle size={14}/>{visibleError}</div>}
    <div className="document-editor-content">
      {editing ? <Suspense fallback={<div className="viewer-loading"><LoaderCircle className="spin"/> {t('Opening editor…', '正在打开编辑器…')}</div>}>{editorContent()}</Suspense> : viewer}
    </div>
  </div>;
}
