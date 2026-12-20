import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type SyntheticEvent } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import Papa from 'papaparse';
import { Suggest } from './Suggest';
import { useEditorText } from './language';
import {
  Bold, Code2, Eye, Heading2, Italic, Link2, List, ListOrdered,
  Quote, Redo2, Undo2, EyeOff, Search, Replace, ChevronDown, ChevronUp,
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

function domToSourceOffset(text: string, offset: number) {
  let source = 0, display = 0;
  while (source < text.length && display < offset) {
    if (text[source] === '\r') source += text[source + 1] === '\n' ? 2 : 1;
    else source++;
    display++;
  }
  return source;
}

function sourceToDomOffset(text: string, offset: number) {
  let display = 0;
  for (let source = 0; source < Math.min(offset, text.length); source++, display++) {
    if (text[source] === '\r' && text[source + 1] === '\n') source++;
  }
  return display;
}

function csvRecordSpans(text: string, delimiter: string) {
  const records: { raw: string; ending: string }[] = [];
  let start = 0, fieldStart = true, quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') i++;
      else if (char === '"') quoted = false;
      continue;
    }
    if (fieldStart && char === '"') { quoted = true; fieldStart = false; continue; }
    if (text.startsWith(delimiter, i)) { fieldStart = true; i += delimiter.length - 1; continue; }
    if (char === '\r' || char === '\n') {
      const ending = char === '\r' && text[i + 1] === '\n' ? '\r\n' : char;
      records.push({ raw: text.slice(start, i), ending });
      i += ending.length - 1; start = i + 1; fieldStart = true; continue;
    }
    fieldStart = false;
  }
  if (start < text.length || !records.length) records.push({ raw: text.slice(start), ending: '' });
  return records;
}

