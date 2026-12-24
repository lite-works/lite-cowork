import { useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { ChevronLeft, ChevronRight, MousePointer2, RotateCcw, Search, ZoomIn, ZoomOut } from 'lucide-react';
import { Field, Signature, SignaturePad, placeInk, exportPdf, type Ink, type Widget, type Stamp, type Changes } from './PdfFill';
import { PenLine } from 'lucide-react';
import { PDFDocument, degrees } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { withLocalPdfCMaps } from '../pdfjsConfig';
import { useEditorText } from './language';
import './pdf-editor.css';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

type PdfEditorProps = {
  registerFlush: (flush:()=>Promise<Uint8Array>)=>void;
  onPendingChange: (pending:boolean)=>void;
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

function knownPdfError(error: string, t: ReturnType<typeof useEditorText>) {
  const translations: Record<string, [string, string]> = {
    'Canvas text is unavailable in this browser.': ['Canvas text is unavailable in this browser.', '此浏览器无法使用 Canvas 文本功能。'],
    'Canvas rendering is unavailable.': ['Canvas rendering is unavailable.', '此浏览器无法使用 Canvas 渲染功能。'],
    'Invalid PDF structure.': ['This PDF appears damaged. Discard edits and open another copy.', '此 PDF 可能已损坏。请放弃编辑并打开其他副本。'],
    '无法打开这份 PDF': ['Could not open this PDF.', '无法打开这份 PDF'],
    '无法显示这一页': ['Could not display this page.', '无法显示这一页'],
    '写入 PDF 失败': ['Could not write to the PDF.', '写入 PDF 失败'],
  };
  const pair = translations[error];
  return pair ? t(pair[0], pair[1]) : error;
}

function localizedPdfStatus(status: string, t: ReturnType<typeof useEditorText>) {
  const known: Record<string, [string, string]> = {
    '先输入要添加的文字': ['Enter text to add first', '先输入要添加的文字'],
    '点击页面放置文字': ['Click the page to place the text', '点击页面放置文字'],
    '正在写入 PDF…': ['Writing to PDF…', '正在写入 PDF…'],
    '请调整文字或重新尝试': ['Adjust the text or try again', '请调整文字或重新尝试'],
    '已取消放置': ['Placement cancelled', '已取消放置'],
  };
  if (known[status]) return t(...known[status]);
  const added = /^已添加「(.*)」· 第 (\d+) 页$/.exec(status);
  return added ? t(`Added “${added[1]}” · Page ${added[2]}`, `已添加「${added[1]}」· 第 ${added[2]} 页`) : status;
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

export function PdfEditor({ bytes, onChange, registerFlush, onPendingChange }: PdfEditorProps) {
  const t = useEditorText();
  const [workingBytes, setWorkingBytes] = useState(() => bytes.slice());
  const workingBytesRef = useRef(workingBytes);
  const [documentProxy, setDocumentProxy] = useState<pdfjs.PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(0);
  const [fitWidth, setFitWidth] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [searchText, setSearchText] = useState('');
  const [searchRun, setSearchRun] = useState(0);
  const [searchQuery, setSearchQuery] = useState('');
  const [matches, setMatches] = useState<number[]>([]);
  const [matchIndex, setMatchIndex] = useState(0);
  const [searching, setSearching] = useState(false);
  const [searchStatus, setSearchStatus] = useState('');
  const [text, setText] = useState('');
  const [placementMode, setPlacementMode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const viewportRef = useRef<pdfjs.PageViewport>();
  const [pad, setPad] = useState(false);
  const [ink, setInk] = useState<Ink>();
  const [stamps, setStamps] = useState<Stamp[]>([]);
  const [changes, setChanges] = useState<Changes>(new Map());
  const [surface, setSurface] = useState<{viewport:pdfjs.PageViewport; fields:Widget[]}>();
  useEffect(() => {
    onPendingChange(!!(changes.size || stamps.length));
    registerFlush(async () => {
      if (busy || !documentProxy || ink || pad) throw new Error(t('Finish placing your edits first.', '请先完成放置。'));
      return exportPdf(documentProxy, workingBytes, changes, stamps);
    });
  }, [changes, stamps, documentProxy, workingBytes, busy, ink, pad, registerFlush, onPendingChange, t]);
  const busyRef = useRef(false);

  useEffect(() => {
    if (sameBytes(bytes, workingBytesRef.current)) return;
    const next = bytes.slice();
    workingBytesRef.current = next;
    setWorkingBytes(next);
    setChanges(new Map()); setStamps([]); setInk(undefined);
    setPage(1);
    setZoom(1);
    setSearchText('');
    setSearchQuery('');
    setMatches([]);
    setSearchStatus('');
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
        loaded = await pdfjs.getDocument(withLocalPdfCMaps({ data: workingBytes.slice() })).promise;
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
    setSurface(undefined);
    const canvas = canvasRef.current;
    if (!proxy || !canvas || !fitWidth || totalPages === 0) return;
    let active = true;
    let renderTask: pdfjs.RenderTask | undefined;
    (async () => {
      try {
        const currentPage = await proxy.getPage(Math.min(Math.max(page, 1), totalPages));
        if (!active) return;
        const baseViewport = currentPage.getViewport({ scale: 1 });
        const scale = Math.min(MAX_PAGE_SCALE * zoom, Math.max(0.2, ((fitWidth - 28) / baseViewport.width) * zoom));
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
        const fields = (await currentPage.getAnnotations()).filter(f => f.subtype === 'Widget');
        if (active) setSurface({viewport, fields});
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
  }, [documentProxy, fitWidth, page, totalPages, zoom]);

  useEffect(() => {
    const proxy = documentProxy;
    const query = searchQuery.trim().toLocaleLowerCase();
    if (!proxy || !query) return;
    let active = true;
    setSearching(true);
    setSearchStatus('searching');
    setMatches([]);
    (async () => {
      try {
        const found: number[] = [];
        for (let number = 1; number <= proxy.numPages; number++) {
          const current = await proxy.getPage(number);
          const content = await current.getTextContent();
          const text = content.items.map(item => 'str' in item ? item.str : '').join(' ').toLocaleLowerCase();
          if (text.includes(query)) found.push(number);
          if (!active) return;
        }
        if (!active) return;
        setMatches(found);
        setMatchIndex(0);
        setSearching(false);
        setSearchStatus(found.length ? `pages:${found.length}` : 'no-matches');
        if (found.length) goToPage(found[0]);
      } catch (cause) {
        if (!active) return;
        setSearching(false);
        setSearchStatus(cause instanceof Error ? cause.message : 'PDF search failed');
      }
    })();
    return () => { active = false; };
  }, [documentProxy, searchQuery, searchRun]);

  const goToPage = (next: number) => {
    setStatus('');
    setPage(Math.min(Math.max(next, 1), Math.max(totalPages, 1)));
  };

  const submitSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSearchStatus('');
    setMatches([]);
    setSearchQuery(searchText.trim());
    setSearchRun(run => run + 1);
  };
  const moveMatch = (delta: number) => {
    if (!matches.length) return;
    const index = (matchIndex + delta + matches.length) % matches.length;
    setMatchIndex(index);
    goToPage(matches[index]);
  };

  const armPlacement = () => {
    if (!text.trim()) {
      setStatus('先输入要添加的文字');
      return;
    }
    setError('');
    setStatus('点击页面放置文字');
    setInk(undefined);
    setPlacementMode(true);
  };

  const placeText = useCallback(async (event: ReactMouseEvent<HTMLCanvasElement>) => {
    const value = text.trim();
    const viewport = viewportRef.current;
    const canvas = canvasRef.current;
    if (!surface || !canvas) return;
    if (ink) {
      const rect = canvas.getBoundingClientRect();
      const stamp = placeInk(ink, page, surface.viewport, (event.clientX-rect.left)/rect.width, (event.clientY-rect.top)/rect.height);
      setStamps(items => [...items, stamp]);
      setInk(undefined);
      return;
    }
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
        rotate: degrees(viewport.rotation),
        x: drawX,
        y: drawY,
        width: drawWidth,
        height: drawHeight,
      });
      const updated = await edited.save({updateFieldAppearances:false});
      const updatedBytes = new Uint8Array(updated);
      workingBytesRef.current = updatedBytes;
      setWorkingBytes(updatedBytes);
      setPlacementMode(false);
      setSearchQuery('');
      setSearchText('');
      setMatches([]);
      setSearching(false);
      setSearchStatus('');
      setStatus(`已添加「${value}」· 第 ${page} 页`);
      onChange(updatedBytes);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '写入 PDF 失败');
      setStatus('请调整文字或重新尝试');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [ink, surface, onChange, page, placementMode, text, workingBytes]);

  const resetPlacement = () => {
    setPlacementMode(false);
    setStatus('已取消放置');
  };

  return <section className="pdf-editor" data-testid="pdf-editor" aria-label={t('PDF text annotation', 'PDF 文字标注')}>
    {!error && <><div className="pdf-editor-toolbar">
      <div className="pdf-editor-pages" aria-label={t('PDF page navigation', 'PDF 页面导航')}>
        <button type="button" onClick={() => goToPage(page - 1)} disabled={page <= 1 || busy} aria-label={t('Previous page', '上一页')}><ChevronLeft size={16}/></button>
        <label><span className="sr-only">{t('Current page', '当前页')}</span><input aria-label={t('PDF page number', 'PDF 页码')} type="number" min={1} max={Math.max(totalPages, 1)} value={page} disabled={!totalPages || busy} onChange={event => {
          const next = Number.parseInt(event.target.value, 10);
          if (Number.isFinite(next)) goToPage(next);
        }}/></label>
        <span className="pdf-editor-page-total">/ {totalPages || '—'}</span>
        <button type="button" onClick={() => goToPage(page + 1)} disabled={page >= totalPages || busy} aria-label={t('Next page', '下一页')}><ChevronRight size={16}/></button>
        <div className="pdf-editor-zoom" aria-label={t('PDF zoom', 'PDF 缩放')}>
          <button type="button" onClick={() => setZoom(value => Math.max(0.5, Math.round((value - 0.1) * 10) / 10))} disabled={zoom <= 0.5 || busy} aria-label={t('Zoom out', '缩小')}><ZoomOut size={14}/></button>
          <button type="button" className="pdf-fit" disabled={busy} onClick={() => setZoom(1)} title={t('Fit width', '适合宽度')}><span>{Math.round(zoom * 100)}%</span></button>
          <button type="button" onClick={() => setZoom(value => Math.min(2, Math.round((value + 0.1) * 10) / 10))} disabled={zoom >= 2 || busy} aria-label={t('Zoom in', '放大')}><ZoomIn size={14}/></button>
        </div>
      </div>
    </div>

    <form className="pdf-editor-search" onSubmit={submitSearch}>
      <label><Search size={13}/><input aria-label={t('Search PDF pages', '搜索 PDF 页面')} value={searchText} onChange={event => {
        setSearchText(event.target.value);
        setSearchQuery('');
        setSearching(false);
        setMatches([]);
        setSearchStatus('');
      }} placeholder={t('Search PDF pages…', '搜索 PDF 页面…')}/></label>
      <button type="submit" disabled={busy || searching || !searchText.trim()}>{t('Find', '查找')}</button>
      <span aria-live="polite">{searching || searchStatus === 'searching' ? t('Searching…', '正在搜索…') : searchStatus === 'no-matches' ? t('No matches', '没有匹配项') : searchStatus.startsWith('pages:') ? t(`${searchStatus.slice(6)} page${searchStatus.slice(6) === '1' ? '' : 's'} found`, `找到 ${searchStatus.slice(6)} 页`) : searchStatus}</span>
      <button type="button" onClick={() => moveMatch(-1)} disabled={!matches.length} aria-label={t('Previous matching page', '上一匹配页')}><ChevronLeft size={15}/></button>
      <button type="button" onClick={() => moveMatch(1)} disabled={!matches.length} aria-label={t('Next matching page', '下一匹配页')}><ChevronRight size={15}/></button>
    </form>

    <div className="pdf-editor-controls">
      <label className="pdf-editor-input-wrap"><span className="sr-only">{t('Text', '文字')}</span><input data-testid="pdf-editor-text" value={text} maxLength={160} placeholder={t('Text to add to this page', '输入要添加到本页的文字')} onChange={event => setText(event.target.value)} onKeyDown={event => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          armPlacement();
        }
      }} /></label>
      <button type="button" className={`pdf-editor-add${placementMode ? ' is-armed' : ''}`} data-testid="pdf-editor-add" onClick={placementMode ? resetPlacement : armPlacement} disabled={busy || !totalPages}>
        {placementMode ? <><RotateCcw size={14}/>{t('Cancel', '取消')}</> : <><MousePointer2 size={14}/>{t('Place text', '放置文字')}</>}
      </button>
      <button className="pdf-editor-add" data-testid="pdf-sign" disabled={!surface || busy}
        onClick={()=>{setPlacementMode(false); setStatus(''); if(ink) setInk(undefined); else setPad(true)}}>
        <PenLine size={15}/>{ink ? t('Cancel','取消') : t('Sign','签名')}
      </button>
      {pad && <SignaturePad close={()=>setPad(false)} useInk={value=>{setInk(value);setPad(false)}}/>}
    </div>

    <div className="pdf-editor-status" aria-live="polite" role="status">{busy ? t('Updating PDF…', '正在更新 PDF…') : ink ? t('Click the page to place your signature.', '点击页面放置签名。') : status ? localizedPdfStatus(status, t) : stamps.length ? t('Drag to move. Drag the blue corner to resize.', '拖动签名移动，拖动蓝色角点调整大小。') : t('Fill highlighted fields or place text on the page.', '填写高亮表单或在页面放置文字。')}</div>

    </>}
    <div className="pdf-editor-stage" ref={hostRef}>
      {error ? <div className="pdf-editor-error" role="alert">{knownPdfError(error, t)}</div>
        : !documentProxy || !fitWidth ? <div className="pdf-editor-loading">{t('Opening PDF…', '正在打开 PDF…')}</div>
        : <div className={`pdf-editor-page-frame${ink || placementMode ? ' is-placement-mode' : ''}`}>
          <canvas ref={canvasRef} data-testid="pdf-editor-page" aria-label={t(`PDF page ${page}${placementMode ? ', click to add text' : ''}`, `PDF 第 ${page} 页${placementMode ? '，点击此处添加文字' : ''}`)} onClick={placeText}/>
          {surface?.fields.map(field => <Field key={field.id} field={field} viewport={surface.viewport}
            value={changes.get(field.fieldName)} change={value=>setChanges(prev=>new Map(prev).set(field.fieldName,value))}/>)}
          {surface && stamps.filter(s=>s.page===page).map(s=><Signature key={s.id} stamp={s}
            update={next=>setStamps(prev=>next ? prev.map(item=>item.id===s.id ? next : item) : prev.filter(item=>item.id!==s.id))}/>)}
          {placementMode && <div className="pdf-editor-cursor-hint" aria-hidden="true">{t(`Click to place “${text.trim()}”`, `点击页面放置「${text.trim()}」`)}</div>}
        </div>}
    </div>
  </section>;
}

export default PdfEditor;
