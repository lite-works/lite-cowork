import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useEditorText } from './language';
import JSZip from 'jszip';
import { Suggest } from './Suggest';
import './office-editor.css';

export type OfficeKind = 'docx' | 'pptx' | 'xlsx';

function officeError(message: string, t: ReturnType<typeof useEditorText>) {
  const known: Record<string, [string, string]> = {
    '无法读取 Office 文件': ['Could not read the Office file.', '无法读取 Office 文件'],
    '保存编辑失败': ['Could not save the edit.', '保存编辑失败'],
    '找不到需要更新的 Office XML 内容': ['Could not find the Office XML entry to update.', '找不到需要更新的 Office XML 内容'],
    '找不到需要更新的文字片段': ['Could not find the text run to update.', '找不到需要更新的文字片段'],
    '为保护本地文件安全，不支持包含 DOCTYPE 的 Office XML': ['Office XML containing a DOCTYPE is not supported for local file safety.', '为保护本地文件安全，不支持包含 DOCTYPE 的 Office XML'],
    'Office XML 内容无效或无法解析': ['Office XML is invalid or could not be parsed.', 'Office XML 内容无效或无法解析'],
    '工作簿中缺少 xl/workbook.xml': ['The workbook is missing xl/workbook.xml.', '工作簿中缺少 xl/workbook.xml'],
    '工作簿中没有可读取的工作表': ['The workbook contains no readable worksheets.', '工作簿中没有可读取的工作表'],
    '工作表 XML 缺少 sheetData': ['The worksheet XML is missing sheetData.', '工作表 XML 缺少 sheetData'],
    '单元格地址无效': ['Invalid cell address.', '单元格地址无效'],
  };
  const pair = known[message];
  if (pair) return t(pair[0], pair[1]);
  const missing = /^文件中未找到 (DOCX|PPTX) 正文 XML$/.exec(message);
  return missing ? t(`No ${missing[1]} body XML was found in the file.`, `文件中未找到 ${missing[1]} 正文 XML`) : message;
}

