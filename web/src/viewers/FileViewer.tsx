import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { AlertCircle, FileCode2, LoaderCircle } from 'lucide-react';
import { api } from '../api';
import './viewers.css';

const CSVViewer = lazy(() => import('./CSVViewer').then(m => ({ default: m.CSVViewer })));
const PDFViewer = lazy(() => import('./PDFViewer').then(m => ({ default: m.PDFViewer })));
const OfficeViewer = lazy(() => import('./OfficeViewer').then(m => ({ default: m.OfficeViewer })));
const MarkdownViewer = lazy(() => import('./MarkdownViewer').then(m => ({ default: m.MarkdownViewer })));
const TextViewer = lazy(() => import('./TextViewer').then(m => ({ default: m.TextViewer })));
const ImageViewer = lazy(() => import('./ImageViewer').then(m => ({ default: m.ImageViewer })));

type LoadState = 'loading' | 'ready' | 'error';
const BINARY_EXTENSIONS = new Set(['pdf', 'docx', 'pptx', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']);

function extensionOf(path: string) {
  return path.split('.').pop()?.toLowerCase() || '';
}

function decode(bytes: Uint8Array) {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

export function FileViewer({ workspace, path, task, onClose }: { workspace: string; path: string; task?: string; onClose: () => void }) {
  const [payload, setPayload] = useState<Uint8Array | null>(null);
  const [error, setError] = useState('');
  const [baseline, setBaseline] = useState<string | null | undefined>(undefined);
  const [baselineState, setBaselineState] = useState<LoadState>('ready');
  const ext = extensionOf(path);
  const isBinary = BINARY_EXTENSIONS.has(ext);
  const isMarkdown = ext === 'md' || ext === 'markdown';
  const isCSV = ext === 'csv';
  const isImage = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext);
  const text = useMemo(() => payload ? decode(payload) : '', [payload]);

  useEffect(() => {
    let active = true;
    setPayload(null);
    setError('');
    api.file(workspace, path, task).then(body => {
      if (active) setPayload(body.bytes);
    }).catch(e => {
      if (active) setError(e instanceof Error ? e.message : 'Unable to open file');
    });
    return () => { active = false; };
  }, [workspace, path, task]);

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
  return <section className="file-viewer">
    <header className="file-viewer-header"><div className="file-name"><FileCode2 size={16}/><span title={path}>{path}</span></div><button className="icon-button" onClick={onClose} aria-label="Close preview">×</button></header>
    {error ? <div className="viewer-error"><AlertCircle size={16}/>{error}</div>
      : payload === null ? <div className="viewer-loading"><LoaderCircle className="spin"/> Loading preview…</div>
      : showBaselineLoading ? <div className="viewer-loading"><LoaderCircle className="spin"/> Loading original version…</div>
      : <div className="viewer-scroll">
        {baselineState === 'error' && <div className="viewer-error" role="status">The original version could not be loaded. Showing the staged file without a diff.</div>}
        <Suspense fallback={<div className="viewer-loading"><LoaderCircle className="spin"/> Opening viewer…</div>}>
          {isCSV ? <div className="file-preview-stack"><CSVViewer content={text}/>{task && <TextViewer content={text} baseline={baseline} path={path}/>}</div>
            : ext === 'pdf' ? <PDFViewer bytes={bytes}/>
            : ext === 'docx' || ext === 'pptx' ? <OfficeViewer bytes={bytes} kind={ext}/>
            : isMarkdown ? <MarkdownViewer content={text} path={path} baseline={baseline} workspace={workspace} task={task}/>
            : isImage ? <ImageViewer bytes={bytes} path={path} kind={ext}/>
            : <TextViewer content={text} baseline={baseline} path={path}/>}
        </Suspense>
      </div>}
  </section>;
}
