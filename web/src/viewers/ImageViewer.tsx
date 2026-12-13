import { useEffect, useState } from 'react';
import DOMPurify from 'dompurify';
import { useEditorText } from './language';

export function ImageViewer({ bytes, path, kind }: { bytes: Uint8Array; path: string; kind: string }) {
  const t = useEditorText();
  const [src, setSrc] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let url = '';
    setSrc('');
    setError('');
    try {
      const mime = kind === 'jpg' ? 'image/jpeg' : `image/${kind}`;
      let blob: Blob;
      if (kind === 'svg') {
        const clean = DOMPurify.sanitize(new TextDecoder().decode(bytes), {
          USE_PROFILES: { svg: true, svgFilters: true },
          ALLOWED_URI_REGEXP: /^(?:#|data:image\/(?:png|jpeg|gif|webp);base64,)/i,
          FORBID_TAGS: ['foreignObject', 'script', 'style'],
          FORBID_ATTR: ['style'],
        });
        const svg = new DOMParser().parseFromString(clean, 'image/svg+xml');
        if (svg.querySelector('parsererror') || svg.documentElement.localName.toLowerCase() !== 'svg') throw new Error('Invalid SVG image.');
        for (const element of Array.from(svg.querySelectorAll('*'))) {
          for (const attribute of Array.from(element.attributes)) {
            const name = attribute.name.toLowerCase();
            const value = attribute.value.trim();
            if ((name === 'href' || name.endsWith(':href')) && !/^(?:#[\w:.-]+|data:image\/(?:png|jpeg|gif|webp);base64,)/i.test(value)) element.removeAttribute(attribute.name);
            else if (/url\s*\(/i.test(value) && !/^url\(\s*['"]?#[-\w:.]+['"]?\s*\)$/i.test(value)) element.removeAttribute(attribute.name);
          }
        }
        blob = new Blob([new XMLSerializer().serializeToString(svg.documentElement)], { type: 'image/svg+xml' });
      } else {
        blob = new Blob([bytes.slice().buffer as ArrayBuffer], { type: mime });
      }
      url = URL.createObjectURL(blob);
      setSrc(url);
    } catch {
      setError('prepare');
    }
    return () => { if (url) URL.revokeObjectURL(url); };
  }, [bytes, kind]);

  return <div className="image-viewer">
    {error ? <div className="viewer-error" role="alert">{error === 'prepare' ? t('Unable to prepare this image preview.', '无法生成此图像的预览。') : error === 'decode' ? t('This image could not be decoded.', '无法解码此图像。') : error}</div>
      : !src ? <div className="viewer-loading">{t('Loading image…', '正在加载图像…')}</div>
      : <img className="image-preview" src={src} alt={path} onError={() => setError('decode')} />}
    <div className="image-caption">{path}</div>
  </div>;
}