export function OfficeDocumentEditor({
  kind,
  bytes,
  onChange,
  registerFlush,
  onPendingChange,
  documentId,
  saving = false,
  readOnly = false,
}: {
  kind: OfficeKind;
  bytes: Uint8Array;
  onChange?: (updatedBytes: Uint8Array) => void;
  registerFlush?: (flush: () => Promise<Uint8Array>) => void;
  onPendingChange?: (pending: boolean) => void;
  documentId?: string;
  saving?: boolean;
  readOnly?: boolean;
}) {
  const t = useEditorText();
  const [model, setModel] = useState<OfficeModel | null>(null);
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const zipRef = useRef<JSZip | null>(null);
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const lastEmittedRef = useRef<Uint8Array | null>(null);
  const currentBytesRef = useRef(bytes);
  const pendingRef = useRef(false);
  const pendingEditsRef = useRef(new Map<string, () => Promise<void>>());
  const editTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const failureRef = useRef<Error | null>(null);

  useEffect(() => {
    if (bytes === lastEmittedRef.current) {
      lastEmittedRef.current = null;
      return;
    }
    let active = true;
    setModel(null);
    setError('');
    zipRef.current = null;
    currentBytesRef.current = bytes;
    void (async () => {
      try {
        const zip = await JSZip.loadAsync(bytes.slice());
        const loaded = await loadOfficeModel(zip, kind);
        if (!active) return;
        zipRef.current = zip;
        setModel(loaded);
      } catch (cause) {
        if (!active) return;
        setError(cause instanceof Error ? cause.message : '无法读取 Office 文件');
      }
    })();
    return () => { active = false; };
  }, [bytes, kind]);

  const flush = useCallback(async () => {
    if (editTimerRef.current) clearTimeout(editTimerRef.current);
    editTimerRef.current = null;
    const edits = Array.from(pendingEditsRef.current.values());
    pendingEditsRef.current.clear();
    for (const edit of edits) await edit();
    await queueRef.current;
    if (failureRef.current) throw failureRef.current;
    pendingRef.current = false;
    onPendingChange?.(false);
    return currentBytesRef.current.slice();
  }, [bytes, onPendingChange]);
  useEffect(() => {
    registerFlush?.(flush);
    return () => registerFlush?.(async () => bytes.slice());
  }, [registerFlush, flush, bytes]);
  useEffect(() => () => {
    zipRef.current = null;
    if (editTimerRef.current) clearTimeout(editTimerRef.current);
    pendingEditsRef.current.clear();
    pendingRef.current = false;
  }, []);

  const commitXml = useCallback((path: string, mutate: (document: XMLDocument) => void) => {
    if (readOnly || !onChange) return Promise.resolve();
    const operation = queueRef.current.then(async () => {
      const zip = zipRef.current;
      const entry = zip?.file(path);
      if (!zip || !entry) throw new Error('找不到需要更新的 Office XML 内容');
      const document = parseXml(await entry.async('string'));
      mutate(document);
      zip.file(path, serializeXml(document));
      const updatedModel: OfficeModel = kind === 'xlsx'
        ? { type: 'workbook', sheets: await loadWorkbook(zip, true) }
        : await loadOfficeModel(zip, kind);
      const updatedBytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 3 } });
      if (zipRef.current !== zip) return; // The draft was closed or discarded.
      lastEmittedRef.current = updatedBytes;
      currentBytesRef.current = updatedBytes;
      setModel(updatedModel);
      onChange(updatedBytes);
    });
    const settled = operation.catch((cause) => {
      const failure = cause instanceof Error ? cause : new Error('保存编辑失败');
      failureRef.current = failure;
      setError(failure.message);
    });
    queueRef.current = settled;
    return settled.finally(() => setWorking(false));
  }, [kind, onChange, readOnly]);

  const commitTextRun = useCallback((path: string, id: string, text: string) => {
    setWorking(true);
    return commitXml(path, (document) => {
      const index = Number(id.slice(id.lastIndexOf(':') + 1));
      const runs = allElements(document, 't');
      const target = runs[index];
      if (!target) throw new Error('找不到需要更新的文字片段');
      target.textContent = text;
      const xmlSpace = 'http://www.w3.org/XML/1998/namespace';
      if (/^\s|\s$/.test(text)) target.setAttributeNS(xmlSpace, 'xml:space', 'preserve');
      else target.removeAttributeNS(xmlSpace, 'space');
    });
  }, [commitXml]);

  const commitCell = useCallback((sheetPath: string, address: string, text: string, formulaEntry = false) => {
    setWorking(true);
    return commitXml(sheetPath, (document) => updateCellXml(document, address, text, formulaEntry));
  }, [commitXml]);

  const scheduleEdit = useCallback((key: string, edit: () => Promise<void>) => {
    failureRef.current = null;
    setError('');
    pendingEditsRef.current.set(key, edit);
    pendingRef.current = true;
    onPendingChange?.(true);
    if (editTimerRef.current) clearTimeout(editTimerRef.current);
    editTimerRef.current = setTimeout(() => {
      editTimerRef.current = null;
      const edits = Array.from(pendingEditsRef.current.values());
      pendingEditsRef.current.clear();
      void Promise.all(edits.map(operation => operation())).then(() => {
        if (!pendingEditsRef.current.size && !failureRef.current) { pendingRef.current = false; onPendingChange?.(false); }
      });
    }, 180);
  }, [onPendingChange]);

  if (error && !model) return <div className="office-editor office-editor-error" data-testid="office-document-editor" data-office-kind={kind} role="alert"><strong>{t('Cannot open Office file', '无法打开 Office 文件')}</strong><span>{officeError(error, t)}</span></div>;
  if (!model) return <div className="office-editor office-editor-loading" data-testid="office-document-editor" data-office-kind={kind}>{t('Reading file…', '正在读取文件…')}</div>;

  return <div className="office-editor" data-testid="office-document-editor" data-office-kind={kind}>
    <div className="office-editor-topline">
      <span className="office-editor-kind">{kind === 'docx' ? t('Word document', 'WORD 文档') : kind === 'pptx' ? t('PowerPoint presentation', 'POWERPOINT 演示文稿') : t('Excel workbook', 'EXCEL 工作簿')}</span>
      <span className="office-editor-hint">{readOnly ? t('Read-only preview', '只读预览') : t('Local edits', '本地编辑')}</span>
      {working && <span className="office-editor-saving" role="status">{t('Updating file…', '正在更新文件…')}</span>}
    </div>
    {error && <div className="office-editor-error" role="alert">{officeError(error, t)}</div>}
      {kind === 'xlsx' && model.type === 'workbook'
      ? <WorkbookEditor model={model} readOnly={readOnly || saving} commitCell={commitCell} scheduleEdit={scheduleEdit} documentId={documentId}/>
      : model.type === 'texts' && kind !== 'xlsx'
        ? <TextDocumentEditor kind={kind} blocks={model.blocks} readOnly={readOnly || saving} commitTextRun={commitTextRun} scheduleEdit={scheduleEdit} documentId={documentId}/>
        : <div className="office-editor-empty">{t('No editable text found.', '没有找到可编辑的文本内容。')}</div>}
  </div>;
}

type TextRun = { id: string; value: string; bold: boolean; italic: boolean; startsLine: boolean };

