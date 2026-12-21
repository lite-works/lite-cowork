/**
 * Office file readers for the report adapters.
 *
 * Both readers work on the raw package bytes with the app's existing JSZip
 * dependency. They never load anything from the network, they refuse macro
 * enabled packages, they ignore external links instead of following them, and
 * they bound how much of a package they will decompress.
 */
import JSZip from 'jszip';
import { rowsToRecords, textRecords, mergeInput, type ParseContext, type ParseResult } from './input-parse.ts';
import type { ReportInput, ReportIssue } from './core.ts';

/** Bounds applied to every package that is opened. */
export const PACKAGE_LIMITS = {
  maxEntries: 4_000,
  maxEntryBytes: 24 * 1024 * 1024,
  maxTotalBytes: 96 * 1024 * 1024,
} as const;

const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

function isOleContainer(bytes: Uint8Array): boolean {
  return OLE_MAGIC.every((byte, index) => bytes[index] === byte);
}

/** Size the package header promises for one entry, when it is known. */
function declaredSize(entry: JSZip.JSZipObject): number {
  const data = (entry as unknown as { _data?: { uncompressedSize?: number } })._data;
  return data?.uncompressedSize ?? 0;
}

function decodeXmlText(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/giu, (_match, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/gu, (_match, digits) => String.fromCodePoint(Number(digits)))
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&amp;/gu, '&');
}

function columnIndexOf(name: string): number {
  let index = 0;
  for (const char of name) index = index * 26 + (char.charCodeAt(0) - 64);
  return index - 1;
}

/** Open a package with hard bounds on entries and decompressed size. */
export async function openPackage(bytes: Uint8Array): Promise<{ zip: JSZip; issues: ReportIssue[] }> {
  const issues: ReportIssue[] = [];
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: false });
  budgets.set(zip, { used: 0 });
  const entries = Object.keys(zip.files);
  if (entries.length > PACKAGE_LIMITS.maxEntries) {
    throw new Error(`package has ${entries.length} entries, above the ${PACKAGE_LIMITS.maxEntries} entry limit`);
  }
  let total = 0;
  for (const name of entries) {
    const entry = zip.files[name];
    if (entry.dir) continue;
    const size = declaredSize(entry);
    if (size > PACKAGE_LIMITS.maxEntryBytes) {
      throw new Error(`package entry "${name}" expands to ${size} bytes, above the ${PACKAGE_LIMITS.maxEntryBytes} byte limit`);
    }
    total += size;
  }
  if (total > PACKAGE_LIMITS.maxTotalBytes) {
    throw new Error(`package expands to ${total} bytes, above the ${PACKAGE_LIMITS.maxTotalBytes} byte limit`);
  }
  return { zip, issues };
}

/** Running total of the bytes actually decompressed from one package. */
interface DecompressionBudget {
  used: number;
}

const budgets = new WeakMap<JSZip, DecompressionBudget>();

/** Workbook parts that carry content the offline reader does not read. */
const XLSX_EXTRA_PARTS: readonly RegExp[] = [
  /^xl\/charts\//u,
  /^xl\/drawings\//u,
  /^xl\/pivotTables\//u,
  /^xl\/pivotCache\//u,
  /^xl\/media\//u,
  /^xl\/embeddings\//u,
  /^xl\/queryTables\//u,
];

/** Word parts that carry content the offline reader does not read. */
const DOCX_EXTRA_PARTS: readonly RegExp[] = [
  /^word\/header\d*\.xml$/u,
  /^word\/footer\d*\.xml$/u,
  /^word\/comments\.xml$/u,
  /^word\/glossary\//u,
];

/** Word note parts: only reported when they hold more than the empty stub. */
const DOCX_NOTE_PARTS: readonly RegExp[] = [/^word\/footnotes\.xml$/u, /^word\/endnotes\.xml$/u];

/**
 * Read one package entry and stop as soon as it grows past its limit.
 *
 * The size a package declares is not trusted: the bytes are counted while
 * they are decompressed, so a package that lies about its size cannot
 * expand without bound.
 */
