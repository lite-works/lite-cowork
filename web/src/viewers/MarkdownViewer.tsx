import { useEffect, useMemo, useRef, useState } from 'react';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { defaultKeymap } from '@codemirror/commands';
import { MergeView } from '@codemirror/merge';
import { markdown } from '@codemirror/lang-markdown';
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { useEditorText } from './language';

marked.setOptions({ gfm: true, breaks: false });
export function MarkdownViewer({ content, path, baseline, workspace, task }: { content: string; path: string; baseline?: string | null; workspace: string; task?: string }) {
  const t = useEditorText();
  const mount = useRef<HTMLDivElement>(null);
  const [sourceOpen, setSourceOpen] = useState(false);
  const hasBaseline = typeof baseline === 'string';
  const rendered = useMemo(() => {
    const parsed = marked.parse(content) as string;
    const withLocalImages = parsed.replace(/\bsrc=(['"])(.*?)\1/gi, (whole, quote:string, src:string) => {
      if (/^(?:[a-z]+:|\/\/|\/)/i.test(src)) return whole;
      const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
      const relative = new URL(src, `https://local.invalid/${parent}`).pathname.replace(/^\//, '');
      const query = new URLSearchParams({ workspace, path: relative }); if (task) query.set('task', task);
      return `src=${quote}/api/file?${query.toString()}${quote}`;
    });
    return DOMPurify.sanitize(withLocalImages, { USE_PROFILES: { html: true }, FORBID_TAGS: ['style', 'video', 'audio', 'source'], FORBID_ATTR: ['style', 'srcset', 'poster', 'background'], ALLOWED_URI_REGEXP: /^(?:(?:data:image\/(?:png|jpeg|gif|webp);base64,)|\/api\/file\?workspace=|#)/i });
  }, [content, path, workspace, task]);
  useEffect(() => {
    if (!sourceOpen || !mount.current) return;
    const extensions = [lineNumbers(), markdown(), syntaxHighlighting(defaultHighlightStyle, { fallback: true }), keymap.of(defaultKeymap), EditorView.editable.of(false), EditorView.lineWrapping, EditorView.theme({ '&': { fontSize: '12px' }, '.cm-content': { fontFamily: 'var(--mono)' } })];
    if (hasBaseline) {
      const view = new MergeView({ parent: mount.current, a: { doc: baseline, extensions }, b: { doc: content, extensions }, highlightChanges: true, gutter: true, collapseUnchanged: { margin: 3, minSize: 4 } });
      return () => { view.a.destroy(); view.b.destroy(); view.dom.remove(); };
    }
    const view = new EditorView({ state: EditorState.create({ doc: content, extensions }), parent: mount.current });
    return () => view.destroy();
  }, [content, baseline, hasBaseline, sourceOpen]);
  return <div className="markdown-viewer"><div className="md-preview"><div className="viewer-kicker">{t('PREVIEW', '预览')} <span>·</span> {path}</div><article className="markdown-body" dangerouslySetInnerHTML={{ __html: rendered }} /></div><div className="md-source"><button className="md-source-toggle" type="button" aria-expanded={sourceOpen} aria-label={sourceOpen ? t('Hide source', '隐藏源文件') : t('Show source', '显示源文件')} onClick={() => setSourceOpen(open => !open)}>{sourceOpen ? t('HIDE SOURCE', '隐藏源文件') : t('SHOW SOURCE', '显示源文件')} <span>·</span> {hasBaseline ? t('ORIGINAL → STAGED DIFF', '原始版本 → 暂存版本差异') : baseline === null ? t('NEW FILE', '新文件') : 'CodeMirror 6'}</button>{sourceOpen && <div ref={mount} />}</div></div>;
}