function readRun(node: Element, id: string): TextRun {
  const run = node.parentElement;
  const properties = run && directChild(run, 'rPr');
  const enabled = (name: string) => {
    if (!properties) return false;
    const flag = directChild(properties, name);
    const value = flag ? flag.getAttribute('w:val') ?? '1' : properties.getAttribute(name);
    return value === '1' || value === 'true' || value === 'on';
  };
  return {
    id, value: node.textContent || '', bold: enabled('b'), italic: enabled('i'),
    startsLine: !run?.previousElementSibling || ['pPr', 'br'].includes(run.previousElementSibling.localName),
  };
}
type TextBlock = { id: string; title: (translate: ReturnType<typeof useEditorText>) => string; runs: TextRun[] };
type TextModel = { type: 'texts'; blocks: TextBlock[] };
type Cell = { address: string; type: string; value: string; formula: string | null };
type Sheet = { name: string; path: string; cells: Map<string, Cell>; rowCount: number; colCount: number };
type WorkbookModel = { type: 'workbook'; sheets: Sheet[] };
type OfficeModel = TextModel | WorkbookModel;

function parseXml(value: string) {
  if (/<!DOCTYPE/i.test(value)) throw new Error('为保护本地文件安全，不支持包含 DOCTYPE 的 Office XML');
  const document = new DOMParser().parseFromString(value, 'application/xml');
  if (document.getElementsByTagName('parsererror').length) throw new Error('Office XML 内容无效或无法解析');
  return document;
}

function serializeXml(document: XMLDocument) {
  return new XMLSerializer().serializeToString(document);
}

function allElements(node: Document | Element, localName: string) {
  return Array.from(node.getElementsByTagNameNS('*', localName));
}

function directChild(node: Element, localName: string) {
  return Array.from(node.children).find((child) => child.localName === localName) || null;
}

async function loadOfficeModel(zip: JSZip, kind: OfficeKind): Promise<OfficeModel> {
  if (kind === 'xlsx') return { type: 'workbook', sheets: await loadWorkbook(zip) };
  const paths = kind === 'docx'
    ? Object.keys(zip.files).filter(path => /^word\/(?:document|header\d+|footer\d+|footnotes|endnotes)\.xml$/i.test(path)).sort(naturalCompare)
    : await orderedSlidePaths(zip);
  if (!paths.length) throw new Error(`文件中未找到 ${kind.toUpperCase()} 正文 XML`);
  const blocks: TextBlock[] = [];
  for (const path of paths) {
    const entry = zip.file(path);
    if (!entry) continue;
    const document = parseXml(await entry.async('string'));
    if (kind === 'pptx') {
      const runs = allElements(document, 't').map((node, index) => readRun(node, path + ':' + index));
      const slideNumber = paths.indexOf(path) + 1;
      blocks.push({
        id: path,
        title: t => t(`Slide ${slideNumber}`, `第 ${slideNumber} 张幻灯片`),
        runs,
      });
      continue;
    }
    const paragraphs = allElements(document, 'p');
    const groupedRuns = new Map<Element, TextRun[]>();
    allElements(document, 't').forEach((node, runIndex) => {
      let paragraph: Element | null = node.parentElement;
      while (paragraph && paragraph.localName !== 'p') paragraph = paragraph.parentElement;
      if (!paragraph) return;
      const runs = groupedRuns.get(paragraph) || [];
      runs.push(readRun(node, path + ':' + runIndex));
      groupedRuns.set(paragraph, runs);
    });
    for (let paragraphIndex = 0; paragraphIndex < paragraphs.length; paragraphIndex += 1) {
      const runs = groupedRuns.get(paragraphs[paragraphIndex]) || [];
      if (!runs.length) continue;
      blocks.push({
        id: `${path}:${paragraphIndex}`,
        title: t => `${path === 'word/document.xml' ? t('Body', '正文') : path.replace('word/', '').replace('.xml', '')} · ${t('Paragraph', '段落')} ${paragraphIndex + 1}`,
        runs,
      });
    }
  }
  return { type: 'texts', blocks };
}

async function orderedSlidePaths(zip: JSZip) {
  const presentation = zip.file('ppt/presentation.xml');
  const rels = zip.file('ppt/_rels/presentation.xml.rels');
  if (!presentation || !rels) return Object.keys(zip.files).filter(path => /^ppt\/slides\/slide\d+\.xml$/i.test(path)).sort(naturalCompare);
  const orderDoc = parseXml(await presentation.async('string'));
  const relDoc = parseXml(await rels.async('string'));
  const targets = new Map<string, string>();
  for (const relation of allElements(relDoc, 'Relationship')) {
    const id = relation.getAttribute('Id');
    const target = relation.getAttribute('Target');
    if (id && target) targets.set(id, resolveZipPath('ppt', target));
  }
  const ordered: string[] = [];
  for (const item of allElements(orderDoc, 'sldId')) {
    const relId = item.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id')
      || Array.from(item.attributes).find(attr => attr.localName === 'id')?.value;
    const path = relId ? targets.get(relId) : undefined;
    if (path && zip.file(path)) ordered.push(path);
  }
  return ordered.length ? ordered : Object.keys(zip.files).filter(path => /^ppt\/slides\/slide\d+\.xml$/i.test(path)).sort(naturalCompare);
}

