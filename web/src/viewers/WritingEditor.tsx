import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type SyntheticEvent } from 'react';
import { defaultKeymap, history as markdownHistory, historyKeymap, invertedEffects, redo, redoDepth, undo, undoDepth } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';
import { Table } from '@lezer/markdown';
import { Annotation, Compartment, EditorSelection, EditorState, StateField, Text, Transaction } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, keymap, placeholder, type DecorationSet } from '@codemirror/view';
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
const externalMarkdownChange = Annotation.define<boolean>();
const hintCompartment = new Compartment();
const markdownStyleCompartment = new Compartment();
const markdownLineSeparatorCompartment = new Compartment();

// With a CRLF facet, CodeMirror can receive a browser paste as one line
// containing literal LFs. Restore logical lines before Markdown parses them.
const markdownInputLines = EditorState.transactionFilter.of(tr => {
  if (!tr.docChanged || tr.startState.lineBreak === '\n' || !tr.isUserEvent('input')) return tr;
  const changes: { from: number; to: number; insert: Text }[] = [];
  let replacesDocument = false;
  tr.changes.iterChanges((from, to, start, end, inserted) => {
    const lines = inserted.toJSON();
    if (!lines.some(line => line.includes('\n'))) return;
    changes.push({ from: start, to: end, insert: Text.of(lines.flatMap(line => line.split('\n'))) });
    replacesDocument = from === 0 && to === tr.startState.doc.length;
  });
  if (!changes.length) return tr;
  return [tr, {
    sequential: true, changes, selection: tr.newSelection,
    // A complete replacement adopts the pasted line endings. Partial
    // edits retain the surrounding file's separator.
    effects: replacesDocument ? markdownLineSeparatorCompartment.reconfigure(EditorState.lineSeparator.of('\n')) : [],
  }];
});

const markdownSeparatorHistory = invertedEffects.of(tr =>
  tr.startState.lineBreak === tr.state.lineBreak ? [] :
    [markdownLineSeparatorCompartment.reconfigure(EditorState.lineSeparator.of(tr.startState.lineBreak))]);
const markdownSyntaxNodes = new Set([
  'HeaderMark', 'ListMark', 'QuoteMark', 'LinkMark', 'CodeMark',
  'EmphasisMark', 'StrongEmphasisMark',
]);
const markdownContentClasses: Record<string, string> = {
  Emphasis: 'cm-markdown-emphasis',
  StrongEmphasis: 'cm-markdown-strong',
  Link: 'cm-markdown-link',
  CodeText: 'cm-markdown-code-block',
};

function normalizeEditorText(text: string) {
  return text.replace(/\r\n?/gu, '\n');
}

function detectLineSeparator(text: string) {
  return text.match(/\r\n|\r|\n/u)?.[0] || '\n';
}

function textWithLineSeparator(text: string, separator: string) {
  return normalizeEditorText(text).replace(/\n/gu, separator);
}

function documentKey(path: string, documentId?: string) {
  return JSON.stringify([documentId ?? null, path]);
}

function minimalChange(current: string, next: string) {
  let from = 0;
  while (from < current.length && from < next.length && current.charCodeAt(from) === next.charCodeAt(from)) from += 1;
  if (from > 0 && from < current.length && current.charCodeAt(from) >= 0xdc00 && current.charCodeAt(from) <= 0xdfff) from -= 1;

  let currentTo = current.length;
  let nextTo = next.length;
  while (currentTo > from && nextTo > from && current.charCodeAt(currentTo - 1) === next.charCodeAt(nextTo - 1)) {
    currentTo -= 1;
    nextTo -= 1;
  }
  if (currentTo < current.length && current.charCodeAt(currentTo) >= 0xdc00 && current.charCodeAt(currentTo) <= 0xdfff) {
    currentTo += 1;
    nextTo += 1;
  }

  return { from, to: currentTo, insert: next.slice(from, nextTo) };
}

type MarkdownTableCell = { from: number; to: number; text: string };
type MarkdownTableRow = { header: boolean; cells: MarkdownTableCell[] };

class MarkdownTableWidget extends WidgetType {
  constructor(readonly from: number, readonly to: number, readonly rows: MarkdownTableRow[]) {
    super();
  }

  eq(other: WidgetType) {
    if (!(other instanceof MarkdownTableWidget) || this.from !== other.from || this.to !== other.to || this.rows.length !== other.rows.length) return false;
    return this.rows.every((row, rowIndex) => {
      const otherRow = other.rows[rowIndex];
      return row.header === otherRow.header && row.cells.length === otherRow.cells.length && row.cells.every((cell, cellIndex) => {
        const otherCell = otherRow.cells[cellIndex];
        return cell.from === otherCell.from && cell.to === otherCell.to && cell.text === otherCell.text;
      });
    });
  }

