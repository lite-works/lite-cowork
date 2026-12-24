/**
 * Report input adapters.
 *
 * `readInputs` turns a set of local files into the core review model. Every
 * supported format is read offline with the libraries the app already ships:
 * PapaParse for CSV, JSZip for XLSX and DOCX, and PDF.js for text PDFs.
 *
 * Rules that hold for every adapter:
 * - a record that cannot be read becomes an issue plus an invalid record; it
 *   is never dropped and never coerced to zero;
 * - currencies are never merged: the core review model keeps one total per
 *   currency and raises an issue when a file mixes them;
 * - encrypted, scanned, macro enabled or otherwise unreadable material is
 *   reported as an exception instead of being skipped in silence;
 * - nothing is fetched from the network and no external link is followed.
 */
import {
  buildReportModel,
  importCsv,
  REPORT_LIMITS,
  type ReportInput,
  type ReportIssue,
  type ReportModel,
} from './core.ts';
import { mergeInput, mixedTextRecords, textRecords, type ParseContext } from './input-parse.ts';
import { readDocx, readXlsx } from './input-office.ts';

/** One file handed to {@link readInputs}. */
export interface ReportInputFile {
  /** Path of the file, used for provenance and format detection. */
  readonly path: string;
  /** Base64 encoded file bytes. */
  readonly data?: string;
  /** A read error reported by the host, if the file could not be read. */
  readonly issue?: string;
}

export type ReportInputFormat = 'csv' | 'xlsx' | 'docx' | 'text' | 'pdf';

const FORMAT_BY_EXTENSION: Record<string, ReportInputFormat> = {
  csv: 'csv',
  tsv: 'csv',
  xlsx: 'xlsx',
  xlsm: 'xlsx',
  docx: 'docx',
  docm: 'docx',
  txt: 'text',
  text: 'text',
  md: 'text',
  markdown: 'text',
  log: 'text',
  pdf: 'pdf',
};

const TEXT_EXTENSIONS = new Set(['txt', 'text', 'md', 'markdown', 'log']);

/** Detect the adapter for a file from its extension. */
export function detectInputFormat(path: string): ReportInputFormat | undefined {
  const match = /\.([A-Za-z0-9]+)$/u.exec(path.trim());
  if (!match) return undefined;
  const extension = match[1].toLowerCase();
  if (extension === 'xls') return undefined;
  if (TEXT_EXTENSIONS.has(extension)) return 'text';
  return FORMAT_BY_EXTENSION[extension];
}

/** Decode base64 bytes, tolerating a data URL prefix and whitespace. */
export function decodeBase64(data: string): Uint8Array {
  const cleaned = data.includes(',') && /^[a-z]+:/iu.test(data) ? data.slice(data.indexOf(',') + 1) : data;
  const compact = cleaned.replace(/\s+/gu, '');
  const binary = atob(compact);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function decodeText(bytes: Uint8Array): string {
  const limit = Math.min(bytes.length, REPORT_LIMITS.maxInputBytes);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, limit));
  } catch {
    throw new Error('file is not valid UTF-8 text');
  }
  // A byte order mark is dropped so the first header cell is not polluted.
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text;
}

function failedInput(filename: string, code: string, message: string): ReportInput {
  const source = { filename };
  return {
    filename,
    records: [{ source, valid: false, error: { code, message } }],
    issues: [{ severity: 'error', code, message, source }],
    totalRows: 1,
  };
}

/* ------------------------------------------------------------------ csv */

function readCsvBytes(bytes: Uint8Array, filename: string): ReportInput {
  const text = decodeText(bytes);
  if (bytes.length > REPORT_LIMITS.maxInputBytes) {
    return failedInput(filename, 'input-too-large', `${filename} is ${bytes.length} bytes, above the ${REPORT_LIMITS.maxInputBytes} byte limit; nothing was read.`);
  }
  return importCsv(text, filename);
}

/* ----------------------------------------------------------------- text */

function readTextBytes(bytes: Uint8Array, filename: string): ReportInput {
  const text = decodeText(bytes);
  const lines = text.split(/\r\n|\r|\n/u);
  const context: ParseContext = { filename, firstRow: 1 };
  const parsed = mixedTextRecords(lines, context);
  return mergeInput(filename, [parsed]);
}

/* ------------------------------------------------------------------ pdf */

interface PdfTextLine {
  readonly text: string;
}

/** Group PDF text items into visual lines, top to bottom, left to right. */
export function groupPdfTextItems(items: ReadonlyArray<{ str?: string; transform?: number[] }>): PdfTextLine[] {
  const rows = new Map<number, Array<{ x: number; text: string }>>();
  for (const item of items) {
    const text = item.str ?? '';
    if (!text.trim()) continue;
    const transform = item.transform;
    const x = transform?.[4] ?? 0;
    const y = transform?.[5] ?? 0;
    const key = Math.round(y * 2) / 2;
    const bucket = rows.get(key) ?? [];
    bucket.push({ x, text });
    rows.set(key, bucket);
  }
  const ordered = [...rows.entries()].sort((left, right) => right[0] - left[0]);
  return ordered.map(([, bucket]) => ({
    text: bucket
      .sort((left, right) => left.x - right.x)
      .map((entry) => entry.text)
      .join(' ')
      .replace(/\s+/gu, ' ')
      .trim(),
  })).filter((line) => line.text !== '');
}