async function loadWorkbook(zip: JSZip, invalidateCalculatedValues = false): Promise<Sheet[]> {
  const workbookFile = zip.file('xl/workbook.xml');
  if (!workbookFile) throw new Error('工作簿中缺少 xl/workbook.xml');
  const workbook = parseXml(await workbookFile.async('string'));
  const relFile = zip.file('xl/_rels/workbook.xml.rels');
  const relationships = relFile ? parseXml(await relFile.async('string')) : null;
  const targets = new Map<string, string>();
  if (relationships) {
    for (const relation of allElements(relationships, 'Relationship')) {
      const id = relation.getAttribute('Id');
      const target = relation.getAttribute('Target');
      if (id && target) targets.set(id, resolveZipPath('xl', target));
    }
  }
  const shared = await loadSharedStrings(zip);
  const sheets: Sheet[] = [];
  for (const item of allElements(workbook, 'sheet')) {
    const name = item.getAttribute('name') || `工作表 ${sheets.length + 1}`;
    const relId = item.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id')
      || Array.from(item.attributes).find((attr) => attr.localName === 'id')?.value;
    const path = relId ? targets.get(relId) : undefined;
    if (!path) continue;
    const file = zip.file(path);
    if (!file) continue;
    const document = parseXml(await file.async('string'));
    const cells = new Map<string, Cell>();
    let stale = false;
    for (const cellNode of allElements(document, 'c')) {
      const address = cellNode.getAttribute('r')?.toUpperCase();
      if (!address) continue;
      const coords = parseAddress(address);
      if (!coords) continue;
      if (coords.row > 1048576 || coords.col > 16384) throw new Error('Invalid Excel cell address');
      const type = cellNode.getAttribute('t') || 'n';
      const valueNode = directChild(cellNode, 'v');
      const formulaNode = directChild(cellNode, 'f');
      // Dependencies may cross sheets. Preserve formulas and remove cached
      // results so an independent spreadsheet reader recalculates them.
      if (invalidateCalculatedValues && formulaNode && valueNode) {
        valueNode.remove();
        stale = true;
      }
      const inlineNode = directChild(cellNode, 'is');
      let value = valueNode?.textContent || '';
      if (type === 's') {
        const sharedIndex = Number(value);
        value = Number.isInteger(sharedIndex) ? shared[sharedIndex] || '' : '';
      } else if (type === 'inlineStr') {
        value = inlineNode ? allElements(inlineNode, 't').map((node) => node.textContent || '').join('') : '';
      } else if (type === 'b') {
        value = value === '1' ? 'TRUE' : 'FALSE';
      }
      cells.set(address, { address, type, value, formula: formulaNode?.textContent ?? null });
    }
    if (stale) zip.file(path, serializeXml(document));
    sheets.push({ name, path, cells, rowCount: 1048576, colCount: 16384 });
  }
  if (!sheets.length) throw new Error('工作簿中没有可读取的工作表');
  return sheets;
}

async function loadSharedStrings(zip: JSZip) {
  const file = zip.file('xl/sharedStrings.xml');
  if (!file) return [] as string[];
  const document = parseXml(await file.async('string'));
  return allElements(document, 'si').map((item) => allElements(item, 't').map((node) => node.textContent || '').join(''));
}

function resolveZipPath(base: string, target: string) {
  const parts = (target.startsWith('/') ? target.slice(1) : `${base}/${target}`).split('/');
  const result: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') result.pop();
    else result.push(part);
  }
  return result.join('/');
}

function naturalCompare(a: string, b: string) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

function parseAddress(address: string) {
  const match = /^([A-Z]+)([1-9]\d*)$/.exec(address);
  if (!match) return null;
  let col = 0;
  for (const char of match[1]) col = col * 26 + char.charCodeAt(0) - 64;
  return { col, row: Number(match[2]) };
}

function columnLabel(col: number) {
  let output = '';
  while (col > 0) {
    const remainder = (col - 1) % 26;
    output = String.fromCharCode(65 + remainder) + output;
    col = Math.floor((col - 1) / 26);
  }
  return output;
}

