import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, FileCode2, LoaderCircle } from 'lucide-react';
import { api } from '../api';
import { standalone, type NativeDocument } from '../standalone';
import { DocumentEditor } from './DocumentEditor';
import { DiscardDialog } from './DiscardDialog';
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
const LEGACY_OFFICE = new Set(['doc', 'dot', 'xls', 'xlsb', 'ppt', 'pps', 'docm', 'dotm', 'xlsm', 'xltm', 'pptm', 'ppsm', 'odt', 'ods', 'odp']);
const BINARY_EXTENSIONS = new Set(['pdf', 'docx', 'pptx', 'xlsx', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']);

function extensionOf(path: string) {
  const name = path.split(/[\\/]/).pop() || '';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : 'txt';
}

function decode(bytes: Uint8Array) {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

export function FileViewer({ nativeDocument, location, onNativeSaved, workspace, path, task, onClose, onSaved, onDirtyChange, debugMCP = false }: { nativeDocument?: NativeDocument; location?: string; onNativeSaved?: (document: NativeDocument) => void; workspace: string; path: string; task?: string; onClose: () => void; onSaved?: (path: string, useWorkspaceFile: boolean) => void; onDirtyChange?: (dirty: boolean) => void; debugMCP?: boolean }) {
  const t = useEditorText();
  const [payload, setPayload] = useState<Uint8Array | null>(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [baseline, setBaseline] = useState<string | null | undefined>(undefined);
  const [baselineState, setBaselineState] = useState<LoadState>('ready');
  const ext = extensionOf(path);
  const isBinary = BINARY_EXTENSIONS.has(ext) || LEGACY_OFFICE.has(ext);
  const isMarkdown = ext === 'md' || ext === 'markdown';
  const isCSV = ext === 'csv';
  const isImage = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext);
  const text = useMemo(() => payload && !isBinary ? decode(payload) : '', [payload, isBinary]);

  useEffect(() => {
    let active = true;
    setPayload(null);
    setError('');
    async function load() {
      if (LEGACY_OFFICE.has(ext)) throw new Error(t(
        'This format needs its original Office application. Open a converted DOCX, XLSX or PPTX copy here.',
        '此格式需要原办公软件。请转换为 DOCX、XLSX 或 PPTX 副本后再打开。'));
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
      if (!isBinary) {
        try {
          if (new TextDecoder('utf-8', { fatal: true }).decode(bytes).includes('\0')) throw new Error();
        } catch {
          throw new Error(t('This file is not UTF-8 text. Convert a copy to UTF-8 to edit it.', '这不是 UTF-8 文本。请转换副本为 UTF-8 后编辑。'));
        }
      }
      if (active) setPayload(bytes);
    }
    void load().catch(e => {
      if (active) setError(e instanceof Error ? e.message : t('Unable to open file', '无法打开文件'));
    });
    return () => { active = false; };
  }, [workspace, path, task, reload, nativeDocument, ext]);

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
  const [closing, setClosing] = useState(false);
  const close = useCallback(() => {
    setClosing(false);
    setDirty(false);
    onDirtyChange?.(false);
    onClose();
  }, [onClose, onDirtyChange]);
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
  return <section className="file-viewer">
    <header className="file-viewer-header"><div className="file-name"><FileCode2 size={16}/><span title={path}>{path}</span></div><button className="icon-button" onClick={() => dirty ? setClosing(true) : close()} aria-label={t('Close preview', '关闭预览')}>×</button></header>
    {closing && <DiscardDialog path={path} closing cancel={() => setClosing(false)} discard={close}/>}
    {error ? <div className="viewer-error"><AlertCircle size={16}/>{error}</div>
      : payload === null ? <div className="viewer-loading"><LoaderCircle className="spin"/> {t('Loading preview…', '正在加载预览…')}</div>
      : showBaselineLoading ? <div className="viewer-loading"><LoaderCircle className="spin"/> {t('Loading original version…', '正在加载原始版本…')}</div>
      : <div className="viewer-scroll">
        {baselineState === 'error' && <div className="viewer-error" role="status">{t('The original version could not be loaded. Showing the staged file without a diff.', '无法加载原始版本。当前显示暂存文件，不提供差异对比。')}</div>}
        <Suspense fallback={<div className="viewer-loading"><LoaderCircle className="spin"/> {t('Opening viewer…', '正在打开查看器…')}</div>}>
          {editableKind ? <DocumentEditor debugMCP={debugMCP} documentId={nativeDocument?.documentId} draft={nativeDocument?.documentId === ''} saveAs={nativeDocument ? saveNative : undefined} workspace={workspace} path={path} location={location} kind={ext} source={bytes} readOnly={Boolean(task)} onSaved={savedCopy} onInPlaceSaved={savedInPlace} onDirtyChange={changed} viewer={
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
