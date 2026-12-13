import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { ChevronLeft, ChevronRight, MousePointer2, PenLine, RotateCcw } from 'lucide-react';
import { PDFDocument } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import './pdf-editor.css';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

type PdfEditorProps = {
  bytes: Uint8Array;
  onChange: (updatedBytes: Uint8Array) => void;
};

const MAX_PAGE_SCALE = 1.5;
const LABEL_FONT = 'Arial, "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';

function sameBytes(left: Uint8Array, right: Uint8Array) {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function makeTextImage(text: string, color: string) {
  const probe = document.createElement('canvas');
  const probeContext = probe.getContext('2d');
  if (!probeContext) throw new Error('Canvas text is unavailable in this browser.');

  const fontSize = 22;
  const paddingX = 3;
  const paddingY = 3;
  probeContext.font = `600 ${fontSize}px ${LABEL_FONT}`;
  const metrics = probeContext.measureText(text);
  const cssWidth = Math.max(20, Math.ceil(metrics.width + paddingX * 2));
  const cssHeight = fontSize + paddingY * 2;
  const pixelRatio = 2;
  const canvas = document.createElement('canvas');
  canvas.width = cssWidth * pixelRatio;
  canvas.height = cssHeight * pixelRatio;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas text is unavailable in this browser.');
  context.scale(pixelRatio, pixelRatio);
  context.font = `600 ${fontSize}px ${LABEL_FONT}`;
  context.textBaseline = 'top';
  context.fillStyle = color;
  context.fillText(text, paddingX, paddingY);

  return { png: canvas.toDataURL('image/png'), cssWidth, cssHeight };
}

function dataUrlBytes(dataUrl: string) {
  const comma = dataUrl.indexOf(',');
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function PdfEditor({ bytes, onChange }: PdfEditorProps) {
  const [workingBytes, setWorkingBytes] = useState(() => bytes.slice());
  const workingBytesRef = useRef(workingBytes);
  const [documentProxy, setDocumentProxy] = useState<pdfjs.PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(0);
  const [fitWidth, setFitWidth] = useState(0);
  const [text, setText] = useState('');
  const [placementMode, setPlacementMode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const viewportRef = useRef<pdfjs.PageViewport>();
  const busyRef = useRef(false);

  useEffect(() => {
    if (sameBytes(bytes, workingBytesRef.current)) return;
    const next = bytes.slice();
    workingBytesRef.current = next;
    setWorkingBytes(next);
    setPage(1);
    setStatus('');
    setError('');
    setPlacementMode(false);
  }, [bytes]);

  useEffect(() => {
    let active = true;
    let loaded: pdfjs.PDFDocumentProxy | undefined;
    setDocumentProxy(undefined);
    setTotalPages(0);
    (async () => {
      try {
        loaded = await pdfjs.getDocument({ data: workingBytes.slice() }).promise;
        if (!active) {
          await loaded.destroy();
          return;
        }
        setDocumentProxy(loaded);
        setTotalPages(loaded.numPages);
        setPage(current => Math.min(Math.max(1, current), loaded!.numPages));
        setError('');
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : '无法打开这份 PDF');
      }
    })();
    return () => {
      active = false;
      void loaded?.destroy();
    };
  }, [workingBytes]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const measure = () => setFitWidth(host.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const proxy = documentProxy;
    const canvas = canvasRef.current;
    if (!proxy || !canvas || !fitWidth || totalPages === 0) return;
    let active = true;
    let renderTask: pdfjs.RenderTask | undefined;
    (async () => {
      try {
        const currentPage = await proxy.getPage(Math.min(Math.max(page, 1), totalPages));
        if (!active) return;
        const baseViewport = currentPage.getViewport({ scale: 1 });
        const scale = Math.min(MAX_PAGE_SCALE, Math.max(0.2, (fitWidth - 28) / baseViewport.width));
        const viewport = currentPage.getViewport({ scale });
        viewportRef.current = viewport;
        const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.ceil(viewport.width * pixelRatio);
        canvas.height = Math.ceil(viewport.height * pixelRatio);
        canvas.style.width = `${Math.ceil(viewport.width)}px`;
        canvas.style.height = `${Math.ceil(viewport.height)}px`;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Canvas rendering is unavailable.');
        renderTask = currentPage.render({
          canvasContext: context,
          viewport,
          transform: pixelRatio === 1 ? undefined : [pixelRatio, 0, 0, pixelRatio, 0, 0],
        });
        await renderTask.promise;
      } catch (cause) {
        if (active && !(cause instanceof Error && cause.name === 'RenderingCancelledException')) {
          setError(cause instanceof Error ? cause.message : '无法显示这一页');
        }
      }
    })();
    return () => {
      active = false;
      renderTask?.cancel();
    };
  }, [documentProxy, fitWidth, page, totalPages]);

  const goToPage = (next: number) => {
    setStatus('');
    setPage(Math.min(Math.max(next, 1), Math.max(totalPages, 1)));
  };

  const armPlacement = () => {
    if (!text.trim()) {
      setStatus('先输入要添加的文字');
      return;
    }
    setError('');
    setStatus('点击页面放置文字');
    setPlacementMode(true);
  };

  const placeText = useCallback(async (event: ReactMouseEvent<HTMLCanvasElement>) => {
    const value = text.trim();
    const viewport = viewportRef.current;
    const canvas = canvasRef.current;
    if (!placementMode || !value || !viewport || !canvas || busyRef.current) return;

    const bounds = canvas.getBoundingClientRect();
    const image = makeTextImage(value, '#2563eb');
    const scaleX = viewport.width / Math.max(bounds.width, 1);
    const scaleY = viewport.height / Math.max(bounds.height, 1);
    const pointX = Math.min(Math.max((event.clientX - bounds.left) * scaleX, 0), Math.max(0, viewport.width - image.cssWidth * scaleX));
    const pointY = Math.min(Math.max((event.clientY - bounds.top) * scaleY, 0), Math.max(0, viewport.height - image.cssHeight * scaleY));
    const drawWidth = image.cssWidth * scaleX / viewport.scale;
    const drawHeight = image.cssHeight * scaleY / viewport.scale;
    const [drawX, drawY] = viewport.convertToPdfPoint(pointX, pointY + image.cssHeight * scaleY);

    busyRef.current = true;
    setBusy(true);
    setError('');
    setStatus('正在写入 PDF…');
    try {
      const edited = await PDFDocument.load(workingBytes.slice());
      const targetPage = edited.getPage(Math.min(Math.max(page, 1), edited.getPageCount()) - 1);
      const embeddedImage = await edited.embedPng(dataUrlBytes(image.png));
      targetPage.drawImage(embeddedImage, {
        x: drawX,
        y: drawY,
        width: drawWidth,
        height: drawHeight,
      });
      const updated = await edited.save();
      const updatedBytes = new Uint8Array(updated);
      workingBytesRef.current = updatedBytes;
      setWorkingBytes(updatedBytes);
      setPlacementMode(false);
      setStatus(`已添加「${value}」· 第 ${page} 页`);
      onChange(updatedBytes);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '写入 PDF 失败');
      setStatus('请调整文字或重新尝试');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [onChange, page, placementMode, text, workingBytes]);

  const resetPlacement = () => {
    setPlacementMode(false);
    setStatus('已取消放置');
  };

  return <section className="pdf-editor" data-testid="pdf-editor" aria-label="PDF 文字标注">
    <div className="pdf-editor-toolbar">
      <div className="pdf-editor-title"><span className="pdf-editor-icon"><PenLine size={15}/></span><div><strong>添加文字</strong><small>点击页面放置 · 保存或另存副本</small></div></div>
      <div className="pdf-editor-pages" aria-label="PDF page navigation">
        <button type="button" onClick={() => goToPage(page - 1)} disabled={page <= 1 || busy} aria-label="上一页"><ChevronLeft size={16}/></button>
        <label><span className="sr-only">当前页</span><input aria-label="PDF page number" type="number" min={1} max={Math.max(totalPages, 1)} value={page} disabled={!totalPages || busy} onChange={event => {
          const next = Number.parseInt(event.target.value, 10);
          if (Number.isFinite(next)) goToPage(next);
        }}/></label>
        <span className="pdf-editor-page-total">/ {totalPages || '—'}</span>
        <button type="button" onClick={() => goToPage(page + 1)} disabled={page >= totalPages || busy} aria-label="下一页"><ChevronRight size={16}/></button>
      </div>
    </div>

    <div className="pdf-editor-controls">
      <label className="pdf-editor-input-wrap"><span>文字</span><input data-testid="pdf-editor-text" value={text} maxLength={160} placeholder="输入中文或 English" onChange={event => setText(event.target.value)} onKeyDown={event => {
        if (event.key === 'Enter') {
          event.preventDefault();
          armPlacement();
        }
      }} /></label>
      <button type="button" className={`pdf-editor-add${placementMode ? ' is-armed' : ''}`} data-testid="pdf-editor-add" onClick={placementMode ? resetPlacement : armPlacement} disabled={busy || !totalPages}>
        {placementMode ? <><RotateCcw size={14}/>取消</> : <><MousePointer2 size={14}/>放置文字</>}
      </button>
    </div>

    <div className="pdf-editor-status" aria-live="polite" role="status">{busy ? '正在更新 PDF…' : status || '文字会直接写入所选页面'}</div>

    <div className="pdf-editor-stage" ref={hostRef}>
      {error ? <div className="pdf-editor-error" role="alert">{error}</div>
        : !documentProxy || !fitWidth ? <div className="pdf-editor-loading">正在打开 PDF…</div>
        : <div className={`pdf-editor-page-frame${placementMode ? ' is-placement-mode' : ''}`}>
          <canvas ref={canvasRef} data-testid="pdf-editor-page" aria-label={`PDF 第 ${page} 页${placementMode ? '，点击此处添加文字' : ''}`} onClick={placeText}/>
          {placementMode && <div className="pdf-editor-cursor-hint" aria-hidden="true">点击页面放置「{text.trim()}」</div>}
        </div>}
    </div>
    <div className="pdf-editor-footer"><span>当前页 {page} / {totalPages || '—'}</span><span>适合宽度</span></div>
  </section>;
}

export default PdfEditor;