export async function readEntryBytes(
  entry: JSZip.JSZipObject,
  name: string,
  limit: number,
  budget?: DecompressionBudget,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };
    const stream = (entry as unknown as { internalStream: (type?: string) => unknown })
      .internalStream('uint8array') as {
      on(event: string, handler: (payload: unknown) => void): unknown;
      resume?: () => void;
      pause?: () => void;
    };
    stream.on('data', (payload: unknown) => {
      if (settled) return;
      const chunk = payload instanceof Uint8Array ? payload : new Uint8Array(payload as ArrayBuffer);
      total += chunk.length;
      if (budget) budget.used += chunk.length;
      if (total > limit) {
        stream.pause?.();
        finish(new Error(`package entry "${name}" expands past the ${limit} byte limit`));
        return;
      }
      if (budget && budget.used > PACKAGE_LIMITS.maxTotalBytes) {
        stream.pause?.();
        finish(new Error(`package expands past the ${PACKAGE_LIMITS.maxTotalBytes} byte limit`));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('error', (payload: unknown) => {
      finish(payload instanceof Error ? payload : new Error(String(payload)));
    });
    stream.on('end', () => finish());
    stream.resume?.();
  });
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

/** Read one package entry as text, inside the package limits. */
async function readText(zip: JSZip, name: string): Promise<string> {
  const entry = zip.file(name);
  if (!entry) return '';
  const bytes = await readEntryBytes(entry, name, PACKAGE_LIMITS.maxEntryBytes, budgets.get(zip));
  return new TextDecoder('utf-8').decode(bytes);
}

/* ----------------------------------------------------------------- xlsx */

interface SheetNames {
  readonly sheets: Array<{ name: string; path: string }>;
}

function xmlAttributes(source: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const match of source.matchAll(/([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu)) {
    const name = match[1].split(':').pop()?.toLowerCase() ?? '';
    attributes.set(name, decodeXmlText(match[2] ?? match[3] ?? ''));
  }
  return attributes;
}

function resolveWorksheetTarget(rawTarget: string): string | undefined {
  const target = decodeXmlText(rawTarget).replace(/\\/gu, '/');
  if (!target || /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(target) || target.startsWith('//') || target.includes(String.fromCharCode(92))) return undefined;
  const segments = target.startsWith('/') ? [] : ['xl'];
  for (const part of target.replace(/^\/+/, '').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!segments.length) return undefined;
      segments.pop();
      continue;
    }
    segments.push(part);
  }
  const path = segments.join('/');
  if (!/^xl\/worksheets\/[^/]+\.xml$/iu.test(path)) return undefined;
  return path;
}

async function readSheetNames(zip: JSZip): Promise<SheetNames> {
  const workbookXml = await readText(zip, 'xl/workbook.xml');
  const relsXml = await readText(zip, 'xl/_rels/workbook.xml.rels');
  const targets = new Map<string, string>();
  for (const match of relsXml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?Relationship\b([^>]*)\/?\s*>/gu)) {
    const attributes = xmlAttributes(match[1]);
    const id = attributes.get('id');
    const target = attributes.get('target');
    const targetMode = attributes.get('targetmode');
    const type = attributes.get('type')?.toLowerCase() ?? '';
    if (!id || !target || targetMode?.toLowerCase() === 'external' || !type.endsWith('/worksheet')) continue;
    const resolved = resolveWorksheetTarget(target);
    if (resolved) targets.set(id, resolved);
  }
  const sheets: Array<{ name: string; path: string }> = [];
  for (const match of workbookXml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?sheet\b([^>]*)\/?\s*>/gu)) {
    const attributes = xmlAttributes(match[1]);
    const name = attributes.get('name');
    const relationshipId = attributes.get('id');
    const target = relationshipId ? targets.get(relationshipId) : undefined;
    if (!name || !target) continue;
    sheets.push({ name, path: target });
  }
  return { sheets };
}

async function readSharedStrings(zip: JSZip): Promise<string[]> {
  const xml = await readText(zip, 'xl/sharedStrings.xml');
  if (!xml) return [];
  const strings: string[] = [];
  for (const match of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gu)) {
    let text = '';
    for (const run of match[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gu)) text += decodeXmlText(run[1]);
    strings.push(text);
  }
  return strings;
}

const BUILTIN_DATE_FORMATS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58,
]);

interface CellFormat {
  readonly date: boolean;
  readonly percent: boolean;
}