function getOrCreateCell(document: XMLDocument, address: string) {
  const sheetData = allElements(document, 'sheetData')[0];
  if (!sheetData) throw new Error('工作表 XML 缺少 sheetData');
  const existing = allElements(sheetData, 'c').find((cell) => cell.getAttribute('r')?.toUpperCase() === address);
  if (existing) return existing;
  const coords = parseAddress(address);
  if (!coords) throw new Error('单元格地址无效');
  const namespace = sheetData.namespaceURI;
  let row = Array.from(sheetData.children).find((item) => item.localName === 'row' && Number(item.getAttribute('r')) === coords.row) || null;
  if (!row) {
    row = document.createElementNS(namespace, 'row');
    row.setAttribute('r', String(coords.row));
    const nextRow = Array.from(sheetData.children).find((item) => item.localName === 'row' && Number(item.getAttribute('r')) > coords.row);
    sheetData.insertBefore(row, nextRow || null);
  }
  const cell = document.createElementNS(namespace, 'c');
  cell.setAttribute('r', address);
  const nextCell = Array.from(row.children).find((item) => {
    if (item.localName !== 'c') return false;
    const parsed = parseAddress(item.getAttribute('r') || '');
    return parsed !== null && parsed.col > coords.col;
  });
  row.insertBefore(cell, nextCell || null);
  return cell;
}

function updateCellXml(document: XMLDocument, address: string, input: string, formulaEntry: boolean) {
  const cell = getOrCreateCell(document, address);
  const formula = directChild(cell, 'f');
  const value = directChild(cell, 'v');
  const inline = directChild(cell, 'is');
  if (formulaEntry && input.startsWith('=')) {
    const nextFormula = formula || document.createElementNS(cell.namespaceURI, 'f');
    nextFormula.textContent = input.slice(1);
    for (const attribute of ['t', 'ref', 'si']) nextFormula.removeAttribute(attribute);
    if (!formula) cell.insertBefore(nextFormula, value || inline || null);
    value?.remove();
    inline?.remove();
    cell.removeAttribute('t');
    return;
  }
  formula?.remove();
  if (input === '') {
    value?.remove();
    inline?.remove();
    cell.removeAttribute('t');
    return;
  }
  const trimmed = input.trim();
  const numeric = input === trimmed && /^(?:[+-]?(?:0|[1-9]\d*)(?:\.\d*)?|[+-]?\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed) && Number.isFinite(Number(trimmed));
  if (numeric) {
    inline?.remove();
    cell.removeAttribute('t');
    const valueNode = value || document.createElementNS(cell.namespaceURI, 'v');
    valueNode.textContent = trimmed;
    if (!value) cell.appendChild(valueNode);
    return;
  }
  if (/^(true|false)$/i.test(input)) {
    inline?.remove();
    cell.setAttribute('t', 'b');
    const valueNode = value || document.createElementNS(cell.namespaceURI, 'v');
    valueNode.textContent = input.toLowerCase() === 'true' ? '1' : '0';
    if (!value) cell.appendChild(valueNode);
    return;
  }
  value?.remove();
  inline?.remove();
  cell.setAttribute('t', 'inlineStr');
  const inlineNode = document.createElementNS(cell.namespaceURI, 'is');
  const textNode = document.createElementNS(cell.namespaceURI, 't');
  textNode.textContent = input;
  if (/^\s|\s$/.test(input)) textNode.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:space', 'preserve');
  inlineNode.appendChild(textNode);
  cell.appendChild(inlineNode);
}