export function WritingEditor({ value, path, onChange, documentId }: WritingEditorProps) {
  const t = useEditorText();
  const input = useRef<HTMLTextAreaElement>(null);
  const selection = useRef({ start: 0, end: 0 });
  const pendingSelection = useRef<{start: number; end: number} | null>(null);
  const history = useRef<History>({ values: [value], index: 0 });
  const [, setHistoryVersion] = useState(0);
  const [preview, setPreview] = useState(false);
  const previewButton = useRef<HTMLButtonElement>(null);
  const findField = useRef<HTMLInputElement>(null);
  const previewPosition = useRef({ start: 0, end: 0, scrollTop: 0 });
  const [findOpen, setFindOpen] = useState(false);
  const [findText, setFindText] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [matchCount, setMatchCount] = useState(0);
  const [matchIndex, setMatchIndex] = useState(-1);
  const [selectedText, setSelectedText] = useState('');
  const [sortColumn, setSortColumn] = useState(0);
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('asc');
  const [sortSnapshot, setSortSnapshot] = useState('');
  const isMarkdown = ['md', 'markdown'].includes(extensionOf(path));
  const isCSV = extensionOf(path) === 'csv';
  const counts = useMemo(() => countsOf(value), [value]);
  const safePreview = useMemo(() => {
    if (!preview || !isMarkdown) return '';
    const html = marked.parse(value, { gfm: true, breaks: false }) as string;
    return DOMPurify.sanitize(html, { USE_PROFILES: { html: true }, FORBID_TAGS: ['img', 'style', 'video', 'audio', 'source'], FORBID_ATTR: ['style', 'srcset', 'poster', 'background'] });
  }, [value, preview, isMarkdown]);
  const csvParsed = useMemo(() => isCSV ? Papa.parse<string[]>(value, { skipEmptyLines: false }) : null, [isCSV, value]);
  const csvRows = useMemo(() => {
    const rows = csvParsed?.data || [];
    const last = rows.at(-1);
    return (value.endsWith('\n') || value.endsWith('\r')) && (last?.length === 0 || (last?.length === 1 && last[0] === '')) ? rows.slice(0, -1) : rows;
  }, [csvParsed, value]);
  const csvHeaders = csvRows[0] || [];
  const csvRecords = useMemo(() => csvParsed ? csvRecordSpans(value, csvParsed.meta.delimiter || ',') : [], [csvParsed, value]);
  const csvCanSort = Boolean(csvParsed && !csvParsed.errors.length && csvRows.length >= 3 && csvRecords.length === csvRows.length && csvRecords[0]);
  const lineEnding = value.includes('\r\n') ? '\r\n' : value.includes('\r') ? '\r' : '\n';

  const updateSearchMatch = useCallback((query: string, from = 0, backwards = false, focusEditor = true) => {
    if (!query) { setMatchCount(0); setMatchIndex(-1); return; }
    const indices: number[] = [];
    let cursor = 0;
    while ((cursor = value.indexOf(query, cursor)) !== -1) { indices.push(cursor); cursor += query.length; }
    setMatchCount(indices.length);
    if (!indices.length) { setMatchIndex(-1); return; }
    const at = backwards ? indices.filter(index => index < from).at(-1) : indices.find(index => index >= from);
    const index = at ?? (backwards ? indices.at(-1) : indices[0])!;
    setMatchIndex(indices.indexOf(index));
    if (focusEditor && input.current) {
      input.current.focus();
      input.current.setSelectionRange(sourceToDomOffset(value, index), sourceToDomOffset(value, index + query.length));
      selection.current = { start: index, end: index + query.length };
    }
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
    pendingSelection.current = { start, end };
    remember(next);
  }, [remember]);

  // Restore the cursor before paint, so later clicks and keypresses always win.
  useLayoutEffect(() => {
    const range = pendingSelection.current;
    pendingSelection.current = null;
    if (!range || !input.current) return;
    input.current.focus();
    input.current.setSelectionRange(sourceToDomOffset(value, range.start), sourceToDomOffset(value, range.end));
    selection.current = range;
  }, [value, preview, findOpen]);

  function togglePreview() {
    if (preview) {
      pendingSelection.current = previewPosition.current;
    } else if (input.current) {
      // Read the live selection before focus moves and the textarea unmounts.
      const { selectionStart, selectionEnd, scrollTop } = input.current;
      previewPosition.current = {
        start: domToSourceOffset(value, selectionStart),
        end: domToSourceOffset(value, selectionEnd),
        scrollTop,
      };
      previewButton.current?.focus({ preventScroll: true });
    }
    setPreview(!preview);
  }

  useLayoutEffect(() => {
    if (!preview && input.current) input.current.scrollTop = previewPosition.current.scrollTop;
  }, [preview]);

  function closeFind() {
    if (preview) previewButton.current?.focus();
    else pendingSelection.current = selection.current;
    setFindOpen(false);
  }

  const replaceCurrent = useCallback(() => {
    const { start, end } = selection.current;
    if (!findText || value.slice(start, end) !== findText) { updateSearchMatch(findText); return; }
    const next = value.slice(0, start) + replaceText + value.slice(end);
    replaceRange(next, start, start + replaceText.length);
    requestAnimationFrame(() => updateSearchMatch(findText, start + replaceText.length));
  }, [findText, replaceText, value, replaceRange, updateSearchMatch]);

  const replaceAll = useCallback(() => {
    if (!findText) return;
    const next = value.split(findText).join(replaceText);
    if (next !== value) replaceRange(next, 0, 0);
    setMatchCount(0); setMatchIndex(-1);
  }, [findText, replaceText, value, replaceRange]);

  const sortCsv = useCallback((column: number, direction: 'asc' | 'desc') => {
    if (!csvCanSort) return;
    const records = csvRecords;
    if (records.length !== csvRows.length || !records[0]) return;
    const data = records.slice(1).map((record, index) => ({ record, row: csvRows[index + 1], index }));
    const sorted = [...data].sort((a, b) => {
      const order = (a.row[column] || '').localeCompare(b.row[column] || '', undefined, { sensitivity: 'base', numeric: true });
      return (direction === 'asc' ? order : -order) || a.index - b.index;
    });
    const next = records[0].raw + records[0].ending + sorted.map((item, index) => item.record.raw + (records[index + 1]?.ending || '')).join('');
    if (next !== value) remember(next);
    setSortColumn(column);
    setSortDirection(direction);
    setSortSnapshot(next);
  }, [csvCanSort, csvRecords, csvRows, value, remember]);

  const runAction = useCallback((action: Action) => {
    const current = input.current;
    const start = current ? domToSourceOffset(value, current.selectionStart) : selection.current.start;
    const end = current ? domToSourceOffset(value, current.selectionEnd) : selection.current.end;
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
    const cursor = Math.min(selection.current.start, next.length);
    pendingSelection.current = { start: cursor, end: cursor };
    onChange(next);
  }, [onChange]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && findOpen) {
      event.preventDefault();
      closeFind();
      return;
    }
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
      togglePreview();
    } else if (key === 'f' || key === 'h') {
      event.preventDefault();
      if (findOpen) findField.current?.select();
      else setFindOpen(true);
    }
  };

  const rememberSelection = (event: SyntheticEvent<HTMLTextAreaElement>) => {
    const start = event.currentTarget.selectionStart, end = event.currentTarget.selectionEnd;
    selection.current = { start: domToSourceOffset(value, start), end: domToSourceOffset(value, end) };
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
      <button className={`writing-editor-tool${findOpen ? ' is-active' : ''}`} type="button" data-editor-action="find" aria-label={t('Find and replace', '查找和替换')} title={t('Find and replace (Ctrl+F)', '查找和替换 (Ctrl+F)')} onMouseDown={event => event.preventDefault()} onClick={() => findOpen ? closeFind() : setFindOpen(true)}><Search size={16} strokeWidth={1.8}/><Replace className="writing-editor-replace-icon" size={12}/></button>
      <div className="writing-editor-tool-group">
        <button className="writing-editor-tool" type="button" data-editor-action="undo" aria-label={t('Undo', '撤销')} aria-keyshortcuts="Control+Z Meta+Z" title={`${t('Undo', '撤销')}（⌘/Ctrl Z）`} disabled={!canUndo} onMouseDown={event => event.preventDefault()} onClick={() => moveHistory(-1)}><Undo2 size={16} strokeWidth={1.8}/></button>
        <button className="writing-editor-tool" type="button" data-editor-action="redo" aria-label={t('Redo', '重做')} aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z Control+Y" title={`${t('Redo', '重做')}（⌘/Ctrl Shift Z）`} disabled={!canRedo} onMouseDown={event => event.preventDefault()} onClick={() => moveHistory(1)}><Redo2 size={16} strokeWidth={1.8}/></button>
      </div>
      <button className={`writing-editor-preview-toggle${preview ? ' is-active' : ''}`} type="button" data-editor-action="preview" aria-pressed={preview} aria-keyshortcuts="Control+Shift+P Meta+Shift+P" aria-label={preview ? t('Return to editing', '返回编辑') : t('Open formatted preview', '打开格式化预览')} onMouseDown={event => event.preventDefault()} ref={previewButton} onClick={togglePreview} onKeyDown={event => {
        if (preview && (event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'p') {
          event.preventDefault();
          togglePreview();
        }
      }}>
        {preview ? <><EyeOff size={15}/> {t('Edit', '编辑')}</> : <><Eye size={15}/> {t('Preview', '预览')}</>}
      </button>
    </div>

    {findOpen && <div className="writing-editor-find" role="search" aria-label={t('Find and replace', '查找和替换')}>
      <input ref={findField} autoFocus className="writing-editor-find-input" value={findText} onChange={event => { setFindText(event.target.value); updateSearchMatch(event.target.value, 0, false, false); }} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); updateSearchMatch(findText, selection.current.end, event.shiftKey); } if (event.key === 'Escape') closeFind(); }} placeholder={t('Find', '查找')} aria-label={t('Find', '查找')} />
      <span className="writing-editor-find-count" aria-live="polite">{matchCount ? `${matchIndex + 1}/${matchCount}` : findText ? t('No matches', '无匹配项') : ''}</span>
      <button type="button" aria-label={t('Previous match', '上一个匹配项')} onClick={() => updateSearchMatch(findText, selection.current.start, true)}><ChevronUp size={15}/></button>
      <button type="button" aria-label={t('Next match', '下一个匹配项')} onClick={() => updateSearchMatch(findText, selection.current.end)}><ChevronDown size={15}/></button>
      <input value={replaceText} onChange={event => setReplaceText(event.target.value)} placeholder={t('Replace with', '替换为')} aria-label={t('Replace with', '替换为')} onKeyDown={event => { if (event.key === 'Escape') closeFind(); }} />
      <button type="button" onClick={replaceCurrent} disabled={!matchCount}>{t('Replace', '替换')}</button>
      <button type="button" onClick={replaceAll} disabled={!matchCount}>{t('Replace all', '全部替换')}</button>
      <button type="button" aria-label={t('Close find', '关闭查找')} onClick={closeFind}>×</button>
    </div>}
    <div className={`writing-editor-workspace${preview ? ' is-preview' : ''}`}>
      {!preview
        ? <textarea
            ref={input}
            className="writing-editor-input"
            aria-label={`${path} ${t('text content', '文本内容')}`}
            spellCheck
            value={value}
            onChange={event => remember(event.currentTarget.value.replace(/\r\n|\r|\n/g, lineEnding))}
            onKeyDown={handleKeyDown}
            onSelect={rememberSelection}
            onClick={rememberSelection}
            onKeyUp={rememberSelection}
            placeholder={t('Start writing your thoughts here…', '从这里开始写下想法…')}
          />
        : isCSV
          ? <div className="writing-editor-preview writing-editor-csv-preview" aria-label={t('CSV preview', 'CSV 预览')}>
              {!!csvHeaders.length && <div className="writing-editor-csv-sort"><label>{t('Sort rows by', '排序列')} <select aria-label={t('Sort rows by', '排序列')} value={sortColumn} onChange={event => setSortColumn(Number(event.target.value))}>{csvHeaders.map((header, index) => <option value={index} key={index}>{header.replace(/^\uFEFF/, '') || `${t('Column', '列')} ${index + 1}`}</option>)}</select></label><button type="button" aria-pressed={sortSnapshot === value && sortDirection === 'asc'} disabled={!csvCanSort} onClick={() => sortCsv(sortColumn, 'asc')}>{t('Ascending', '升序')}</button><button type="button" aria-pressed={sortSnapshot === value && sortDirection === 'desc'} disabled={!csvCanSort} onClick={() => sortCsv(sortColumn, 'desc')}>{t('Descending', '降序')}</button></div>}
              <table><tbody>{csvRows.map((row, ri) => <tr key={ri}>{row.map((cell, ci) => <td key={ci}>{cell}</td>)}</tr>)}</tbody></table>
            </div>
          : isMarkdown
            ? <article className="writing-editor-preview markdown-body" aria-label={t('Formatted preview', '格式化预览')} dangerouslySetInnerHTML={{ __html: safePreview }} />
            : <pre className="writing-editor-preview writing-editor-plain-preview" aria-label={t('Plain text preview', '纯文本预览')}>{value}</pre>}
    </div>
    {documentId && selectedText.trim() && !isCSV && <div className="writing-editor-suggest"><Suggest key={`${documentId}:${selection.current.start}:${selection.current.end}:${selectedText}`} documentId={documentId} selection={selectedText} kind="text" onAccept={replacement => {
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