async function readNumberFormats(zip: JSZip): Promise<CellFormat[]> {
  const xml = await readText(zip, 'xl/styles.xml');
  if (!xml) return [];
  const custom = new Map<number, string>();
  for (const match of xml.matchAll(/<numFmt\b[^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"[^>]*\/?>/gu)) {
    custom.set(Number(match[1]), decodeXmlText(match[2]));
  }
  const formats: CellFormat[] = [];
  for (const match of xml.matchAll(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/gu)) {
    const block = match[1];
    const entries = [...block.matchAll(/<xf\b[^>]*\/?>/gu)];
    entries.forEach((entry, index) => {
      const idMatch = /numFmtId="(\d+)"/u.exec(entry[0]);
      const id = idMatch ? Number(idMatch[1]) : 0;
      if (BUILTIN_DATE_FORMATS.has(id)) {
        formats[index] = { date: true, percent: false };
        return;
      }
      const code = custom.get(id) ?? '';
      const stripped = code.replace(/\[[^\]]*\]/gu, '').replace(/"[^"]*"/gu, '');
      const isDate = /(?<![\\])[yd]/u.test(stripped) && !/^[^ymd]*h/iu.test(stripped);
      formats[index] = { date: isDate, percent: /%/u.test(stripped) };
    });
  }
  return formats;
}

function excelSerialToDate(serial: number): string {
  const days = Math.floor(serial);
  if (days < 1) return '';
  const date = new Date(Date.UTC(1899, 11, 30) + days * 86_400_000);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return '';
  if (Math.abs(value - Math.round(value)) < 1e-9) return String(Math.round(value));
  return String(Number(value.toFixed(10)));
}

interface SheetRead {
  readonly rows: string[][];
  readonly issues: ReportIssue[];
}

async function readSheet(
  zip: JSZip,
  path: string,
  sharedStrings: string[],
  numberFormats: CellFormat[],
  filename: string,
  sheetName: string,
): Promise<SheetRead> {
  const issues: ReportIssue[] = [];
  const xml = await readText(zip, path);
  const rows: string[][] = [];
  let formulaCount = 0;
  let unsupportedCount = 0;

  for (const rowMatch of xml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/gu)) {
    const rowAttributes = rowMatch[1];
    const rowNumberMatch = /r="(\d+)"/u.exec(rowAttributes);
    const rowIndex = rowNumberMatch ? Number(rowNumberMatch[1]) - 1 : rows.length;
    const cells: string[] = [];
    for (const cellMatch of rowMatch[2].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gu)) {
      const attributes = cellMatch[1];
      const body = cellMatch[2] ?? '';
      const refMatch = /r="([A-Z]+)\d+"/u.exec(attributes);
      const columnIndex = refMatch ? columnIndexOf(refMatch[1]) : cells.length;
      const typeMatch = /t="([^"]+)"/u.exec(attributes);
      const type = typeMatch ? typeMatch[1] : 'n';
      const styleMatch = /s="(\d+)"/u.exec(attributes);
      const styleIndex = styleMatch ? Number(styleMatch[1]) : 0;
      const formatId = numberFormats[styleIndex];

      let value = '';
      const valueMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/u.exec(body);
      const hasFormula = /<f\b[^>]*>/u.test(body);
      if (hasFormula) {
        formulaCount += 1;
        if (!valueMatch) {
          unsupportedCount += 1;
          issues.push({
            severity: 'warning',
            code: 'formula-unsupported',
            message: `${sheetName} has a formula cell with no stored result; the cell was left empty.`,
            source: { filename, sheet: sheetName, row: rowIndex + 1 },
          });
          value = '';
        }
      }
      if (type === 's') {
        const index = valueMatch ? Number(decodeXmlText(valueMatch[1])) : Number.NaN;
        value = Number.isFinite(index) ? (sharedStrings[index] ?? '') : '';
      } else if (type === 'inlineStr') {
        let text = '';
        for (const run of body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gu)) text += decodeXmlText(run[1]);
        value = text;
      } else if (type === 'str' || type === 'e') {
        value = valueMatch ? decodeXmlText(valueMatch[1]) : '';
        if (type === 'e') {
          unsupportedCount += 1;
          issues.push({
            severity: 'warning',
            code: 'cell-error-value',
            message: `${sheetName} contains a cell error value "${value}"; the cell was left empty.`,
            source: { filename, sheet: sheetName, row: rowIndex + 1 },
          });
          value = '';
        }
      } else if (type === 'b') {
        value = valueMatch && decodeXmlText(valueMatch[1]) === '1' ? 'TRUE' : 'FALSE';
      } else if (valueMatch) {
        const numeric = Number(decodeXmlText(valueMatch[1]));
        if (formatId?.date) {
          value = excelSerialToDate(numeric);
        } else if (formatId?.percent) {
          value = '';
        } else {
          value = Number.isFinite(numeric) ? formatNumber(numeric) : decodeXmlText(valueMatch[1]);
        }
      }
      while (cells.length < columnIndex) cells.push('');
      cells[columnIndex] = value;
    }
    while (rows.length < rowIndex) rows.push([]);
    rows[rowIndex] = cells;
  }

  if (formulaCount > 0) {
    issues.push({
      severity: 'info',
      code: 'formula-cached-value',
      message: `${sheetName} contains ${formulaCount} formula cell(s); the stored result was used because formulas are not recalculated offline.`,
      source: { filename, sheet: sheetName },
    });
  }
  if (unsupportedCount > 0) {
    issues.push({
      severity: 'warning',
      code: 'unsupported-cells',
      message: `${sheetName} contains ${unsupportedCount} cell(s) that cannot be read offline; they were reported and never guessed.`,
      source: { filename, sheet: sheetName },
    });
  }
  return { rows, issues };
}

