import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type SyntheticEvent } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { Suggest } from './Suggest';
import { useEditorText } from './language';
import {
  Bold, Code2, Eye, Heading2, Italic, Link2, List, ListOrdered,
  Quote, Redo2, Undo2, EyeOff,
} from 'lucide-react';
import './writing-editor.css';

type WritingEditorProps = {
  value: string;
  path: string;
  onChange: (value: string) => void;
  documentId?: string;
};

type History = { values: string[]; index: number };
type Action = 'bold' | 'italic' | 'heading' | 'bullet' | 'numbered' | 'quote' | 'code' | 'link';

const HISTORY_LIMIT = 100;

function countsOf(text: string) {
  const words = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) || [];
  return { words: words.length, characters: Array.from(text.replace(/\s/gu, '')).length };
}

function extensionOf(path: string) {
  return path.split('.').pop()?.toLowerCase() || '';
}

export function WritingEditor({ value, path, onChange, documentId }: WritingEditorProps) {
  const t = useEditorText();
  const input = useRef<HTMLTextAreaElement>(null);
  const selection = useRef({ start: 0, end: 0 });
  const history = useRef<History>({ values: [value], index: 0 });
  const [, setHistoryVersion] = useState(0);
  const [preview, setPreview] = useState(false);
  const [selectedText, setSelectedText] = useState('');
  const isMarkdown = ['md', 'markdown'].includes(extensionOf(path));
  const counts = useMemo(() => countsOf(value), [value]);
  const safePreview = useMemo(() => {
    const html = marked.parse(value, { gfm: true, breaks: false }) as string;
    return DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
  }, [value]);

  useEffect(() => {
    const current = history.current;
    if (current.values[current.index] !== value) {
      history.current = { values: [value], index: 0 };
      setHistoryVersion(version => version + 1);
    }
  }, [value]);

  const remember = useCallback((next: string) => {
    if (next === value) return;
    const current = history.current;
    const values = current.values.slice(0, current.index + 1);
    values.push(next);
    if (values.length > HISTORY_LIMIT) values.shift();
    history.current = { values, index: values.length - 1 };
    setHistoryVersion(version => version + 1);
    onChange(next);
  }, [onChange, value]);

  const replaceRange = useCallback((next: string, start: number, end: number) => {
    remember(next);
    requestAnimationFrame(() => {
      const editor = input.current;
      if (!editor) return;
      editor.focus();
      editor.setSelectionRange(start, end);
      selection.current = { start, end };
    });
  }, [remember]);

  const runAction = useCallback((action: Action) => {
    const current = input.current;
    const start = current?.selectionStart ?? selection.current.start;
    const end = current?.selectionEnd ?? selection.current.end;
    const selected = value.slice(start, end);

    if (action === 'heading' || action === 'bullet' || action === 'numbered' || action === 'quote') {
      const lineStart = value.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
      const rawEnd = value.indexOf('\n', end);
      const lineEnd = rawEnd < 0 ? value.length : rawEnd;
      const before = value.slice(lineStart, lineEnd);
      const prefixes: Record<typeof action, string> = {
        heading: '## ', bullet: '- ', numbered: '1. ', quote: '> ',
      };
      const prefix = prefixes[action];
      const lines = before.split('\n');
      const transformed = lines.map(line => line ? prefix + line : prefix.trimEnd()).join('\n');
      const next = value.slice(0, lineStart) + transformed + value.slice(lineEnd);
      const nextStart = lineStart + prefix.length;
      const nextEnd = Math.max(nextStart, end + prefix.length * lines.length);
      replaceRange(next, nextStart, nextEnd);
      return;
    }

    const marker = action === 'bold' ? '**' : action === 'italic' ? '*' : action === 'code' ? '`' : '';
    if (action === 'link') {
      const label = selected || t('Link text', '链接文字');
      const insertion = `[${label}](https://)`;
      const next = value.slice(0, start) + insertion + value.slice(end);
      const cursor = start + insertion.length - 1;
      replaceRange(next, selected ? start : cursor, selected ? start + insertion.length : cursor);
      return;
    }

    const insertion = selected ? `${marker}${selected}${marker}` : `${marker}${marker}`;
    const next = value.slice(0, start) + insertion + value.slice(end);
    const nextStart = selected ? start : start + marker.length;
    const nextEnd = selected ? start + insertion.length : nextStart;
    replaceRange(next, nextStart, nextEnd);
  }, [replaceRange, value]);

  const moveHistory = useCallback((direction: -1 | 1) => {
    const current = history.current;
    const index = current.index + direction;
    if (index < 0 || index >= current.values.length) return;
    current.index = index;
    const next = current.values[index];
    setHistoryVersion(version => version + 1);
    onChange(next);
    requestAnimationFrame(() => {
      input.current?.focus();
      const cursor = Math.min(selection.current.start, next.length);
      input.current?.setSelectionRange(cursor, cursor);
    });
  }, [onChange]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const mod = event.metaKey || event.ctrlKey;
    if (!mod) return;
    const key = event.key.toLowerCase();
    if (key === 'b' || key === 'i') {
      event.preventDefault();
      runAction(key === 'b' ? 'bold' : 'italic');
    } else if (key === 'z') {
      event.preventDefault();
      moveHistory(event.shiftKey ? 1 : -1);
    } else if (key === 'y') {
      event.preventDefault();
      moveHistory(1);
    } else if (key === 'p' && event.shiftKey) {
      event.preventDefault();
      setPreview(open => !open);
    }
  };

  const rememberSelection = (event: SyntheticEvent<HTMLTextAreaElement>) => {
    selection.current = {
      start: event.currentTarget.selectionStart,
      end: event.currentTarget.selectionEnd,
    };
    setSelectedText(value.slice(selection.current.start, selection.current.end));
  };

  const canUndo = history.current.index > 0;
  const canRedo = history.current.index < history.current.values.length - 1;
  const actions: { id: Action; label: string; icon: typeof Bold; shortcut?: string }[] = [
    { id: 'bold', label: t('Bold', '粗体'), icon: Bold, shortcut: '⌘/Ctrl B' },
    { id: 'italic', label: t('Italic', '斜体'), icon: Italic, shortcut: '⌘/Ctrl I' },
    { id: 'heading', label: t('Heading', '标题'), icon: Heading2 },
    { id: 'bullet', label: t('Bulleted list', '项目符号'), icon: List },
    { id: 'numbered', label: t('Numbered list', '编号列表'), icon: ListOrdered },
    { id: 'quote', label: t('Quote', '引用'), icon: Quote },
    { id: 'code', label: t('Inline code', '行内代码'), icon: Code2 },
    { id: 'link', label: t('Link', '链接'), icon: Link2 },
  ];

  return <section className="writing-editor" aria-label={`${t('Edit', '编辑')} ${path}`}>
    <div className="writing-editor-topline">
      <div className="writing-editor-title">
        <span className="writing-editor-status" aria-hidden="true" />
        <span>{t('Focused writing', '安静写作')}</span>
        <span className="writing-editor-separator">·</span>
        <span className="writing-editor-path" title={path}>{path}</span>
      </div>
      <div className="writing-editor-count" aria-live="polite">
        <span>{counts.words.toLocaleString()} {t('words', '词')}</span>
        <span className="writing-editor-separator">·</span>
        <span>{counts.characters.toLocaleString()} {t('characters', '字')}</span>
      </div>
    </div>

    <div className="writing-editor-toolbar" role="toolbar" aria-label={t('Text formatting tools', '文本格式工具')}>
      <div className="writing-editor-tool-group">
        {actions.map(({ id, label, icon: Icon, shortcut }) => <button
          className="writing-editor-tool"
          type="button"
          key={id}
          data-editor-action={id}
          aria-label={label}
          title={shortcut ? `${label}（${shortcut}）` : label}
          onMouseDown={event => event.preventDefault()}
          onClick={() => runAction(id)}
        ><Icon size={16} strokeWidth={1.8}/></button>)}
      </div>
      <span className="writing-editor-toolbar-divider" aria-hidden="true" />
      <div className="writing-editor-tool-group">
        <button className="writing-editor-tool" type="button" data-editor-action="undo" aria-label={t('Undo', '撤销')} aria-keyshortcuts="Control+Z Meta+Z" title={`${t('Undo', '撤销')}（⌘/Ctrl Z）`} disabled={!canUndo} onMouseDown={event => event.preventDefault()} onClick={() => moveHistory(-1)}><Undo2 size={16} strokeWidth={1.8}/></button>
        <button className="writing-editor-tool" type="button" data-editor-action="redo" aria-label={t('Redo', '重做')} aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z Control+Y" title={`${t('Redo', '重做')}（⌘/Ctrl Shift Z）`} disabled={!canRedo} onMouseDown={event => event.preventDefault()} onClick={() => moveHistory(1)}><Redo2 size={16} strokeWidth={1.8}/></button>
      </div>
      <button className={`writing-editor-preview-toggle${preview ? ' is-active' : ''}`} type="button" data-editor-action="preview" aria-pressed={preview} aria-keyshortcuts="Control+Shift+P Meta+Shift+P" aria-label={preview ? t('Return to editing', '返回编辑') : t('Open formatted preview', '打开格式化预览')} onMouseDown={event => event.preventDefault()} onClick={() => setPreview(open => !open)}>
        {preview ? <><EyeOff size={15}/> {t('Edit', '编辑')}</> : <><Eye size={15}/> {t('Preview', '预览')}</>}
      </button>
    </div>

    <div className={`writing-editor-workspace${preview ? ' is-preview' : ''}`}>
      {!preview
        ? <textarea
            ref={input}
            className="writing-editor-input"
            aria-label={`${path} ${t('text content', '文本内容')}`}
            spellCheck
            value={value}
            onChange={event => remember(event.currentTarget.value)}
            onKeyDown={handleKeyDown}
            onSelect={rememberSelection}
            onClick={rememberSelection}
            onKeyUp={rememberSelection}
            placeholder={t('Start writing your thoughts here…', '从这里开始写下想法…')}
          />
        : <article className="writing-editor-preview markdown-body" aria-label={t('Formatted preview', '格式化预览')} dangerouslySetInnerHTML={{ __html: safePreview }} />}
    </div>
    {documentId && selectedText.trim() && <div className="writing-editor-suggest"><Suggest key={`${documentId}:${selection.current.start}:${selection.current.end}:${selectedText}`} documentId={documentId} selection={selectedText} kind="text" onAccept={replacement => {
      const { start, end } = selection.current;
      if (value.slice(start, end) !== selectedText) return;
      replaceRange(value.slice(0, start) + replacement + value.slice(end), start, start + replacement.length);
      setSelectedText(replacement);
    }}/></div>}
    <div className="writing-editor-footer">
      <span>{isMarkdown ? 'Markdown' : extensionOf(path).toUpperCase() || t('Plain text', '纯文本')} · {t('Editing a copy', '编辑副本')}</span>
      <span>⌘/Ctrl Z {t('Undo', '撤销')} <span className="writing-editor-separator">·</span> ⌘/Ctrl Shift P {t('Preview', '预览')}</span>
    </div>
  </section>;
}