  toDOM(view: EditorView) {
    const wrapper = document.createElement('div');
    wrapper.className = 'cm-markdown-table-widget';
    const table = document.createElement('table');
    table.className = 'cm-markdown-table';
    table.setAttribute('aria-label', 'Markdown table');
    const head = document.createElement('thead');
    const body = document.createElement('tbody');

    for (const row of this.rows) {
      const tr = document.createElement('tr');
      row.cells.forEach((sourceCell, index) => {
        const cell = document.createElement(row.header ? 'th' : 'td');
        cell.className = 'cm-markdown-table-cell';
        cell.dataset.markdownTableCell = 'true';
        cell.tabIndex = 0;
        cell.textContent = sourceCell.text;
        cell.setAttribute('aria-label', `${row.header ? 'Header' : 'Table'} cell ${index + 1}: ${sourceCell.text || 'empty'}`);
        const activate = (event: Event) => {
          event.preventDefault();
          event.stopPropagation();
          view.dispatch({ selection: EditorSelection.cursor(sourceCell.from), scrollIntoView: true });
          view.focus();
        };
        cell.addEventListener('click', activate);
        cell.addEventListener('keydown', event => {
          const key = (event as KeyboardEvent).key;
          if (key === 'Enter' || key === ' ') activate(event);
        });
        tr.append(cell);
      });
      (row.header ? head : body).append(tr);
    }

    if (head.childElementCount) table.append(head);
    table.append(body);
    wrapper.append(table);
    return wrapper;
  }

  ignoreEvent(event: Event) {
    return event.target instanceof Element && event.target.closest('[data-markdown-table-cell]') !== null;
  }
}

function markdownDecorations(state: EditorState): DecorationSet {
  const ranges: { from: number; to: number; value: Decoration }[] = [];
  const lineClasses = new Map<number, Set<string>>();
  const activeLine = state.doc.lineAt(state.selection.main.head);

  const addLineClass = (lineNumber: number, className: string) => {
    const classes = lineClasses.get(lineNumber) || new Set<string>();
    classes.add(className);
    lineClasses.set(lineNumber, classes);
  };
  const addBlockLines = (from: number, to: number, className: string) => {
    let line = state.doc.lineAt(from);
    while (true) {
      addLineClass(line.number, className);
      if (line.to >= to || line.number >= state.doc.lines) break;
      line = state.doc.line(line.number + 1);
    }
  };

  syntaxTree(state).iterate({
    enter(node) {
      if (node.name === 'Table') {
        const tableNode = node.node;
        const rows: MarkdownTableRow[] = [];
        for (let row = tableNode.firstChild; row; row = row.nextSibling) {
          if (row.name !== 'TableHeader' && row.name !== 'TableRow') continue;
          const cells: MarkdownTableCell[] = [];
          for (let cell = row.firstChild; cell; cell = cell.nextSibling) {
            if (cell.name === 'TableCell') cells.push({ from: cell.from, to: cell.to, text: state.sliceDoc(cell.from, cell.to) });
          }
          rows.push({ header: row.name === 'TableHeader', cells });
        }
        const columnCount = rows[0]?.cells.length || 0;
        const completeRows = rows.length > 0 && rows[0].header && columnCount > 0 && rows.every(row => row.cells.length === columnCount);
        const selectionIntersects = state.selection.ranges.some(range => range.from <= node.to && range.to >= node.from);
        if (completeRows && !selectionIntersects) {
          ranges.push({
            from: node.from,
            to: node.to,
            value: Decoration.replace({ widget: new MarkdownTableWidget(node.from, node.to, rows), block: true }),
          });
          return false;
        }
      }

      const heading = /^(?:ATX|Setext)Heading([1-6])$/u.exec(node.name);
      if (heading) addLineClass(state.doc.lineAt(node.from).number, `cm-markdown-heading-${heading[1]}`);
      if (node.name === 'ListItem') addLineClass(state.doc.lineAt(node.from).number, 'cm-markdown-list-item');
      if (node.name === 'Blockquote') addBlockLines(node.from, node.to, 'cm-markdown-blockquote');
      if (node.name === 'FencedCode') addBlockLines(node.from, node.to, 'cm-markdown-fenced-code');

      const contentClass = markdownContentClasses[node.name];
      if (contentClass && node.from < node.to) {
        ranges.push({ from: node.from, to: node.to, value: Decoration.mark({ class: contentClass }) });
      }
      if (markdownSyntaxNodes.has(node.name) && node.from < node.to) {
        const active = node.from <= activeLine.to && node.to >= activeLine.from;
        const className = active ? 'cm-markdown-syntax cm-markdown-syntax-active' : 'cm-markdown-syntax';
        ranges.push({ from: node.from, to: node.to, value: Decoration.mark({ class: className }) });
      }
    },
  });

  for (const [lineNumber, classes] of lineClasses) {
    const line = state.doc.line(lineNumber);
    ranges.push({ from: line.from, to: line.from, value: Decoration.line({ class: [...classes].join(' ') }) });
  }
  return Decoration.set(ranges, true);
}

