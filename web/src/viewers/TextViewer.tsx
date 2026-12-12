import { useEffect, useRef } from 'react';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { defaultKeymap } from '@codemirror/commands';
import { MergeView } from '@codemirror/merge';
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { markdown } from '@codemirror/lang-markdown';

function languageFor(path: string) {
  const ext = path.split('.').pop()?.toLowerCase();
  if (['css', 'scss'].includes(ext || '')) return css();
  if (['html', 'htm', 'xml', 'svg'].includes(ext || '')) return html();
  if (['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'json', 'jsonc'].includes(ext || '')) return javascript({ jsx: ext === 'jsx' || ext === 'tsx', typescript: ext === 'ts' || ext === 'tsx' });
  if (['md', 'markdown'].includes(ext || '')) return markdown();
  return null;
}

export function TextViewer({ content, baseline, path }: { content: string; baseline?: string | null; path: string }) {
  const mount = useRef<HTMLDivElement>(null);
  const hasOriginal = typeof baseline === 'string';

  useEffect(() => {
    if (!mount.current) return;
    const language = languageFor(path);
    const extensions = [
      lineNumbers(),
      ...(language ? [language] : []),
      syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
      keymap.of(defaultKeymap),
      EditorView.editable.of(false),
      EditorView.lineWrapping,
      EditorView.theme({ '&': { fontSize: '12px' }, '.cm-content': { fontFamily: 'var(--mono)' } }),
    ];
    if (hasOriginal) {
      const view = new MergeView({
        parent: mount.current,
        a: { doc: baseline, extensions },
        b: { doc: content, extensions },
        highlightChanges: true,
        gutter: true,
        collapseUnchanged: { margin: 3, minSize: 4 },
      });
      return () => { view.a.destroy(); view.b.destroy(); view.dom.remove(); };
    }
    const view = new EditorView({ state: EditorState.create({ doc: content, extensions }), parent: mount.current });
    return () => view.destroy();
  }, [content, baseline, path, hasOriginal]);

  return <section className="text-viewer">
    <div className="viewer-kicker">{hasOriginal ? 'ORIGINAL  →  STAGED' : baseline === null ? 'NEW FILE' : 'SOURCE'} <span>·</span> CodeMirror 6</div>
    <div ref={mount}/>
    {!content && <div className="text-empty">This file is empty.</div>}
  </section>;
}
