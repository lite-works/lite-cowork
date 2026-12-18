import { confirmAction } from "../confirmAction";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, FileCode2, LoaderCircle } from 'lucide-react';
import { api } from '../api';
import { standalone, type NativeDocument } from '../standalone';
import { DocumentEditor } from './DocumentEditor';
import { useEditorText } from './language';
import './viewers.css';

const CSVViewer = lazy(() => import('./CSVViewer').then(m => ({ default: m.CSVViewer })));
const PDFViewer = lazy(() => import('./PDFViewer').then(m => ({ default: m.PDFViewer })));
const OfficeViewer = lazy(() => import('./OfficeViewer').then(m => ({ default: m.OfficeViewer })));
const MarkdownViewer = lazy(() => import('./MarkdownViewer').then(m => ({ default: m.MarkdownViewer })));
const TextViewer = lazy(() => import('./TextViewer').then(m => ({ default: m.TextViewer })));
const ImageViewer = lazy(() => import('./ImageViewer').then(m => ({ default: m.ImageViewer })));
const OfficeDocumentEditor = lazy(() => import('./OfficeEditor').then(m => ({ default: m.OfficeDocumentEditor })));

type LoadState = 'loading' | 'ready' | 'error';
const BINARY_EXTENSIONS = new Set(['pdf', 'docx', 'pptx', 'xlsx', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']);

function extensionOf(path: string) {
  const name = path.split(/[\\/]/).pop() || '';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : 'txt';
}

function decode(bytes: Uint8Array) {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

export function FileViewer({ nativeDocument, onNativeSaved, workspace, path, task, onClose, onSaved, onDirtyChange }: { nativeDocument?: NativeDocument; onNativeSaved?: (document: NativeDocument) => void; workspace: string; path: string; task?: string; onClose: () => void; onSaved?: (path: string, useWorkspaceFile: boolean) => void; onDirtyChange?: (dirty: boolean) => void }) {
  const t = useEditorText();
  const [payload, setPayload] = useState<Uint8Array | null>(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [baseline, setBaseline] = useState<string | null | undefined>(undefined);
  const [baselineState, setBaselineState] = useState<LoadState>('ready');
  const ext = extensionOf(path);
  const isLegacyOffice = ext === 'xls';
  const isBinary = BINARY_EXTENSIONS.has(ext) || isLegacyOffice;
  const isMarkdown = ext === 'md' || ext === 'markdown';
  const isCSV = ext === 'csv';
  const isImage = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext);
  const text = useMemo(() => payload ? decode(payload) : '', [payload]);

  useEffect(() => {
    let active = true;
    setPayload(null);
    setError('');
    async function load() {
      if (isLegacyOffice) throw new Error(t(
        'Legacy XLS files need the original Office application. Convert a copy to XLSX before previewing or editing here.',
        '旧版 XLS 文件需要使用原办公软件。请先将副本转换为 XLSX，再在此预览或编辑。'));
      const bytes = nativeDocument
        ? Uint8Array.from(atob(nativeDocument.content), c => c.charCodeAt(0))
        : (await api.file(workspace, path, task)).bytes;
      if (ext === 'docx' || ext === 'xlsx' || ext === 'pptx') {
        const { inspectOffice } = await import('./officeSafety');
        const result = await inspectOffice(bytes, ext);
        if (result !== 'editable') throw new Error({
          protected: t('Protected or signed file. Use the original Office application.', '文件已受保护或带签名，请使用原办公软件。'),
          oversized: t('This document exceeds safe preview limits.', '文件超过安全预览限制。'),
          unsupported: t('Unsupported Office content. Open it in the original application.', '文件包含不支持的内容，请使用原办公软件。'),
          invalid: t('This document is damaged or encrypted. The original is unchanged.', '文件已损坏或加密，原件未更改。'),
        }[result]);
      }
      if (active) setPayload(bytes);
    }
    void load().catch(e => {
      if (active) setError(e instanceof Error ? e.message : t('Unable to open file', '无法打开文件'));
    });
    return () => { active = false; };
  }, [workspace, path, task, reload, nativeDocument, ext, t]);

  useEffect(() => {
    let active = true;
    setBaseline(undefined);
    if (!task || isBinary) {
      setBaselineState('ready');
      return;
    }
    setBaselineState('loading');
    api.file(workspace, path, task, true).then(body => {
      if (!active) return;
      setBaseline(decode(body.bytes));
      setBaselineState('ready');
    }).catch(e => {
      if (!active) return;
      // A 404 means the task created a new file, so show the staged text as a new file.
      const message = e instanceof Error ? e.message : '';
      if (/\b404\b|not found/i.test(message)) {
        setBaseline(null);
        setBaselineState('ready');
      } else {
        setBaselineState('error');
      }
    });
    return () => { active = false; };
  }, [workspace, path, task, isBinary]);

  const bytes = payload || new Uint8Array();
  const showBaselineLoading = Boolean(task && !isBinary && baselineState === 'loading');
  const editableKind = ['docx', 'pptx', 'xlsx', 'pdf', 'csv', 'md', 'markdown'].includes(ext) || !isBinary;
  const close = useCallback(async () => {
    if (dirty && !(await confirmAction(t('Discard your unsaved changes?', '放弃尚未保存的修改吗？'), t('Discard changes','放弃修改'), t('Keep editing','继续编辑')))) return;
    setDirty(false);
    onDirtyChange?.(false);
    onClose();
  }, [dirty, onClose, onDirtyChange]);
  const savedInPlace = useCallback(() => {
    setDirty(false);
    onDirtyChange?.(false);
    setPayload(null);
    setError('');
    setReload(value => value + 1);
  }, [onDirtyChange]);
  const savedCopy = useCallback((savedPath: string, useWorkspaceFile: boolean) => {
    setDirty(false);
    onDirtyChange?.(false);
    onSaved?.(savedPath, useWorkspaceFile);
  }, [onSaved, onDirtyChange]);
  const saveNative = useCallback(async (bytes: Uint8Array) => {
    if (!nativeDocument || !onNativeSaved) return;
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    const content = btoa(binary);
    const result = await standalone.saveAs({
      documentId: nativeDocument.documentId || undefined, name: nativeDocument.name, content,
    });
    if ('cancelled' in result) return;
    setDirty(false);
    onDirtyChange?.(false);
    onNativeSaved({ ...nativeDocument, ...result, content });
  }, [nativeDocument, onNativeSaved, onDirtyChange]);
  const changed = useCallback((value: boolean) => {
    setDirty(value);
    onDirtyChange?.(value);
  }, [onDirtyChange]);
  useEffect(() => {
    if (!dirty) return;
    let approved: HTMLElement | null = null;
    const guardFileNavigation = async (event: MouseEvent) => {
      const target = event.target instanceof Element
        ? event.target.closest<HTMLElement>('.workspace-file-leaf, .artifact-drawer .file-row') : null;
      if (!target || approved === target) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const discard = await confirmAction(t('Discard your unsaved changes?', '放弃尚未保存的修改吗？'),
        t('Discard changes','放弃修改'), t('Keep editing','继续编辑'));
      if (!discard || !target.isConnected) return;
      approved = target;
      setDirty(false);
      onDirtyChange?.(false);
      target.click();
      approved = null;
    };
    document.addEventListener('click', guardFileNavigation, true);
    return () => document.removeEventListener('click', guardFileNavigation, true);
  }, [dirty, onDirtyChange]);
  return <section className="file-viewer">
    {(!editableKind || error || payload === null || showBaselineLoading) && <header className="file-viewer-header"><div className="file-name"><FileCode2 size={16}/><span title={path}>{path}</span></div><button className="icon-button" onClick={close} aria-label={t('Close preview', '关闭预览')}>×</button></header>}
    {error ? <div className="viewer-error" role="alert"><AlertCircle size={16}/>{error}</div>
      : payload === null ? <div className="viewer-loading"><LoaderCircle className="spin"/> {t('Loading preview…', '正在加载预览…')}</div>
      : showBaselineLoading ? <div className="viewer-loading"><LoaderCircle className="spin"/> {t('Loading original version…', '正在加载原始版本…')}</div>
      : <div className="viewer-scroll">
        {baselineState === 'error' && <div className="viewer-error" role="status">{t('The original version could not be loaded. Showing the staged file without a diff.', '无法加载原始版本。当前显示暂存文件，不提供差异对比。')}</div>}
        <Suspense fallback={<>{editableKind && <header className="file-viewer-header"><div className="file-name"><FileCode2 size={16}/><span title={path}>{path}</span></div><button className="icon-button" onClick={close} aria-label={t('Close preview', '关闭预览')}>×</button></header>}<div className="viewer-loading"><LoaderCircle className="spin"/> {t('Opening viewer…', '正在打开查看器…')}</div></>}>
          {editableKind ? <DocumentEditor onClose={close} documentId={nativeDocument?.documentId} draft={nativeDocument?.documentId === ''} saveAs={nativeDocument ? saveNative : undefined} workspace={workspace} path={path} kind={ext} source={bytes} readOnly={Boolean(task)} onSaved={savedCopy} onInPlaceSaved={savedInPlace} onDirtyChange={changed} viewer={
            isCSV ? <div className="file-preview-stack"><CSVViewer content={text}/>{task && <TextViewer content={text} baseline={baseline} path={path}/>}</div>
              : ext === 'pdf' ? <PDFViewer bytes={bytes}/>
              : ext === 'docx' || ext === 'pptx' ? <OfficeViewer bytes={bytes} kind={ext}/>
              : ext === 'xlsx' ? <OfficeDocumentEditor documentId={nativeDocument?.documentId} kind="xlsx" bytes={bytes} readOnly onChange={() => {}}/>
              : isMarkdown ? <MarkdownViewer content={text} path={path} baseline={baseline} workspace={workspace} task={task}/>
              : isImage ? <ImageViewer bytes={bytes} path={path} kind={ext}/>
              : <TextViewer content={text} baseline={baseline} path={path}/>
          }/> : <>
            {isImage ? <ImageViewer bytes={bytes} path={path} kind={ext}/> : <pre className="plain-file">{text || (isBinary ? t('Unable to read this file.', '无法读取此文件。') : t('This file is empty.', '此文件为空。'))}</pre>}
          </>}
        </Suspense>
      </div>}
  </section>;
}
