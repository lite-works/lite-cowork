import { useEffect, useRef, useState } from 'react';
import DOMPurify from 'dompurify';
import { useEditorText } from './language';

export function OfficeViewer({ bytes, kind }: { bytes: Uint8Array; kind: 'docx' | 'pptx' }) {
  const t = useEditorText();
  const host = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [hostWidth, setHostWidth] = useState(0);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const observer = new ResizeObserver(entries => {
      const width = Math.floor(entries[0]?.contentRect.width || 0);
      if (width > 0) setHostWidth(previous => Math.abs(previous - width) > 1 ? width : previous);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let live = true;
    if (!host.current || hostWidth < 120) return;
    host.current.replaceChildren();
    setError('');
    setLoading(true);
    const safeFrame = (html: string) => {
      if (!live) return;
      const frame = document.createElement('iframe');
      frame.title = kind === 'docx' ? t('Document preview', '文档预览') : t('Presentation preview', '演示文稿预览');
      frame.setAttribute('sandbox', '');
      frame.referrerPolicy = 'no-referrer';
      const safeHtml = DOMPurify.sanitize(html, {
        USE_PROFILES: { html: true, svg: true, svgFilters: true },
        ALLOWED_URI_REGEXP: /^(?:data:image\/(?:png|jpeg|gif|webp|svg\+xml);base64,|blob:|#)/i,
        FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'foreignObject'],
        FORBID_ATTR: ['href', 'xlink:href', 'srcdoc'],
      });
      frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; object-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data: blob:"><style>
        *{box-sizing:border-box}html,body{margin:0;width:100%;min-width:0;max-width:100%;color:#292b28;font:14px/1.65 system-ui}body{padding:12px;background:#f5f4f0;overflow:auto}
        .page{width:100%;max-width:100%;margin:0;padding:0;background:transparent;box-shadow:none;overflow:visible}
        .docx-wrapper{display:flex;flex-flow:column;align-items:stretch!important;width:100%!important;max-width:100%!important;padding:0!important;margin:0!important;background:transparent!important;overflow:visible!important}
        .docx{box-sizing:border-box;width:100%!important;max-width:100%!important;min-width:0!important;height:auto!important;min-height:0!important;margin:0 0 12px!important;padding:clamp(18px,7vw,48px)!important;overflow:visible!important;background:white;box-shadow:0 3px 16px #2222;break-after:page}
        .docx img,.docx svg,.page svg,.page canvas,.page img{max-width:100%!important;height:auto!important}
        .docx table{width:100%!important;max-width:100%!important;table-layout:fixed;border-collapse:collapse}.docx td,.docx th{overflow-wrap:anywhere}
        .page>div{max-width:100%!important;margin-left:auto!important;margin-right:auto!important}
      </style>${safeHtml}`;
      frame.addEventListener('load', () => {
        if (live) setLoading(false);
      }, { once: true });
      host.current?.replaceChildren(frame);
    };
    (async () => {
      try {
        if (kind === 'docx') {
          const { renderAsync } = await import('docx-preview');
          const source = document.createElement('div');
          await renderAsync(bytes.slice().buffer, source, undefined, {
            inWrapper: true,
            ignoreWidth: true,
            ignoreHeight: true,
            renderChanges: false,
            renderHeaders: true,
            renderFooters: true,
            useBase64URL: true,
          });
          if (!live) return;
          safeFrame(source.innerHTML);
        } else {
          const { init } = await import('pptx-preview');
          const source = document.createElement('div');
          const width = Math.max(120, hostWidth - 24);
          const renderer = init(source, { width, height: Math.round(width * 9 / 16), mode: 'list' });
          await renderer.preview(bytes.slice().buffer);
          if (!live) return;
          safeFrame(`<div class="page">${source.innerHTML}</div>`);
        }
      } catch (e) {
        if (live) setError(e instanceof Error ? e.message : t('Could not preview this Office document', '无法预览此 Office 文档'));
      }
    })();
    return () => { live = false; host.current?.replaceChildren(); };
  }, [bytes, kind, hostWidth, t]);

  return <div className="office-viewer">
    {loading && !error && <div role="status" className="office-rendering">{t('Loading original layout…', '正在载入原始版式…')}</div>}
    {error ? <div className="viewer-error" role="alert"><strong>{t('Preview unavailable', '无法预览')}</strong><span>{error}</span></div> : null}<div className="office-frame" ref={host}/></div>;
}