/** Read a text PDF page by page. */
export async function readPdfBytes(bytes: Uint8Array, filename: string): Promise<ReportInput> {
  const issues: ReportIssue[] = [];
  let pdfjs: typeof import('pdfjs-dist');
  let cMapOptions: { cMapUrl: string; cMapPacked: boolean } | undefined;
  try {
    if (typeof window === 'undefined') {
      // The legacy build is the one that runs outside a browser.
      pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    } else {
      const [browserPdfjs, worker] = await Promise.all([
        import('pdfjs-dist'),
        import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
      ]);
      browserPdfjs.GlobalWorkerOptions.workerSrc = worker.default;
      pdfjs = browserPdfjs;
      cMapOptions = {
        cMapUrl: `${import.meta.env.BASE_URL}cmaps/`,
        cMapPacked: true,
      };
    }
  } catch (error) {
    return failedInput(filename, 'pdf-engine-unavailable', `${filename}: the PDF reader could not be loaded (${(error as Error).message}).`);
  }

  let document_: import('pdfjs-dist').PDFDocumentProxy;
  try {
    const options = { data: bytes.slice(), isEvalSupported: false, useWorkerFetch: false, ...cMapOptions };
    document_ = await pdfjs.getDocument(options).promise;
  } catch (error) {
    const name = (error as { name?: string }).name ?? '';
    if (name === 'PasswordException') {
      return failedInput(filename, 'file-encrypted', `${filename} is password protected; it was not opened.`);
    }
    return failedInput(filename, 'pdf-unreadable', `${filename} could not be read as a PDF (${(error as Error).message}).`);
  }

  const blocks = [];
  for (let pageNumber = 1; pageNumber <= document_.numPages; pageNumber += 1) {
    const page = await document_.getPage(pageNumber);
    const content = await page.getTextContent();
    const lines = groupPdfTextItems(content.items as ReadonlyArray<{ str?: string; transform?: number[] }>);
    if (!lines.length) {
      issues.push({
        severity: 'warning',
        code: 'pdf-scanned',
        message: `${filename} page ${pageNumber} has no text layer; it looks scanned or image based and was not read.`,
        source: { filename, page: pageNumber },
      });
      continue;
    }
    const context: ParseContext = { filename, page: pageNumber, firstRow: 1 };
    blocks.push(textRecords(lines.map((line) => line.text), context));
  }
  document_.destroy();

  const merged = mergeInput(filename, blocks);
  return { ...merged, issues: [...issues, ...merged.issues] };
}

/* --------------------------------------------------------------- adapter */

/** Read one file with the adapter its extension calls for. */
export async function readInputFile(file: ReportInputFile): Promise<ReportInput> {
  const filename = file.path;
  if (file.issue) {
    return failedInput(filename, 'file-unreadable', `${filename} could not be read: ${file.issue}`);
  }
  if (!file.data) {
    return failedInput(filename, 'file-missing-data', `${filename} was listed but no content was provided.`);
  }
  const format = detectInputFormat(filename);
  if (!format) {
    return failedInput(filename, 'format-unsupported', `${filename} is not a supported report input (CSV, XLSX, DOCX, TXT, MD or PDF).`);
  }
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64(file.data);
  } catch (error) {
    return failedInput(filename, 'file-unreadable', `${filename} could not be decoded: ${(error as Error).message}`);
  }
  if (!bytes.length) {
    return failedInput(filename, 'file-empty', `${filename} is empty.`);
  }
  if (bytes.length > REPORT_LIMITS.maxInputBytes) {
    return failedInput(filename, 'input-too-large', `${filename} is ${bytes.length} bytes, above the ${REPORT_LIMITS.maxInputBytes} byte limit; nothing was read.`);
  }
  try {
    if (format === 'csv') return readCsvBytes(bytes, filename);
    if (format === 'xlsx') return await readXlsx(bytes, filename);
    if (format === 'docx') return await readDocx(bytes, filename);
    if (format === 'text') return readTextBytes(bytes, filename);
    return await readPdfBytes(bytes, filename);
  } catch (error) {
    return failedInput(filename, 'file-unreadable', `${filename} could not be read: ${(error as Error).message}`);
  }
}

/**
 * Read a set of local files into the core review model.
 *
 * Every file produces its own reviewed input, so a problem in one file never
 * hides the figures of another. The model is produced directly; the core
 * review, dedup, conflict and currency rules apply unchanged.
 */
export async function readInputs(files: Array<{ path: string; data?: string; issue?: string }>): Promise<ReportModel> {
  const inputs: ReportInput[] = [];
  for (const file of files) {
    inputs.push(await readInputFile(file));
  }
  return buildReportModel(inputs);
}
