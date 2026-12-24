import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ChevronLeft, ChevronRight, Search, ZoomIn, ZoomOut } from 'lucide-react';
import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { withLocalPdfCMaps } from '../pdfjsConfig';
import { useEditorText } from './language';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export function PDFViewer({ bytes }: { bytes: Uint8Array }) {
  const t = useEditorText();
  const stage = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const host = stage.current;
    if (!host) return;
    const resize = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    resize.observe(host);
    return () => resize.disconnect();
  }, []);
  const canvas = useRef<HTMLCanvasElement>(null);
  const documentRef = useRef<pdfjs.PDFDocumentProxy | undefined>(undefined);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [documentLoaded, setDocumentLoaded] = useState(false);
  const [searchText, setSearchText] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchRun, setSearchRun] = useState(0);
  const [matches, setMatches] = useState<number[]>([]);
  const [matchIndex, setMatchIndex] = useState(0);
  const [searching, setSearching] = useState(false);
  const [searchMessage, setSearchMessage] = useState('');

  useEffect(() => {
    let alive = true;
    let document: pdfjs.PDFDocumentProxy | undefined;
    setLoading(true);
    setDocumentLoaded(false);
    setError('');
    setTotal(0);
    setPage(1);
    setZoom(1);
    setSearchText('');
    setSearchQuery('');
    setMatches([]);
    setSearching(false);
    setSearchMessage('');
    documentRef.current = undefined;
    (async () => {
      try {
        document = await pdfjs.getDocument(withLocalPdfCMaps({ data: bytes.slice() })).promise;
        if (!alive) { await document.destroy(); return; }
        documentRef.current = document;
        setTotal(document.numPages);
        setLoading(false);
        setDocumentLoaded(true);
      } catch (e) {
        if (alive) {
          setLoading(false);
          setError(e instanceof Error ? e.message : t('Unable to open this PDF.', '无法打开此 PDF。'));
        }
      }
    })();
    return () => {
      alive = false;
      documentRef.current = undefined;
      void document?.destroy();
    };
  }, [bytes]);

  useEffect(() => {
    const document = documentRef.current;
    const target = canvas.current;
    if (!document || !target || !width) return;
    let alive = true;
    let renderTask: pdfjs.RenderTask | undefined;
    (async () => {
      try {
        const current = await document.getPage(Math.min(page, document.numPages));
        if (!alive) return;
        const fit = Math.min(1.5, width / current.getViewport({ scale: 1 }).width);
        const viewport = current.getViewport({ scale: fit * zoom });
        const ratio = Math.min(window.devicePixelRatio || 1, 2);
        target.style.width = `${Math.floor(viewport.width)}px`;
        target.width = Math.ceil(viewport.width * ratio);
        target.height = Math.ceil(viewport.height * ratio);
        const context = target.getContext('2d');
        if (!context) throw new Error(t('Canvas rendering is unavailable.', '无法使用 Canvas 渲染功能。'));
        renderTask = current.render({ canvasContext: context, viewport, transform: [ratio, 0, 0, ratio, 0, 0] });
        await renderTask.promise;
      } catch (e) {
        if (alive && !(e instanceof Error && e.name === 'RenderingCancelledException')) {
          setError(e instanceof Error ? e.message : t('Unable to render this PDF page.', '无法渲染此 PDF 页面。'));
        }
      }
    })();
    return () => { alive = false; renderTask?.cancel(); };
  }, [page, zoom, total, loading, width]);

  useEffect(() => {
    const document = documentRef.current;
    const query = searchQuery.trim().toLocaleLowerCase();
    if (!documentLoaded || !document || !query) return;
    let alive = true;
    setSearching(true);
    setMatches([]);
    setSearchMessage('searching');
    (async () => {
      const found: number[] = [];
      try {
        for (let number = 1; number <= document.numPages; number++) {
          const current = await document.getPage(number);
          const text = await current.getTextContent();
          const pageText = text.items.map(item => 'str' in item ? item.str : '').join(' ').toLocaleLowerCase();
          if (pageText.includes(query)) found.push(number);
          if (!alive) return;
        }
        if (!alive) return;
        setMatches(found);
        setMatchIndex(0);
        setSearching(false);
        setSearchMessage(found.length ? `pages:${found.length}` : 'no-matches');
        if (found.length) setPage(found[0]);
      } catch (e) {
        if (!alive) return;
        setSearching(false);
        setSearchMessage(e instanceof Error ? e.message : t('Search could not read this PDF.', '无法读取此 PDF 以进行搜索。'));
      }
    })();
    return () => { alive = false; };
  }, [searchQuery, searchRun, documentLoaded]);

  const submitSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setMatches([]);
    setSearching(false);
    setSearchMessage('');
    setSearchQuery(searchText.trim());
    setSearchRun(run => run + 1);
  };
  const moveMatch = (delta: number) => {
    if (!matches.length) return;
    const index = (matchIndex + delta + matches.length) % matches.length;
    setMatchIndex(index);
    setPage(matches[index]);
  };

  return <div className="pdf-viewer">
    {!error && <><div className="pdf-toolbar"><button disabled={page <= 1 || loading} onClick={() => setPage(p => Math.max(1, p - 1))} aria-label={t('Previous page', '上一页')}><ChevronLeft/></button><span>{page} / {total || '—'}</span><button disabled={page >= total || loading} onClick={() => setPage(p => Math.min(total, p + 1))} aria-label={t('Next page', '下一页')}><ChevronRight/></button><div className="toolbar-spacer"/><button disabled={loading || zoom <= .5} onClick={() => setZoom(z => Math.max(.5, Math.round(z * 10 - 1) / 10))} aria-label={t('Zoom out', '缩小')}><ZoomOut/></button><button className="pdf-fit" onClick={() => setZoom(1)} title={t('Fit width', '适合宽度')}>{Math.round(zoom * 100)}%</button><button disabled={loading || zoom >= 2} onClick={() => setZoom(z => Math.min(2, Math.round(z * 10 + 1) / 10))} aria-label={t('Zoom in', '放大')}><ZoomIn/></button></div>
    <form className="pdf-searchbar" onSubmit={submitSearch}><label><Search size={13}/><input value={searchText} onChange={event => {
        setSearchText(event.target.value);
        setSearchQuery('');
        setSearching(false);
        setMatches([]);
        setSearchMessage('');
      }} placeholder={t('Search PDF pages…', '搜索 PDF 页面…')} aria-label={t('Search PDF pages', '搜索 PDF 页面')} /></label><button type="submit" disabled={loading || searching || !searchText.trim()}>{t('Find', '查找')}</button><span className="pdf-search-status" aria-live="polite">{searching || searchMessage === 'searching' ? t('Searching…', '正在搜索…') : searchMessage === 'no-matches' ? t('No matches', '没有匹配项') : searchMessage.startsWith('pages:') ? t(`${searchMessage.slice(6)} page${searchMessage.slice(6) === '1' ? '' : 's'} found`, `找到 ${searchMessage.slice(6)} 页`) : searchMessage}</span><div className="pdf-search-nav"><button type="button" disabled={!matches.length} onClick={() => moveMatch(-1)} aria-label={t('Previous matching page', '上一匹配页')}><ChevronLeft/></button><button type="button" disabled={!matches.length} onClick={() => moveMatch(1)} aria-label={t('Next matching page', '下一匹配页')}><ChevronRight/></button></div></form></>}
    <div className="pdf-page" ref={stage}>{error ? <div className="viewer-error" role="alert">{error === 'Invalid PDF structure.' ? t('This PDF appears damaged. Close the preview and open another copy.', '此 PDF 可能已损坏。请关闭预览并打开其他副本。') : error}</div> : loading ? <div className="viewer-loading">{t('Opening PDF…', '正在打开 PDF…')}</div> : <canvas ref={canvas} aria-label={t(`PDF page ${page}`, `PDF 第 ${page} 页`)}/>}</div>
  </div>;
}