function TextDocumentEditor({
  kind,
  blocks,
  readOnly,
  commitTextRun,
  scheduleEdit,
  documentId,
}: {
  kind: 'docx' | 'pptx';
  blocks: TextBlock[];
  readOnly: boolean;
  commitTextRun: (path: string, id: string, text: string) => Promise<void>;
  scheduleEdit: (key: string, edit: () => Promise<void>) => void;
  documentId?: string;
}) {
  const t = useEditorText();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const fields = useRef(new Map<string, HTMLTextAreaElement>());
  const [activeRun, setActiveRun] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  // Keep unsaved keystrokes visible while a previous edit is being serialized.
  const runCount = blocks.reduce((count, block) => count + block.runs.length, 0);
  const pathFor = (id: string) => id.slice(0, id.lastIndexOf(':'));
  return <div className={`office-text-editor office-text-editor-${kind}`}>
    <div className="office-content-summary">
      <span>{blocks.length} {kind === 'pptx' ? t('slides', '张幻灯片') : t('paragraphs', '个文本段落')}</span>
      <i>·</i><span>{runCount} {t('text segments', '个文字片段')}</span>
      <span className="office-content-note">{t('Text view · Original layout stays in the file', '文本视图 · 原始版式保留在文件中')}</span>
    </div>
    {blocks.length ? <div className="office-text-blocks">
      {blocks.map((block) => <section className="office-text-block" key={block.id} data-testid={kind === 'pptx' ? 'office-slide' : undefined}>
        <header><span>{block.title(t)}</span>{block.runs.length > 1 && <small>{block.runs.length} {t('segments', '段文字')}</small>}</header>
        {block.runs.length > 1 && <div className="office-reading" role="group" aria-label={t('Text in context', '上下文')}>
          {block.runs.map(run => <span key={run.id}>
            {kind === 'pptx' && run.startsLine && run !== block.runs[0] && <br/>}
            <button type="button"
              className={activeRun === run.id ? 'active' : undefined}
              title={t('Go to text segment', '定位到文字片段')}
              style={{ fontWeight: run.bold ? 700 : 400, fontStyle: run.italic ? 'italic' : 'normal' }}
              onClick={() => fields.current.get(run.id)?.focus()}
            >{(drafts[run.id] ?? run.value) || '…'}</button>
          </span>)}
        </div>}
        <div className="office-text-runs">
          {block.runs.map((run, runIndex) => <div className="office-text-run" key={run.id}>
            <span className="office-run-index">{String(runIndex + 1).padStart(2, '0')}</span>
            <textarea
              ref={field => { if (field) fields.current.set(run.id, field); else fields.current.delete(run.id); }}
              data-testid="office-text-run"
              aria-label={`${block.title(t)} ${t('Text', '文字')} ${runIndex + 1}`}
              value={drafts[run.id] ?? run.value}
              onFocus={() => setActiveRun(run.id)}
              readOnly={readOnly}
              rows={Math.min(4, Math.max(1, Math.ceil(((drafts[run.id] ?? run.value).length || 1) / 54)))}
              placeholder={t('Enter text', '空白文字片段')}
              onChange={(event) => {
                const next = event.target.value;
                setRevision(value => value + 1);
                setDrafts((current) => ({ ...current, [run.id]: next }));
                scheduleEdit(run.id, () => commitTextRun(pathFor(run.id), run.id, next));
              }}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') event.currentTarget.blur();
              }}
            />
            {documentId && !readOnly && activeRun === run.id && <Suggest key={`${run.id}:${revision}`} documentId={documentId} selection={drafts[run.id] ?? run.value} kind="text" onAccept={text => {
              setDrafts(current => ({ ...current, [run.id]: text }));
              setRevision(value => value + 1);
              scheduleEdit(run.id, () => commitTextRun(pathFor(run.id), run.id, text));
            }}/>}
          </div>)}
        </div>
      </section>)}
    </div> : <div className="office-editor-empty">{t('No editable text found.', '文档中没有可编辑的文本内容。')}</div>}
  </div>;
}

