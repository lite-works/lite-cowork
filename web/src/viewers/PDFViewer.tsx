import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ChevronLeft, ChevronRight, Search, ZoomIn, ZoomOut } from 'lucide-react';
import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export function PDFViewer({ bytes }: { bytes: Uint8Array }) {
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
    setSearchText('');
    setSearchQuery('');
    setMatches([]);
    setSearching(false);
    setSearchMessage('');
    documentRef.current = undefined;
    (async () => {
      try {
        document = await pdfjs.getDocument({ data: bytes.slice() }).promise;
        if (!alive) { await document.destroy(); return; }
        documentRef.current = document;
        setTotal(document.numPages);
        setLoading(false);
        setDocumentLoaded(true);
      } catch (e) {
        if (alive) {
          setLoading(false);
          setError(e instanceof Error ? e.message : 'Unable to open this PDF.');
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
    if (!document || !target) return;
    let alive = true;
    let renderTask: pdfjs.RenderTask | undefined;
    (async () => {
      try {
        const current = await document.getPage(Math.min(page, document.numPages));
        if (!alive) return;
        const viewport = current.getViewport({ scale: zoom * 1.2 });
        target.width = Math.ceil(viewport.width);
        target.height = Math.ceil(viewport.height);
        const context = target.getContext('2d');
        if (!context) throw new Error('Canvas rendering is unavailable.');
        renderTask = current.render({ canvasContext: context, viewport });
        await renderTask.promise;
      } catch (e) {
        if (alive && !(e instanceof Error && e.name === 'RenderingCancelledException')) {
          setError(e instanceof Error ? e.message : 'Unable to render this PDF page.');
        }
      }
    })();
    return () => { alive = false; renderTask?.cancel(); };
  }, [page, zoom, total, loading]);

  useEffect(() => {
    const document = documentRef.current;
    const query = searchQuery.trim().toLocaleLowerCase();
    if (!documentLoaded || !document || !query) return;
    let alive = true;
    setSearching(true);
    setMatches([]);
    setSearchMessage('Searching pages…');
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
        setSearchMessage(found.length ? `${found.length} page${found.length === 1 ? '' : 's'} found` : 'No matches');
        if (found.length) setPage(found[0]);
      } catch (e) {
        if (!alive) return;
        setSearching(false);
        setSearchMessage(e instanceof Error ? e.message : 'Search could not read this PDF.');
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
    <div className="pdf-toolbar"><button disabled={page <= 1 || loading} onClick={() => setPage(p => Math.max(1, p - 1))} aria-label="Previous page"><ChevronLeft/></button><span>{page} / {total || '—'}</span><button disabled={page >= total || loading} onClick={() => setPage(p => Math.min(total, p + 1))} aria-label="Next page"><ChevronRight/></button><div className="toolbar-spacer"/><button disabled={loading} onClick={() => setZoom(z => Math.max(.5, z - .1))} aria-label="Zoom out"><ZoomOut/></button><span>{Math.round(zoom * 100)}%</span><button disabled={loading} onClick={() => setZoom(z => Math.min(1.8, z + .1))} aria-label="Zoom in"><ZoomIn/></button></div>
    <form className="pdf-searchbar" onSubmit={submitSearch}><label><Search size={13}/><input value={searchText} onChange={event => setSearchText(event.target.value)} placeholder="Search PDF pages…" aria-label="Search PDF pages" /></label><button type="submit" disabled={loading || searching || !searchText.trim()}>Find</button><span className="pdf-search-status" aria-live="polite">{searching ? 'Searching…' : searchMessage}</span><div className="pdf-search-nav"><button type="button" disabled={!matches.length} onClick={() => moveMatch(-1)} aria-label="Previous matching page"><ChevronLeft/></button><button type="button" disabled={!matches.length} onClick={() => moveMatch(1)} aria-label="Next matching page"><ChevronRight/></button></div></form>
    <div className="pdf-page">{error ? <div className="viewer-error" role="alert">{error}</div> : loading ? <div className="viewer-loading">Opening PDF…</div> : <canvas ref={canvas}/>}</div>
  </div>;
}