/** Read every sheet of an XLSX workbook into reviewed records. */
export async function readXlsx(bytes: Uint8Array, filename: string): Promise<ReportInput> {
  if (isOleContainer(bytes)) {
    return {
      filename,
      records: [],
      issues: [{ severity: 'error', code: 'file-encrypted', message: `${filename} is an encrypted package; it was not opened.` }],
      totalRows: 0,
    };
  }
  let zip: JSZip;
  try {
    zip = (await openPackage(bytes)).zip;
  } catch (error) {
    return {
      filename,
      records: [],
      issues: [{ severity: 'error', code: 'package-rejected', message: `${filename}: ${(error as Error).message}` }],
      totalRows: 0,
    };
  }

  const issues: ReportIssue[] = [];
  if (zip.file('xl/vbaProject.bin')) {
    issues.push({
      severity: 'error',
      code: 'macro-blocked',
      message: `${filename} contains macros; the workbook was not read.`,
    });
    return { filename, records: [], issues, totalRows: 0 };
  }
  const external = Object.keys(zip.files).filter((name) => name.startsWith('xl/externalLinks/') && !zip.files[name].dir);
  if (external.length) {
    issues.push({
      severity: 'warning',
      code: 'external-links-blocked',
      message: `${filename} links to ${external.length} external workbook part(s); those links were not followed.`,
    });
  }

  const extraParts = Object.keys(zip.files).filter((name) => !zip.files[name].dir && XLSX_EXTRA_PARTS.some((pattern) => pattern.test(name)));
  if (extraParts.length) {
    issues.push({
      severity: 'warning',
      code: 'unsupported-content',
      message: `${filename} contains ${extraParts.length} part(s) that are not read offline (${extraParts.slice(0, 5).join(', ')}${extraParts.length > 5 ? ', ...' : ''}); their content was not read.`,
      source: { filename },
    });
  }

  const sharedStrings = await readSharedStrings(zip);
  const numberFormats = await readNumberFormats(zip);
  const { sheets } = await readSheetNames(zip);
  if (!sheets.length) {
    issues.push({ severity: 'error', code: 'no-sheets', message: `${filename} contains no readable sheet.` });
    return { filename, records: [], issues, totalRows: 0 };
  }

  const blocks: ParseResult[] = [];
  for (const sheet of sheets) {
    const read = await readSheet(zip, sheet.path, sharedStrings, numberFormats, filename, sheet.name);
    issues.push(...read.issues);
    const context: ParseContext = { filename, sheet: sheet.name, firstRow: 1 };
    const parsed = rowsToRecords(read.rows, context);
    blocks.push(parsed);
  }
  const merged = mergeInput(filename, blocks);
  return { ...merged, issues: [...issues, ...merged.issues] };
}

/* ----------------------------------------------------------------- docx */

function docxTextOf(xml: string): string {
  let text = '';
  for (const match of xml.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>/gu)) {
    if (match[1] !== undefined) text += decodeXmlText(match[1]);
    else text += ' ';
  }
  return text.replace(/\s+/gu, ' ').trim();
}