function WorkbookEditor({
  model,
  readOnly,
  commitCell,
  scheduleEdit,
  documentId,
}: {
  model: WorkbookModel;
  readOnly: boolean;
  commitCell: (path: string, address: string, text: string, formulaEntry?: boolean) => Promise<void>;
  scheduleEdit: (key: string, edit: () => Promise<void>) => void;
  documentId?: string;
}) {
  const t = useEditorText();
  const [activeIndex, setActiveIndex] = useState(0);
  const [selected, setSelected] = useState('A1');
  const [nameDraft, setNameDraft] = useState('A1');
  const [formulaDraft, setFormulaDraft] = useState('');
  const [formulaEditEnabled, setFormulaEditEnabled] = useState(false);
  const [cellDrafts, setCellDrafts] = useState<Record<string, string>>({});
  const [revision, setRevision] = useState(0);
  const [rowPage, setRowPage] = useState(0);
  const [columnPage, setColumnPage] = useState(0);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchCursor, setSearchCursor] = useState(-1);
  const sheet = model.sheets[Math.min(activeIndex, model.sheets.length - 1)];
  const selectedCell = sheet.cells.get(selected);
  const selectionKey = `${activeIndex}:${selected}`;
  useEffect(() => {
    setActiveIndex((index) => Math.min(index, model.sheets.length - 1));
    // Retain newer cell drafts across asynchronous serialization.
  }, [model]);
  useEffect(() => {
    const cell = sheet.cells.get(selected);
    setFormulaDraft(cellDrafts[selectionKey] ?? (cell?.formula != null ? '=' + cell.formula : cell?.value || ''));
    setNameDraft(selected);
  }, [sheet, selected, selectionKey, cellDrafts]);
  useEffect(() => setFormulaEditEnabled(false), [activeIndex, selected]);
  const columns = useMemo(() => Array.from({ length: Math.min(16, Math.max(1, sheet.colCount - columnPage * 16)) }, (_, index) => columnLabel(columnPage * 16 + index + 1)), [sheet.colCount, columnPage]);
  const rows = useMemo(() => Array.from({ length: Math.min(30, Math.max(1, sheet.rowCount - rowPage * 30)) }, (_, index) => rowPage * 30 + index + 1), [sheet.rowCount, rowPage]);
  const range = `${columns[0]}${rows[0]}:${columns[columns.length - 1]}${rows[rows.length - 1]} / ${columnLabel(sheet.colCount)}${sheet.rowCount}`;
  const searchResults = useMemo(() => {
    const query = searchQuery.trim().toLocaleLowerCase();
    if (!query) return [] as Array<{ sheetIndex: number; address: string }>;
    const results: Array<{ sheetIndex: number; address: string }> = [];
    model.sheets.forEach((candidate, sheetIndex) => candidate.cells.forEach((cell, address) => {
      const value = cellDrafts[`${sheetIndex}:${address}`] ?? cell.value;
      const searchable = `${value}\n${cell.formula ? `=${cell.formula}` : ''}`.toLocaleLowerCase();
      if (searchable.includes(query)) results.push({ sheetIndex, address });
    }));
    return results;
  }, [model, searchQuery, cellDrafts]);
  const goToSearchResult = (index: number) => {
    if (!searchResults.length) return;
    const normalized = (index + searchResults.length) % searchResults.length;
    const result = searchResults[normalized];
    const coords = parseAddress(result.address);
    if (!coords) return;
    setSearchCursor(normalized);
    setActiveIndex(result.sheetIndex);
    setSelected(result.address);
    setRowPage(Math.floor((coords.row - 1) / 30));
    setColumnPage(Math.floor((coords.col - 1) / 16));
  };

  const commitFormulaDraft = () => {
    const current = sheet.cells.get(selected);
    const original = current?.formula ? `=${current.formula}` : current?.value || '';
    if (formulaDraft !== original) {
      void commitCell(sheet.path, selected, formulaDraft, true).then(() => setCellDrafts((drafts) => {
        const copy = { ...drafts }; delete copy[selectionKey]; return copy;
      }));
    }
  };
  return <div className="office-workbook">
    <div className="office-sheet-tabs" role="tablist" aria-label={t('Worksheets', '工作表')}>
      {model.sheets.map((item, index) => <button
        key={`${item.path}:${item.name}`}
        type="button"
        role="tab"
        aria-selected={index === activeIndex}
        data-testid="office-sheet-tab"
        className={index === activeIndex ? 'active' : ''}
        onClick={() => { setActiveIndex(index); setSelected('A1'); setRowPage(0); setColumnPage(0); }}
      >{item.name}</button>)}
      <span className="office-sheet-spacer"/>
      <span className="office-range-label">{range}</span>
    </div>
    <div className="office-sheet-search">
      <input aria-label={t('Search workbook', '搜索工作簿')} placeholder={t('Search this workbook', '搜索此工作簿')} value={searchQuery} onChange={event => { setSearchQuery(event.target.value); setSearchCursor(-1); }} onKeyDown={event => {
        if (!event.nativeEvent.isComposing && event.key === 'Enter') { event.preventDefault(); goToSearchResult(searchCursor < 0 ? 0 : searchCursor + (event.shiftKey ? -1 : 1)); }
      }}/>
      <span aria-live="polite">{searchQuery.trim() ? searchCursor < 0 ? t(`${searchResults.length} results`, `${searchResults.length} 个结果`) : `${searchCursor + 1} / ${searchResults.length}` : ''}</span>
      <button type="button" disabled={!searchResults.length} onClick={() => goToSearchResult(searchCursor < 0 ? 0 : searchCursor - 1)}>{t('Previous result', '上一个结果')}</button>
      <button type="button" disabled={!searchResults.length} onClick={() => goToSearchResult(searchCursor < 0 ? 0 : searchCursor + 1)}>{t('Next result', '下一个结果')}</button>
      <button type="button" disabled={!searchResults.length} onClick={() => goToSearchResult(searchCursor < 0 ? 0 : searchCursor)}>{t('Go to result', '跳转到结果')}</button>
    </div>
    <div className="office-formula-row">
      <input className="office-name-box" aria-label={t('Current cell', '当前单元格')} value={nameDraft} onChange={event => setNameDraft(event.target.value.toUpperCase())} onKeyDown={event => {
        if (event.key !== 'Enter') return;
        const target = nameDraft.trim().toUpperCase();
        const coords = parseAddress(target);
        if (!coords || coords.row > sheet.rowCount || coords.col > sheet.colCount) { setNameDraft(selected); return; }
        setSelected(target);
        setRowPage(Math.floor((coords.row - 1) / 30));
        setColumnPage(Math.floor((coords.col - 1) / 16));
        event.currentTarget.blur();
      }}/>
      <span className="office-fx-mark">fx</span>
      <input
        className="office-formula-input"
        aria-label={t('Formula or cell value', '公式或单元格值')}
        data-testid="office-formula-input"
        value={formulaDraft}
        readOnly={readOnly || (selectedCell?.formula != null && !formulaEditEnabled)}
        onFocus={() => undefined}
        onChange={(event) => {
          const next = event.target.value;
          setFormulaDraft(next);
          setCellDrafts(drafts => ({ ...drafts, [selectionKey]: next }));
          setSearchCursor(-1);
          setRevision(value => value + 1);
          scheduleEdit(`${sheet.path}:${selected}`, () => commitCell(sheet.path, selected, next, true));
        }}
        onKeyDown={(event) => {
          if (!event.nativeEvent.isComposing && event.key === 'Enter') {
            event.preventDefault();
            commitFormulaDraft();
            event.currentTarget.blur();
          }
        }}
      />
      {selectedCell?.formula && <button type="button" className="office-formula-badge" onClick={() => setFormulaEditEnabled(true)} disabled={readOnly || formulaEditEnabled}>{formulaEditEnabled ? t('Editing formula', '正在编辑公式') : t('Edit formula', '编辑公式')}</button>}
    </div>
    {documentId && !readOnly && selectedCell?.formula == null && <div className="office-cell-suggest"><Suggest key={`${activeIndex}:${selected}:${revision}`} documentId={documentId} selection={cellDrafts[selectionKey] ?? selectedCell?.value ?? ''} kind={selectedCell?.type === 'n' ? 'number' : 'text'} onAccept={text => {
      setCellDrafts(drafts => ({ ...drafts, [selectionKey]: text }));
      setRevision(value => value + 1);
      scheduleEdit(`${sheet.path}:${selected}`, () => commitCell(sheet.path, selected, text, false));
    }}/></div>}
    {documentId && selectedCell?.formula != null && <div className="office-formula-explain"><Suggest key={`${activeIndex}:${selected}:formula:${selectedCell.formula}:${revision}`} documentId={documentId} selection={formulaDraft || `=${selectedCell.formula}`} kind="explain"/></div>}
    <div className="office-sheet-grid-wrap">
      <table className="office-sheet-grid" data-testid="office-sheet-grid" aria-label={`${sheet.name} ${t('cell grid', '单元格网格')}`}>
        <thead><tr><th className="office-row-header"/><>{columns.map((column) => <th key={column}>{column}</th>)}</></tr></thead>
        <tbody>{rows.map((row) => <tr key={row}>
          <th className="office-row-header">{row}</th>
          {columns.map((column) => {
            const address = `${column}${row}`;
            const cell = sheet.cells.get(address);
            const draftKey = `${activeIndex}:${address}`;
            const display = cell?.formula != null ? '=' + cell.formula : cell?.value || '';
            return <td key={address} className={selected === address ? 'selected' : ''}>
              <input
                data-testid={`office-cell-${address}`}
                aria-label={`${sheet.name} ${address}`}
                value={cellDrafts[draftKey] ?? display}
                readOnly={readOnly || cell?.formula != null}
                onFocus={() => setSelected(address)}
                onChange={(event) => {
                  const next = event.target.value;
                  setFormulaDraft(next);
                  setSearchCursor(-1);
                  setRevision(value => value + 1);
                  setCellDrafts((drafts) => ({ ...drafts, [draftKey]: next }));
                  scheduleEdit(`${sheet.path}:${address}`, () => commitCell(sheet.path, address, next, false));
                }}
                onKeyDown={(event) => {
                  if (!event.nativeEvent.isComposing && event.key === 'Enter') event.currentTarget.blur();
                }}
                title={cell?.formula ? `${t('Formula', '公式')}: =${cell.formula}` : display}
              />
            </td>;
          })}
        </tr>)}</tbody>
      </table>
    </div>
    <footer className="office-sheet-status"><span>{sheet.name}</span><i>·</i><button type="button" disabled={rowPage === 0} onClick={() => setRowPage(page => Math.max(0, page - 1))}>{t('Previous rows', '上一页行')}</button><button type="button" disabled={(rowPage + 1) * 30 >= sheet.rowCount} onClick={() => setRowPage(page => page + 1)}>{t('Next rows', '下一页行')}</button><button type="button" disabled={columnPage === 0} onClick={() => setColumnPage(page => Math.max(0, page - 1))}>{t('Previous columns', '上一页列')}</button><button type="button" disabled={(columnPage + 1) * 16 >= sheet.colCount} onClick={() => setColumnPage(page => page + 1)}>{t('Next columns', '下一页列')}</button><i>·</i><span>{range}</span><i>·</i><span>{readOnly ? t('Read-only preview', '只读预览') : t('Formulas do not run here.', '公式不会在浏览器中运行')}</span></footer>
  </div>;
}