const markdownDecorationField = StateField.define<DecorationSet>({
  create: markdownDecorations,
  update(decorations, transaction) {
    return transaction.docChanged || transaction.selection ? markdownDecorations(transaction.state) : decorations;
  },
  provide: field => EditorView.decorations.from(field),
});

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
  const markdownMount = useRef<HTMLDivElement>(null);
  const markdownView = useRef<EditorView | null>(null);
  const markdownIdentity = useRef('');
  const composing = useRef(false);
  const pendingMarkdownSync = useRef(false);
  const reconcileMarkdownRef = useRef<() => void>(() => {});
  const markdownCommands = useRef<{ format: (action: Action) => void; togglePreview: () => void }>({
    format: () => {}, togglePreview: () => {},
  });
  const selection = useRef({ start: 0, end: 0 });
  const history = useRef<History>({ values: [value], index: 0 });
  const [, setHistoryVersion] = useState(0);
  const [preview, setPreview] = useState(false);
  const [sourceMode, setSourceMode] = useState(false);
  const [selectedText, setSelectedText] = useState('');
  const isMarkdown = ['md', 'markdown'].includes(extensionOf(path));
  const emptyHint = t('Start writing…', '开始写作…');
  const markdownProps = useRef({ value, path, documentId, onChange, sourceMode, emptyHint });
  markdownProps.current = { value, path, documentId, onChange, sourceMode, emptyHint };
  const counts = useMemo(() => countsOf(value), [value]);
  const safePreview = useMemo(() => {
    const html = marked.parse(value, { gfm: true, breaks: false }) as string;
    return DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
  }, [value]);

  useEffect(() => {
    if (isMarkdown) return;
    const current = history.current;
    if (current.values[current.index] !== value) {
      history.current = { values: [value], index: 0 };
      setHistoryVersion(version => version + 1);
    }
  }, [isMarkdown, value]);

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
    const view = isMarkdown ? markdownView.current : null;
    if (view) {
      const state = view.state;
      const change = minimalChange(state.doc.toString(), normalizeEditorText(next));
      const separator = state.facet(EditorState.lineSeparator) || '\n';
      view.dispatch({
        ...(change.from !== change.to || change.insert ? {
          changes: { from: change.from, to: change.to, insert: textWithLineSeparator(change.insert, separator) },
        } : {}),
        selection: EditorSelection.range(start, end),
        scrollIntoView: true,
        annotations: Transaction.userEvent.of('input.format'),
      });
      return;
    }

    remember(next);
    requestAnimationFrame(() => {
      const editor = input.current;
      if (!editor) return;
      editor.focus();
      editor.setSelectionRange(start, end);
      selection.current = { start, end };
    });
  }, [isMarkdown, remember]);

  const runAction = useCallback((action: Action) => {
    const view = isMarkdown ? markdownView.current : null;
    const current = input.current;
    const currentText = view?.state.doc.toString() ?? value;
    const mainSelection = view?.state.selection.main;
    const start = mainSelection?.from ?? current?.selectionStart ?? selection.current.start;
    const end = mainSelection?.to ?? current?.selectionEnd ?? selection.current.end;
    const selected = currentText.slice(start, end);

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
  }, [isMarkdown, replaceRange, value]);

  const moveHistory = useCallback((direction: -1 | 1) => {
    const view = isMarkdown ? markdownView.current : null;
    if (view) {
      (direction < 0 ? undo : redo)(view);
      return;
    }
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
  }, [isMarkdown, onChange]);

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

  const markdownState = isMarkdown ? markdownView.current?.state : undefined;
  const canUndo = markdownState ? undoDepth(markdownState) > 0 : history.current.index > 0;
  const canRedo = markdownState ? redoDepth(markdownState) > 0 : history.current.index < history.current.values.length - 1;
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

  markdownCommands.current = {
    format: runAction,
    togglePreview: () => setPreview(open => !open),
  };

  const createMarkdownEditorState = useCallback((text: string, rawSource: boolean) => EditorState.create({
    doc: text,
    extensions: [
      markdown({ extensions: [Table] }),
      EditorView.lineWrapping,
      hintCompartment.of(placeholder(markdownProps.current.emptyHint)),
      EditorState.tabSize.of(2),
      markdownHistory(),
      keymap.of([
        { key: 'Mod-b', run: () => { markdownCommands.current.format('bold'); return true; } },
        { key: 'Mod-i', run: () => { markdownCommands.current.format('italic'); return true; } },
        { key: 'Mod-Shift-p', run: () => { markdownCommands.current.togglePreview(); return true; } },
        ...historyKeymap,
        ...defaultKeymap,
      ]),
      markdownLineSeparatorCompartment.of(EditorState.lineSeparator.of(detectLineSeparator(text))),
      markdownInputLines,
      markdownSeparatorHistory,
      markdownStyleCompartment.of(rawSource ? [] : [markdownDecorationField]),
      EditorView.contentAttributes.of({ 'aria-label': `${markdownProps.current.path} text content` }),
      EditorView.updateListener.of(update => {
        const external = update.transactions.some(transaction => transaction.annotation(externalMarkdownChange) === true);
        if (update.docChanged && !external) markdownProps.current.onChange(update.state.sliceDoc());
        if (update.docChanged || update.selectionSet) {
          const range = update.state.selection.main;
          selection.current = { start: range.from, end: range.to };
          setSelectedText(update.state.sliceDoc(range.from, range.to));
          setHistoryVersion(version => version + 1);
        }
      }),
      EditorView.domEventHandlers({
        compositionstart: () => { composing.current = true; return false; },
        compositionend: () => {
          composing.current = false;
          if (pendingMarkdownSync.current) {
            pendingMarkdownSync.current = false;
            requestAnimationFrame(() => reconcileMarkdownRef.current());
          }
          return false;
        },
      }),
    ],
  }), [setHistoryVersion, setSelectedText]);

  const reconcileMarkdown = useCallback(() => {
    const view = markdownView.current;
    if (!isMarkdown || !view) return;
    if (composing.current) {
      pendingMarkdownSync.current = true;
      return;
    }

    const props = markdownProps.current;
    const identity = documentKey(props.path, props.documentId);
    if (identity !== markdownIdentity.current) {
      markdownIdentity.current = identity;
      view.setState(createMarkdownEditorState(props.value, props.sourceMode));
      selection.current = { start: 0, end: 0 };
      setSelectedText('');
      setHistoryVersion(version => version + 1);
      return;
    }

    if (view.state.sliceDoc() === props.value) return;
    const separator = view.state.facet(EditorState.lineSeparator) || '\n';
    const change = minimalChange(view.state.doc.toString(), normalizeEditorText(props.value));
    view.dispatch({
      ...(change.from !== change.to || change.insert ? {
        changes: { from: change.from, to: change.to, insert: textWithLineSeparator(change.insert, separator) },
      } : {}),
      effects: markdownLineSeparatorCompartment.reconfigure(EditorState.lineSeparator.of(detectLineSeparator(props.value))),
      annotations: [Transaction.addToHistory.of(false), externalMarkdownChange.of(true)],
    });
  }, [createMarkdownEditorState, isMarkdown, setHistoryVersion, setSelectedText]);
  reconcileMarkdownRef.current = reconcileMarkdown;

  useLayoutEffect(() => {
    if (!isMarkdown || !markdownMount.current) return;
    const props = markdownProps.current;
    const identity = documentKey(props.path, props.documentId);
    const view = new EditorView({ state: createMarkdownEditorState(props.value, props.sourceMode), parent: markdownMount.current });
    markdownView.current = view;
    if (!props.documentId && !props.value) view.focus();
    markdownIdentity.current = identity;
    return () => {
      view.destroy();
      if (markdownView.current === view) markdownView.current = null;
      markdownIdentity.current = '';
    };
  }, [createMarkdownEditorState, isMarkdown]);

  useEffect(() => {
    if (!isMarkdown || !markdownView.current) return;
    if (composing.current) {
      pendingMarkdownSync.current = true;
      return;
    }
    reconcileMarkdown();
  }, [documentId, isMarkdown, path, reconcileMarkdown, value]);

  useEffect(() => {
    const view = markdownView.current;
    if (!isMarkdown || !view) return;
    view.dispatch({ effects: markdownStyleCompartment.reconfigure(sourceMode ? [] : [markdownDecorationField]) });
  }, [isMarkdown, sourceMode]);

  useEffect(() => {
    markdownView.current?.dispatch({ effects: hintCompartment.reconfigure(placeholder(emptyHint)) });
  }, [emptyHint]);

  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) return;
    const exit = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || composing.current || event.defaultPrevented) return;
      if (document.querySelector('dialog[open], [role="dialog"], .modal-card, .search-modal')) return;
      // CodeMirror handles Escape on a selection before a bubbling listener can see it.
      event.preventDefault();
      event.stopPropagation();
      setFocused(false);
    };
    window.addEventListener('keydown', exit, true);
    return () => window.removeEventListener('keydown', exit, true);
  }, [focused]);

  return <section className={focused ? 'writing-editor is-focused' : 'writing-editor'} data-selection={Boolean(selectedText) || preview || sourceMode} aria-label={`${t('Edit', '编辑')} ${path}`}>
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
      {isMarkdown && <button className={`writing-editor-preview-toggle${sourceMode ? ' is-active' : ''}`} type="button" data-editor-action="source" aria-pressed={sourceMode} aria-label={sourceMode ? t('Return to styled Markdown', '返回样式编辑') : t('Show Markdown source', '显示 Markdown 源码')} onMouseDown={event => event.preventDefault()} onClick={() => setSourceMode(open => !open)}>
        <Code2 size={15}/> {sourceMode ? t('Styled', '样式') : t('Source', '源码')}
      </button>}
      <button className={`writing-editor-preview-toggle${preview ? ' is-active' : ''}`} type="button" data-editor-action="preview" aria-pressed={preview} aria-keyshortcuts="Control+Shift+P Meta+Shift+P" aria-label={preview ? t('Return to editing', '返回编辑') : t('Open formatted preview', '打开格式化预览')} onMouseDown={event => event.preventDefault()} onClick={() => setPreview(open => !open)}>
        {preview ? <><EyeOff size={15}/> {t('Edit', '编辑')}</> : <><Eye size={15}/> {t('Preview', '预览')}</>}
      </button>
    </div>

    <div className={`writing-editor-workspace${preview ? ' is-preview' : ''}`}>
      {isMarkdown && <div ref={markdownMount} className="writing-editor-codemirror" aria-label={`${path} ${t('text content', '文本内容')}`} hidden={preview} />}
      {!isMarkdown && !preview && <textarea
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
      />}
      {preview && <article className="writing-editor-preview markdown-body" aria-label={t('Formatted preview', '格式化预览')} dangerouslySetInnerHTML={{ __html: safePreview }} />}
    </div>
    {documentId && selectedText.trim() && <div className="writing-editor-suggest"><Suggest key={`${documentId}:${selection.current.start}:${selection.current.end}:${selectedText}`} documentId={documentId} selection={selectedText} kind="text" onAccept={replacement => {
      const { start, end } = selection.current;
      const view = isMarkdown ? markdownView.current : null;
      if (view) {
        if (view.state.sliceDoc(start, end) !== selectedText) return;
        const inserted = normalizeEditorText(replacement);
        const separator = view.state.facet(EditorState.lineSeparator) || '\n';
        view.dispatch({
          changes: { from: start, to: end, insert: textWithLineSeparator(inserted, separator) },
          selection: EditorSelection.cursor(start + inserted.length),
          scrollIntoView: true,
          annotations: Transaction.userEvent.of('input.format'),
        });
        return;
      }
      if (value.slice(start, end) !== selectedText) return;
      replaceRange(value.slice(0, start) + replacement + value.slice(end), start, start + replacement.length);
      setSelectedText(replacement);
    }}/></div>}
    <div className="writing-editor-status">
      <button type="button" className="document-button" aria-pressed={focused}
        onMouseDown={event => event.preventDefault()} onClick={() => setFocused(value => !value)}>
        {focused ? t('Exit focus · Esc', '退出专注 · Esc') : t('Focus mode', '专注写作')}
      </button>
      <div className="writing-editor-count" aria-live="polite">
        <span>{counts.words.toLocaleString()} {t('words', '词')}</span>
        <span className="writing-editor-separator">·</span>
        <span>{counts.characters.toLocaleString()} {t('characters', '字')}</span>
      </div>
    </div>

    <div className="writing-editor-footer">
      <span>{isMarkdown ? 'Markdown' : extensionOf(path).toUpperCase() || t('Plain text', '纯文本')}</span>
      <span>⌘/Ctrl Z {t('Undo', '撤销')} <span className="writing-editor-separator">·</span> ⌘/Ctrl Shift P {t('Preview', '预览')}</span>
    </div>
  </section>;
}