/** Read the paragraphs and tables of a DOCX file into reviewed records. */
export async function readDocx(bytes: Uint8Array, filename: string): Promise<ReportInput> {
  if (isOleContainer(bytes)) {
    return {
      filename,
      records: [],
      issues: [{ severity: 'error', code: 'file-encrypted', message: `${filename} is an encrypted document; it was not opened.` }],
      totalRows: 0,
    };
  }
  let zip: JSZip;
  try {
    zip = (await openPackage(bytes)).zip;
  } catch (error) {
    return {
      filename,
      records: [],
      issues: [{ severity: 'error', code: 'package-rejected', message: `${filename}: ${(error as Error).message}` }],
      totalRows: 0,
    };
  }

  const issues: ReportIssue[] = [];
  if (zip.file('word/vbaProject.bin')) {
    issues.push({
      severity: 'error',
      code: 'macro-blocked',
      message: `${filename} contains macros; the document was not read.`,
    });
    return { filename, records: [], issues, totalRows: 0 };
  }
  const rels = await readText(zip, 'word/_rels/document.xml.rels');
  const externalLinks = [...rels.matchAll(/<Relationship\b[^>]*TargetMode="External"[^>]*\/?>/gu)].length;
  if (externalLinks) {
    issues.push({
      severity: 'warning',
      code: 'external-links-blocked',
      message: `${filename} contains ${externalLinks} external link(s); they were not followed and no content was loaded from them.`,
    });
  }

  const extraParts = Object.keys(zip.files).filter((name) =>
    !zip.files[name].dir && DOCX_EXTRA_PARTS.some((pattern) => pattern.test(name)));
  for (const name of Object.keys(zip.files)) {
    if (zip.files[name].dir || !DOCX_NOTE_PARTS.some((pattern) => pattern.test(name))) continue;
    const notesXml = await readText(zip, name);
    const hasNotes = [...notesXml.matchAll(/<w:(?:footnote|endnote)\b([^>]*)>/gu)].some((match) => {
      const id = /\bw:id="(-?\d+)"/u.exec(match[1]);
      return id !== null && id[1] !== '-1' && id[1] !== '0';
    });
    if (hasNotes) extraParts.push(name);
  }
  if (extraParts.length) {
    issues.push({
      severity: 'warning',
      code: 'unsupported-content',
      message: `${filename} contains ${extraParts.length} part(s) that are not read offline (${extraParts.slice(0, 5).join(', ')}${extraParts.length > 5 ? ', ...' : ''}); their content was not read.`,
      source: { filename },
    });
  }

  const documentXml = await readText(zip, 'word/document.xml');
  if (!documentXml) {
    issues.push({ severity: 'error', code: 'no-content', message: `${filename} contains no readable document body.` });
    return { filename, records: [], issues, totalRows: 0 };
  }

  const blocks: ParseResult[] = [];
  let paragraphIndex = 0;
  let tableIndex = 0;

  const bodyMatch = /<w:body\b[^>]*>([\s\S]*)<\/w:body>/u.exec(documentXml);
  const body = bodyMatch ? bodyMatch[1] : documentXml;
  const elementPattern = /<w:p\b[^>]*\/>|<w:p\b[^>]*>[\s\S]*?<\/w:p>|<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>/gu;

  for (const match of body.matchAll(elementPattern)) {
    const element = match[0];
    if (element.startsWith('<w:tbl')) {
      tableIndex += 1;
      const rows: string[][] = [];
      for (const rowMatch of element.matchAll(/<w:tr\b[^>]*>[\s\S]*?<\/w:tr>/gu)) {
        const cells: string[] = [];
        for (const cellMatch of rowMatch[0].matchAll(/<w:tc\b[^>]*>[\s\S]*?<\/w:tc>/gu)) {
          cells.push(docxTextOf(cellMatch[0]));
        }
        if (cells.length) rows.push(cells);
      }
      if (!rows.length) continue;
      const context: ParseContext = { filename, sheet: `table ${tableIndex}`, firstRow: 1 };
      const parsed = rowsToRecords(rows, context);
      blocks.push(parsed);
      continue;
    }
    paragraphIndex += 1;
    const text = docxTextOf(element);
    if (!text) continue;
    const context: ParseContext = { filename, paragraph: paragraphIndex };
    const parsed = textRecords([text], context);
    blocks.push(parsed);
  }

  if (!blocks.length) {
    issues.push({
      severity: 'warning',
      code: 'no-records',
      message: `${filename} contains no paragraph or table that carries a figure.`,
    });
  }

  const merged = mergeInput(filename, blocks);
  return { ...merged, issues: [...issues, ...merged.issues] };
}
