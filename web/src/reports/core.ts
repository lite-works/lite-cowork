/**
 * Lite Cowork report engine (UI-independent).
 *
 * Offline pipeline for local report work:
 *
 *   importCsv -> buildReportModel -> generateReportWorkbook -> verifyReportWorkbook
 *
 * The model is deliberately adapter-neutral: a CSV import is only the first
 * producer of {@link ReportRecord}s, so later spreadsheet, PDF or text
 * adapters can feed the same review, dedup and workbook code.
 *
 * Money is carried as signed integer cents end to end. Identifiers are kept
 * as literal text so leading zeros survive. Every figure keeps the exact
 * source it came from, and every row that could not be read is reported as an
 * issue instead of being silently dropped or coerced to zero.
 */
import Papa from 'papaparse';
import JSZip from 'jszip';

/* ------------------------------------------------------------------ model */

export type ReportKind = 'charge' | 'refund' | 'other';
export type ReportIssueSeverity = 'error' | 'warning' | 'info';
export type ReportEntryStatus = 'included' | 'duplicate' | 'conflict';

/** Where a value came from: a file plus a sheet/row, page or paragraph. */
export interface ReportSource {
  readonly filename: string;
  readonly sheet?: string;
  readonly row?: number;
  readonly page?: number;
  readonly paragraph?: number;
}

/** One traceable input record, listed on the Sources sheet. */
export interface ReportSourceRecord {
  readonly id: string;
  readonly source: ReportSource;
  readonly reference: string;
  readonly note?: string;
}

export interface ReportIssue {
  readonly severity: ReportIssueSeverity;
  readonly code: string;
  readonly message: string;
  readonly source?: ReportSource;
  readonly detail?: string;
}

/** A single input row as read by an adapter. */
export interface ReportRecord {
  readonly source: ReportSource;
  readonly id?: string;
  readonly amountCents?: number;
  readonly currency?: string;
  readonly date?: string;
  readonly kind?: ReportKind;
  readonly description?: string;
  readonly notes?: string;
  readonly valid: boolean;
  readonly error?: { readonly code: string; readonly message: string };
}

export interface ReportInput {
  readonly filename: string;
  readonly records: ReportRecord[];
  readonly issues: ReportIssue[];
  readonly totalRows: number;
}

export interface ReportEntry {
  readonly id: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly date?: string;
  readonly kind: ReportKind;
  readonly description: string;
  readonly status: ReportEntryStatus;
  readonly included: boolean;
  readonly sourceId: string;
  readonly source: ReportSource;
  readonly reference: string;
  readonly notes?: string;
}

export interface ReportCoverage {
  readonly filename: string;
  readonly totalRows: number;
  readonly includedRows: number;
  readonly duplicateRows: number;
  readonly conflictRows: number;
  readonly rejectedRows: number;
  readonly coverage: number;
}

export interface ReportTotal {
  readonly currency: string;
  readonly label: string;
  readonly amountCents: number;
  readonly entryCount: number;
}

export interface ReportModel {
  /** False means a safety limit prevented a complete review; never export it. */
  readonly complete: boolean;
  readonly title: string;
  readonly createdAt: string;
  readonly entries: ReportEntry[];
  readonly included: ReportEntry[];
  readonly sources: ReportSourceRecord[];
  readonly issues: ReportIssue[];
  readonly coverage: ReportCoverage[];
  readonly totals: ReportTotal[];
}

/** Hard bounds so a hostile or accidental input cannot blow up memory. */
export const REPORT_LIMITS = {
  maxInputBytes: 8 * 1024 * 1024,
  maxRowsPerInput: 50_000,
  maxEntries: 100_000,
  maxIssues: 2_000,
  maxCellTextLength: 2_000,
} as const;

const REPORT_LIMIT_ISSUE_CODES = new Set([
  'input-too-large',
  'too-many-rows',
  'too-many-entries',
  'too-many-issues',
]);

function isReportLimitIssue(issue: ReportIssue): boolean {
  if (REPORT_LIMIT_ISSUE_CODES.has(issue.code)) return true;
  if (issue.code !== 'file-unreadable' && issue.code !== 'package-rejected') return false;
  return /\b(?:limit|exceeds?|exceeded|maximum|too many)\b/iu.test(issue.message);
}

/** Return why a report cannot be exported, or null when the model is complete. */
export function reportCompletenessError(model: ReportModel): string | null {
  if (model.complete === false) {
    const incomplete = model.issues.find((issue) => issue.code === 'report-incomplete');
    return incomplete?.message ?? 'The report is incomplete and cannot be exported.';
  }
  const limit = model.issues.find(isReportLimitIssue);
  return limit
    ? `The report is incomplete because an input limit was reached: ${limit.message}`
    : null;
}

/** Throw before producing either report format when source data was truncated. */
export function assertReportComplete(model: ReportModel): void {
  const error = reportCompletenessError(model);
  if (error) throw new Error(error);
}

const UNSPECIFIED_CURRENCY = '';

/* ------------------------------------------------------------------ money */

export interface ParsedMoney {
  readonly ok: boolean;
  readonly cents?: number;
  readonly code?: string;
  readonly message?: string;
  readonly currencyHint?: string;
}

const CURRENCY_HINTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:HK\$|HKD)/iu, 'HKD'],
  [/(?:CA\$|CAD)/iu, 'CAD'],
  [/(?:A\$|AUD)/iu, 'AUD'],
  [/(?:US\$|USD)/iu, 'USD'],
  [/\$/u, 'USD'],
  [/€/u, 'EUR'],
  [/£/u, 'GBP'],
  [/(?:RMB|CNY|¥|￥)/u, 'CNY'],
  [/JPY/iu, 'JPY'],
  [/CHF/iu, 'CHF'],
];

function countChar(value: string, char: string): number {
  let count = 0;
  for (const item of value) if (item === char) count += 1;
  return count;
}

/**
 * Parse a money literal into signed integer cents.
 *
 * Rules (documented so reviews can predict them):
 * - `1,234.56` and `1.234,56` both resolve to 123456 cents; the rightmost
 *   separator is the decimal separator and the other one groups thousands.
 * - A lone `,` followed by exactly three digits groups thousands (`1,234`).
 * - A lone `.` followed by exactly three digits is sub-cent precision and is
 *   rejected rather than rounded.
 * - Parentheses or a leading/trailing `-` mark a negative amount.
 */
export function parseMoneyAmount(raw: string): ParsedMoney {
  const text = raw.trim();
  if (!text) {
    return { ok: false, code: 'amount-empty', message: 'Amount cell is empty.' };
  }
  let currencyHint: string | undefined;
  for (const [pattern, code] of CURRENCY_HINTS) {
    if (pattern.test(text)) {
      currencyHint = code;
      break;
    }
  }

  let negative = false;
  let body = text;
  if (/^\(.*\)$/u.test(body)) {
    negative = true;
    body = body.slice(1, -1);
  }
  if (body.startsWith('-')) {
    negative = !negative;
    body = body.slice(1);
  } else if (body.endsWith('-')) {
    negative = !negative;
    body = body.slice(0, -1);
  }

  const digits = body.replace(/[^0-9.,]/gu, '');
  if (!/[0-9]/u.test(digits)) {
    return {
      ok: false,
      code: 'amount-not-numeric',
      message: `Amount "${text}" contains no digits.`,
      currencyHint,
    };
  }

  const lastDot = digits.lastIndexOf('.');
  const lastComma = digits.lastIndexOf(',');
  let decimalIndex = -1;

  if (lastDot >= 0 && lastComma >= 0) {
    decimalIndex = Math.max(lastDot, lastComma);
  } else if (lastDot >= 0 || lastComma >= 0) {
    const separator = lastDot >= 0 ? '.' : ',';
    const separatorIndex = lastDot >= 0 ? lastDot : lastComma;
    const trailing = digits.length - separatorIndex - 1;
    if (countChar(digits, separator) > 1) {
      decimalIndex = -1;
    } else if (trailing === 3) {
      if (separator === '.') {
        return {
          ok: false,
          code: 'amount-precision',
          message: `Amount "${text}" has three decimal places; cents cannot be represented.`,
          currencyHint,
        };
      }
      decimalIndex = -1;
    } else if (trailing >= 4) {
      return {
        ok: false,
        code: 'amount-malformed',
        message: `Amount "${text}" is not a valid money literal.`,
        currencyHint,
      };
    } else {
      decimalIndex = separatorIndex;
    }
  }

  const integerDigits = (decimalIndex >= 0 ? digits.slice(0, decimalIndex) : digits).replace(/[^0-9]/gu, '');
  const fractionDigits = decimalIndex >= 0 ? digits.slice(decimalIndex + 1).replace(/[^0-9]/gu, '') : '';
  if (fractionDigits.length > 2) {
    return {
      ok: false,
      code: 'amount-precision',
      message: `Amount "${text}" has more than two decimal places; cents cannot be represented.`,
      currencyHint,
    };
  }

  const padded = `${fractionDigits}00`.slice(0, 2);
  const magnitude = BigInt(integerDigits || '0') * 100n + BigInt(padded || '0');
  if (magnitude > BigInt(Number.MAX_SAFE_INTEGER)) {
    return {
      ok: false,
      code: 'amount-too-large',
      message: `Amount "${text}" is too large to represent in cents.`,
      currencyHint,
    };
  }
  const signed = negative ? -magnitude : magnitude;
  return { ok: true, cents: Number(signed), currencyHint };
}

/** Format signed cents as a plain decimal string, e.g. -200 -> "-2.00". */
export function formatMoney(cents: number): string {
  const negative = cents < 0;
  const absolute = Math.abs(cents);
  const text = `${Math.floor(absolute / 100)}.${String(absolute % 100).padStart(2, '0')}`;
  return negative ? `-${text}` : text;
}

/* ------------------------------------------------------------------- date */

export interface ParsedDate {
  readonly ok: boolean;
  readonly value?: string;
  readonly code?: string;
  readonly message?: string;
}

function buildDate(year: number, month: number, day: number, text: string): ParsedDate {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1]) {
    return { ok: false, code: 'date-invalid', message: `Date "${text}" is not a real calendar date.` };
  }
  const value = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { ok: true, value };
}

/** Parse an optional date. Unambiguous formats only; ambiguity is an error. */
export function parseReportDate(raw: string): ParsedDate {
  const text = raw.trim();
  if (!text) return { ok: true };

  let match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/u.exec(text);
  if (match) return buildDate(Number(match[1]), Number(match[2]), Number(match[3]), text);

  match = /^(\d{4})年(\d{1,2})月(\d{1,2})日/u.exec(text);
  if (match) return buildDate(Number(match[1]), Number(match[2]), Number(match[3]), text);

  match = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/u.exec(text);
  if (match) {
    const first = Number(match[1]);
    const second = Number(match[2]);
    const year = Number(match[3]);
    if (first > 12 && second <= 12) return buildDate(year, second, first, text);
    if (second > 12 && first <= 12) return buildDate(year, first, second, text);
    return {
      ok: false,
      code: 'date-ambiguous',
      message: `Date "${text}" is ambiguous; use YYYY-MM-DD.`,
    };
  }

  return { ok: false, code: 'date-invalid', message: `Date "${text}" is not a recognised date.` };
}

/* ------------------------------------------------------------------- kind */

const REFUND_PATTERN = /refund|chargeback|reversal|credit\s*(memo|note)|returned|退货|退款|冲销|返还/iu;
const CHARGE_PATTERN = /charge|payment|purchase|sale|debit|expense|invoice|收费|付款|销售|支出|消费|借方/iu;

export function detectReportKind(raw: string): { readonly kind: ReportKind; readonly recognized: boolean } {
  const text = raw.trim();
  if (!text) return { kind: 'charge', recognized: true };
  if (REFUND_PATTERN.test(text)) return { kind: 'refund', recognized: true };
  if (CHARGE_PATTERN.test(text)) return { kind: 'charge', recognized: true };
  return { kind: 'other', recognized: false };
}

/* ---------------------------------------------------------------- headers */

export type ReportColumnRole = 'id' | 'amount' | 'date' | 'kind' | 'currency' | 'description';

/** Common English and Chinese headers for local ledgers. */
const HEADER_ALIASES: Record<ReportColumnRole, readonly string[]> = {
  id: [
    'id', 'identifier', 'itemid', 'invoiceid', 'invoiceno', 'invoicenumber', 'number', 'no',
    'ref', 'reference', 'code', 'orderid', 'orderno', 'docid', 'documentno',
    '编号', '单号', '发票号', '发票号码', '凭证号', '订单号', '票号', '记录编号', '流水号',
  ],
  amount: [
    'amount', 'total', 'value', 'price', 'sum', 'netamount', 'grossamount', 'totalamount',
    '金额', '合计', '数额', '价税合计', '小计', '总金额',
  ],
  date: [
    'date', 'transactiondate', 'postingdate', '日期', '时间', '发生日期', '记账日期', '交易日期',
  ],
  kind: [
    'type', 'kind', 'category', 'transactiontype', 'entrytype',
    '类型', '类别', '种类', '交易类型', '项目类型', '费用类型',
  ],
  currency: [
    'currency', 'currencycode', 'ccy', '币种', '货币', '币别', '货币代码', '结算币种',
  ],
  description: [
    'description', 'desc', 'detail', 'details', 'note', 'notes', 'memo', 'item', 'product',
    'label', 'summary', '摘要', '说明', '备注', '项目', '名称', '商品', '事由',
  ],
};

function normalizeHeader(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\s_\-.:：、]/gu, '')
    .replace(/[（]/gu, '(')
    .replace(/[）]/gu, ')')
    .trim();
}

export interface DetectedColumns {
  readonly columns: Partial<Record<ReportColumnRole, number>>;
  readonly unmapped: string[];
}

/** Map header cells onto roles, preferring exact matches then long contains. */
export function detectReportColumns(header: readonly string[]): DetectedColumns {
  const normalized = header.map(normalizeHeader);
  const columns: Partial<Record<ReportColumnRole, number>> = {};
  const taken = new Set<number>();
  const roles: ReportColumnRole[] = ['id', 'amount', 'currency', 'date', 'kind', 'description'];

  for (const role of roles) {
    for (let index = 0; index < normalized.length; index += 1) {
      if (taken.has(index)) continue;
      if (HEADER_ALIASES[role].includes(normalized[index])) {
        columns[role] = index;
        taken.add(index);
        break;
      }
    }
  }

  for (const role of roles) {
    if (columns[role] !== undefined) continue;
    const aliases = HEADER_ALIASES[role]
      .filter((alias) => alias.length >= 4)
      .sort((left, right) => right.length - left.length);
    for (const alias of aliases) {
      for (let index = 0; index < normalized.length; index += 1) {
        if (taken.has(index)) continue;
        if (normalized[index].includes(alias)) {
          columns[role] = index;
          taken.add(index);
          break;
        }
      }
      if (columns[role] !== undefined) break;
    }
  }

  const unmapped = header.filter((_, index) => !taken.has(index) && header[index].trim() !== '');
  return { columns, unmapped };
}

/* ----------------------------------------------------------------- source */

/** Human readable provenance reference, e.g. "ledger.csv · row 3". */
export function describeSource(source: ReportSource): string {
  const parts: string[] = [source.filename];
  if (source.sheet) parts.push(`sheet ${source.sheet}`);
  if (source.row !== undefined) parts.push(`row ${source.row}`);
  if (source.page !== undefined) parts.push(`page ${source.page}`);
  if (source.paragraph !== undefined) parts.push(`paragraph ${source.paragraph}`);
  return parts.join(' · ');
}

/* -------------------------------------------------------------- csv input */

export interface CsvImportOptions {
  /** Sheet name to attach to every source reference (spreadsheet-backed CSVs). */
  readonly sheet?: string;
}

interface CsvRow {
  readonly cells: string[];
  readonly line: number;
}

function clampText(value: string): string {
  return value.length > REPORT_LIMITS.maxCellTextLength
    ? `${value.slice(0, REPORT_LIMITS.maxCellTextLength)}…`
    : value;
}

/**
 * Import CSV text into reviewed records.
 *
 * Rows that cannot be read become invalid records plus a precise issue; they
 * are never dropped silently and never coerced to zero.
 */
export function importCsv(text: string, filename: string, options: CsvImportOptions = {}): ReportInput {
  const issues: ReportIssue[] = [];
  const records: ReportRecord[] = [];

  let source = text;
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
  const byteLength = new TextEncoder().encode(source).length;
  if (byteLength > REPORT_LIMITS.maxInputBytes) {
    issues.push({
      severity: 'error',
      code: 'input-too-large',
      message: `Input is ${byteLength} bytes, above the ${REPORT_LIMITS.maxInputBytes} byte limit; nothing was read.`,
    });
    return { filename, records, issues, totalRows: 0 };
  }

  const rows: CsvRow[] = [];
  let cursor = 0;
  let nextLine = 1;
  Papa.parse<string[]>(source, {
    skipEmptyLines: false,
    step: (results) => {
      const end = results.meta.cursor;
      const raw = source.slice(cursor, end);
      const line = nextLine;
      nextLine += countChar(raw, '\n');
      cursor = end;
      rows.push({ cells: results.data ?? [], line });
    },
  });

  const headerIndex = rows.findIndex((row) => row.cells.some((cell) => cell.trim() !== ''));
  if (headerIndex < 0) {
    issues.push({ severity: 'error', code: 'input-empty', message: 'No header row was found.' });
    return { filename, records, issues, totalRows: 0 };
  }

  const header = rows[headerIndex].cells;
  const { columns, unmapped } = detectReportColumns(header);
  if (unmapped.length) {
    issues.push({
      severity: 'info',
      code: 'columns-unmapped',
      message: `Ignored unmapped columns: ${unmapped.join(', ')}.`,
      source: { filename, sheet: options.sheet, row: rows[headerIndex].line },
    });
  }

  const idColumn = columns.id;
  const amountColumn = columns.amount;
  if (idColumn === undefined || amountColumn === undefined) {
    const missing: string[] = [];
    if (idColumn === undefined) {
      missing.push(`identifier (id, invoice no, ${HEADER_ALIASES.id.slice(0, 2).join(', ')}, 编号, 单号)`);
    }
    if (amountColumn === undefined) {
      missing.push(`amount (amount, total, ${HEADER_ALIASES.amount.slice(0, 2).join(', ')}, 金额, 合计)`);
    }
    issues.push({
      severity: 'error',
      code: 'missing-column',
      message: `Required column not found: ${missing.join('; ')}.`,
      source: { filename, sheet: options.sheet, row: rows[headerIndex].line },
    });
    return { filename, records, issues, totalRows: 0 };
  }

  const dataRows = rows.slice(headerIndex + 1).filter((row) => row.cells.some((cell) => cell.trim() !== ''));
  if (dataRows.length > REPORT_LIMITS.maxRowsPerInput) {
    issues.push({
      severity: 'error',
      code: 'too-many-rows',
      message: `Input has ${dataRows.length} rows, above the ${REPORT_LIMITS.maxRowsPerInput} row limit.`,
    });
    dataRows.length = REPORT_LIMITS.maxRowsPerInput;
  }

  for (const row of dataRows) {
    const sourceRef: ReportSource = { filename, sheet: options.sheet, row: row.line };
    const idRaw = clampText((row.cells[idColumn] ?? '').trim());
    const amountRaw = row.cells[amountColumn] ?? '';

    if (!idRaw) {
      const message = `Row ${row.line} has no identifier; the row was excluded.`;
      issues.push({ severity: 'error', code: 'missing-id', message, source: sourceRef });
      records.push({ source: sourceRef, valid: false, error: { code: 'missing-id', message } });
      continue;
    }

    const money = parseMoneyAmount(amountRaw);
    if (!money.ok) {
      const message = `Row ${row.line} (${idRaw}) has an unusable amount "${amountRaw.trim()}": ${money.message ?? 'unusable value'}`;
      issues.push({ severity: 'error', code: money.code ?? 'amount-malformed', message, source: sourceRef });
      records.push({
        source: sourceRef,
        id: idRaw,
        valid: false,
        error: { code: money.code ?? 'amount-malformed', message },
      });
      continue;
    }

    const notes: string[] = [];
    let date: string | undefined;
    const dateColumn = columns.date;
    if (dateColumn !== undefined) {
      const dateRaw = (row.cells[dateColumn] ?? '').trim();
      const parsedDate = parseReportDate(dateRaw);
      if (!parsedDate.ok) {
        notes.push('date dropped');
        issues.push({
          severity: 'warning',
          code: parsedDate.code ?? 'date-invalid',
          message: `Row ${row.line} (${idRaw}): ${parsedDate.message ?? 'unusable date'} The figure was kept without a date.`,
          source: sourceRef,
        });
      } else {
        date = parsedDate.value;
      }
    }

    const kindColumn = columns.kind;
    let kind: ReportKind = 'charge';
    if (kindColumn !== undefined) {
      const kindRaw = (row.cells[kindColumn] ?? '').trim();
      const detected = detectReportKind(kindRaw);
      kind = detected.kind;
      if (!detected.recognized) {
        issues.push({
          severity: 'warning',
          code: 'unrecognized-kind',
          message: `Row ${row.line} (${idRaw}) has an unknown type "${kindRaw}"; it was treated as a non-refund entry.`,
          source: sourceRef,
        });
      }
    }

    let currency = '';
    const currencyColumn = columns.currency;
    if (currencyColumn !== undefined) {
      currency = (row.cells[currencyColumn] ?? '').trim().toUpperCase();
    }
    if (!currency) currency = money.currencyHint ?? UNSPECIFIED_CURRENCY;

    let description = '';
    const descriptionColumn = columns.description;
    if (descriptionColumn !== undefined) {
      description = clampText((row.cells[descriptionColumn] ?? '').trim());
    }

    records.push({
      source: sourceRef,
      id: idRaw,
      amountCents: money.cents,
      currency,
      date,
      kind,
      description,
      notes: notes.length ? notes.join('; ') : undefined,
      valid: true,
    });
  }

  return { filename, records, issues, totalRows: dataRows.length };
}

/* ------------------------------------------------------------ model build */

export interface ReportModelOptions {
  readonly title?: string;
  readonly createdAt?: string;
}

function incompleteReportModel(
  inputs: ReportInput[],
  options: ReportModelOptions,
  cause: ReportIssue,
): ReportModel {
  const limitIssues = inputs.flatMap((input) => input.issues).filter(isReportLimitIssue);
  const detail = limitIssues[0] ?? cause;
  const issues = [
    ...limitIssues.slice(0, Math.max(0, REPORT_LIMITS.maxIssues - 1)),
    {
      severity: 'error' as const,
      code: 'report-incomplete',
      message: `No partial report was produced. ${detail.message} Reduce or split the inputs, then scan again.`,
      source: detail.source,
    },
  ];
  return {
    complete: false,
    title: options.title ?? 'Lite Cowork Report',
    createdAt: options.createdAt ?? new Date().toISOString(),
    entries: [],
    included: [],
    sources: [],
    issues,
    coverage: [],
    totals: [],
  };
}

interface FlatRecord {
  readonly inputIndex: number;
  readonly record: ReportRecord;
  readonly sourceId: string;
}

/**
 * Effective signed amount of a record.
 *
 * A refund subtracts exactly once regardless of how the source wrote the
 * sign, so `2.00` and `-2.00` both reduce the total by 2.00.
 */
export function effectiveAmountCents(record: ReportRecord): number {
  const cents = record.amountCents ?? 0;
  return record.kind === 'refund' ? -Math.abs(cents) : cents;
}

function figureSignature(record: ReportRecord): string {
  const amount = effectiveAmountCents(record);
  const currency = record.currency ?? UNSPECIFIED_CURRENCY;
  const kind = record.kind ?? 'charge';
  const date = record.date ?? '';
  return `${amount}|${currency}|${kind}|${date}`;
}

function compareSourcePreference(left: ReportSource, right: ReportSource): number {
  const leftPath = left.filename.replace(/\\/gu, '/');
  const rightPath = right.filename.replace(/\\/gu, '/');
  const depthDifference = leftPath.split('/').filter(Boolean).length - rightPath.split('/').filter(Boolean).length;
  if (depthDifference !== 0) return depthDifference;
  const leftName = leftPath.toLowerCase();
  const rightName = rightPath.toLowerCase();
  if (leftName !== rightName) return leftName < rightName ? -1 : 1;
  return (left.row ?? left.page ?? left.paragraph ?? 0) - (right.row ?? right.page ?? right.paragraph ?? 0);
}

function makeEntry(item: FlatRecord, status: ReportEntryStatus, included: boolean, note?: string): ReportEntry {
  const record = item.record;
  return {
    id: record.id ?? '',
    amountCents: effectiveAmountCents(record),
    currency: record.currency ?? UNSPECIFIED_CURRENCY,
    date: record.date,
    kind: record.kind ?? 'charge',
    description: record.description ?? '',
    status,
    included,
    sourceId: item.sourceId,
    source: record.source,
    reference: describeSource(record.source),
    notes: note ?? record.notes,
  };
}

const SEVERITY_RANK: Record<ReportIssueSeverity, number> = { error: 0, warning: 1, info: 2 };

/**
 * Review imported records into a report model.
 *
 * Identical figures sharing one identifier are counted once and reported.
 * Figures that share an identifier but disagree are never silently resolved:
 * all versions are excluded and the conflict is raised as an error.
 */
export function buildReportModel(inputs: ReportInput[], options: ReportModelOptions = {}): ReportModel {
  const inputIssues = inputs.flatMap((input) => input.issues);
  const inputLimitIssue = inputIssues.find(isReportLimitIssue);
  if (inputLimitIssue) return incompleteReportModel(inputs, options, inputLimitIssue);
  if (inputIssues.length > REPORT_LIMITS.maxIssues) {
    return incompleteReportModel(inputs, options, {
      severity: 'error',
      code: 'too-many-issues',
      message: `Inputs contain ${inputIssues.length} issues, above the ${REPORT_LIMITS.maxIssues} issue limit.`,
    });
  }
  const recordCount = inputs.reduce((total, input) => total + input.records.length, 0);
  if (recordCount > REPORT_LIMITS.maxEntries) {
    return incompleteReportModel(inputs, options, {
      severity: 'error',
      code: 'too-many-entries',
      message: `Combined inputs contain ${recordCount} records, above the ${REPORT_LIMITS.maxEntries} report limit.`,
    });
  }

  const sources: ReportSourceRecord[] = [];
  const flat: FlatRecord[] = [];
  let counter = 0;
  for (let inputIndex = 0; inputIndex < inputs.length; inputIndex += 1) {
    const input = inputs[inputIndex];
    for (const record of input.records) {
      const sourceOnly = record.source.sheet === undefined && record.source.row === undefined &&
        record.source.page === undefined && record.source.paragraph === undefined;
      const fileLevelFailure = !record.valid && record.id === undefined && record.amountCents === undefined && sourceOnly;
      const sourceId = fileLevelFailure ? '' : `S${++counter}`;
      if (!fileLevelFailure) {
        sources.push({
          id: sourceId,
          source: record.source,
          reference: describeSource(record.source),
          note: record.valid ? record.notes : record.error?.message,
        });
      }
      flat.push({ inputIndex, record, sourceId });
    }
  }

  const issues: ReportIssue[] = [];
  for (const input of inputs) issues.push(...input.issues);

  const order: string[] = [];
  const groups = new Map<string, FlatRecord[]>();
  for (const item of flat) {
    if (!item.record.valid || item.record.id === undefined) continue;
    const key = item.record.id;
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
      order.push(key);
    }
    group.push(item);
  }

  const entries: ReportEntry[] = [];
  const statusBySource = new Map<string, ReportEntryStatus>();
  for (const key of order) {
    const group = groups.get(key) ?? [];
    const first = group[0].record;
    const baseline = figureSignature(first);
    const identical = group.every((item) => figureSignature(item.record) === baseline);
    if (identical) {
      const preferred = group.reduce((best, item) =>
        compareSourcePreference(item.record.source, best.record.source) < 0 ? item : best,
      );
      group.forEach((item) => {
        const included = item === preferred;
        const status: ReportEntryStatus = included ? 'included' : 'duplicate';
        const note = included ? undefined : `duplicate of ${preferred.sourceId}, counted once`;
        entries.push(makeEntry(item, status, included, note));
        statusBySource.set(item.sourceId, status);
      });
      if (group.length > 1) {
        issues.push({
          severity: 'info',
          code: 'duplicate-identical',
          message: `Identifier "${key}" appears ${group.length} times with identical figures; it was counted once.`,
          source: preferred.record.source,
          detail: group.map((item) => `${item.sourceId} ${describeSource(item.record.source)}`).join('; '),
        });
      }
    } else {
      for (const item of group) {
        entries.push(makeEntry(item, 'conflict', false, 'conflicting figure, excluded from totals'));
        statusBySource.set(item.sourceId, 'conflict');
      }
      issues.push({
        severity: 'error',
        code: 'duplicate-conflict',
        message: `Identifier "${key}" appears ${group.length} times with conflicting figures; every version was excluded from the totals.`,
        source: first.source,
        detail: group
          .map((item) => `${item.sourceId}: ${formatMoney(effectiveAmountCents(item.record))} ${item.record.currency ?? '(unspecified)'} (${item.record.kind ?? 'charge'})`)
          .join('; '),
      });
    }
  }

  if (entries.length > REPORT_LIMITS.maxEntries) {
    return incompleteReportModel(inputs, options, {
      severity: 'error',
      code: 'too-many-entries',
      message: `The reviewed report exceeds the ${REPORT_LIMITS.maxEntries} entry limit.`,
    });
  }

  if (issues.length > REPORT_LIMITS.maxIssues) {
    return incompleteReportModel(inputs, options, {
      severity: 'error',
      code: 'too-many-issues',
      message: `The review produced ${issues.length} issues, above the ${REPORT_LIMITS.maxIssues} issue limit.`,
    });
  }

  const included = entries.filter((entry) => entry.included);
  const buckets = new Map<string, { cents: number; count: number }>();
  for (const entry of included) {
    const bucket = buckets.get(entry.currency) ?? { cents: 0, count: 0 };
    bucket.cents += entry.amountCents;
    bucket.count += 1;
    buckets.set(entry.currency, bucket);
  }
  const totals: ReportTotal[] = [...buckets.entries()]
    .sort((left, right) => {
      if (left[0] === UNSPECIFIED_CURRENCY) return 1;
      if (right[0] === UNSPECIFIED_CURRENCY) return -1;
      return left[0].localeCompare(right[0]);
    })
    .map(([currency, bucket]) => ({
      currency,
      label: currency || '(unspecified)',
      amountCents: bucket.cents,
      entryCount: bucket.count,
    }));

  const named = totals.filter((total) => total.currency !== UNSPECIFIED_CURRENCY);
  if (named.length > 1) {
    issues.push({
      severity: 'warning',
      code: 'incompatible-currencies',
      message: `Figures use ${named.length} different currencies (${named.map((total) => total.currency).join(', ')}); they were never combined into one total.`,
      detail: named.map((total) => `${total.label}: ${formatMoney(total.amountCents)}`).join('; '),
    });
  }
  if (named.length && totals.some((total) => total.currency === UNSPECIFIED_CURRENCY)) {
    issues.push({
      severity: 'warning',
      code: 'currency-unspecified',
      message: 'Some rows carry no currency; they were totalled separately and never merged with a named currency.',
    });
  }

  const coverage: ReportCoverage[] = inputs.map((input, inputIndex) => {
    const mine = flat.filter((item) => item.inputIndex === inputIndex);
    let includedRows = 0;
    let duplicateRows = 0;
    let conflictRows = 0;
    let rejectedRows = 0;
    for (const item of mine) {
      if (!item.record.valid) {
        rejectedRows += 1;
        continue;
      }
      const status = statusBySource.get(item.sourceId);
      if (status === 'included') includedRows += 1;
      else if (status === 'duplicate') duplicateRows += 1;
      else if (status === 'conflict') conflictRows += 1;
    }
    const totalRows = mine.length;
    return {
      filename: input.filename,
      totalRows,
      includedRows,
      duplicateRows,
      conflictRows,
      rejectedRows,
      coverage: totalRows ? includedRows / totalRows : 0,
    };
  });

  issues.sort((left, right) => SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity]);
  return {
    complete: true,
    title: options.title ?? 'Lite Cowork Report',
    createdAt: options.createdAt ?? new Date().toISOString(),
    entries,
    included,
    sources,
    issues,
    coverage,
    totals,
  };
}

/* ------------------------------------------------------------- workbook */

const STYLE = {
  default: 0,
  header: 1,
  money: 2,
  date: 3,
  label: 4,
  title: 5,
  moneyBold: 6,
  wrap: 7,
  subtitle: 8,
  textBorder: 9,
  moneyBorder: 10,
  dateBorder: 11,
} as const;

const CONTENT_TYPES_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';
const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const OFFICE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function escapeXml(value: unknown): string {
  const source = String(value ?? '');
  let valid = '';
  for (const char of source) {
    const point = char.codePointAt(0) ?? 0;
    if (point === 0x9 || point === 0xa || point === 0xd ||
      (point >= 0x20 && point <= 0xd7ff) ||
      (point >= 0xe000 && point <= 0xfffd) ||
      (point >= 0x10000 && point <= 0x10ffff)) valid += char;
  }
  return valid
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&apos;');
}

function columnName(index: number): string {
  let value = index + 1;
  let name = '';
  while (value > 0) {
    const remainder = (value - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    value = Math.floor((value - 1) / 26);
  }
  return name;
}

function stylesXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
    + `<numFmts count="2"><numFmt numFmtId="164" formatCode="#,##0.00"/><numFmt numFmtId="165" formatCode="yyyy\\-mm\\-dd"/></numFmts>`
    + `<fonts count="5">`
    + `<font><sz val="11"/><color theme="1"/><name val="Calibri"/><family val="2"/><scheme val="minor"/></font>`
    + `<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/><family val="2"/><scheme val="minor"/></font>`
    + `<font><b/><sz val="16"/><color rgb="FF253C33"/><name val="Calibri"/><family val="2"/><scheme val="minor"/></font>`
    + `<font><b/><sz val="11"/><color rgb="FF253C33"/><name val="Calibri"/><family val="2"/><scheme val="minor"/></font>`
    + `<font><i/><sz val="10"/><color rgb="FF59665F"/><name val="Calibri"/><family val="2"/><scheme val="minor"/></font>`
    + `</fonts>`
    + `<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>`
    + `<fill><patternFill patternType="solid"><fgColor rgb="FF253C33"/><bgColor indexed="64"/></patternFill></fill></fills>`
    + `<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>`
    + `<border><left/><right/><top/><bottom style="thin"><color rgb="FFB7C4BC"/></bottom><diagonal/></border></borders>`
    + `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>`
    + `<cellXfs count="12">`
    + `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>`
    + `<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>`
    + `<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`
    + `<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`
    + `<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/>`
    + `<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>`
    + `<xf numFmtId="164" fontId="3" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>`
    + `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>`
    + `<xf numFmtId="0" fontId="4" fillId="0" borderId="0" xfId="0" applyFont="1"/>`
    + `<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>`
    + `<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>`
    + `<xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>`
    + `</cellXfs>`
    + `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>`
    + `</styleSheet>`;
}

interface SheetCell {
  readonly v: string | number | null;
  readonly s?: number;
}

interface SheetRow {
  readonly cells: SheetCell[];
  readonly height?: number;
}

interface SheetSpec {
  readonly name: string;
  readonly rows: SheetRow[];
  readonly widths: readonly number[];
  readonly freezeRows: number;
  readonly filterRef?: string;
  readonly merges: readonly string[];
}

function cellXml(ref: string, cell: SheetCell): string {
  const style = cell.s === undefined ? '' : ` s="${cell.s}"`;
  if (cell.v === null || cell.v === undefined) return `<c r="${ref}"${style}/>`;
  if (typeof cell.v === 'number' && Number.isFinite(cell.v)) return `<c r="${ref}"${style}><v>${cell.v}</v></c>`;
  return `<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${escapeXml(cell.v)}</t></is></c>`;
}

function sheetXml(spec: SheetSpec): string {
  const parts: string[] = [];
  parts.push('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>');
  parts.push('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">');
  parts.push(`<dimension ref="A1:${columnName(spec.widths.length - 1)}${Math.max(spec.rows.length, 1)}"/>`);
  parts.push(`<sheetViews><sheetView showGridLines="0" workbookViewId="0"><pane ySplit="${spec.freezeRows}" topLeftCell="A${spec.freezeRows + 1}" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A${spec.freezeRows + 1}" sqref="A${spec.freezeRows + 1}"/></sheetView></sheetViews>`);
  parts.push('<sheetFormatPr defaultRowHeight="15"/>');
  parts.push(`<cols>${spec.widths.map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`).join('')}</cols>`);
  parts.push('<sheetData>');
  spec.rows.forEach((row, index) => {
    const number = index + 1;
    const height = row.height === undefined ? '' : ` ht="${row.height}" customHeight="1"`;
    const cells = row.cells.map((cell, column) => cellXml(`${columnName(column)}${number}`, cell)).join('');
    parts.push(`<row r="${number}"${height}>${cells}</row>`);
  });
  parts.push('</sheetData>');
  if (spec.filterRef) parts.push(`<autoFilter ref="${spec.filterRef}"/>`);
  if (spec.merges.length) {
    parts.push(`<mergeCells count="${spec.merges.length}">${spec.merges.map((merge) => `<mergeCell ref="${merge}"/>`).join('')}</mergeCells>`);
  }
  parts.push('<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>');
  parts.push('</worksheet>');
  return parts.join('');
}

function excelSerial(date: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(date);
  if (!match) return null;
  const utc = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Math.round((utc - Date.UTC(1899, 11, 30)) / 86_400_000);
}

function headerRow(labels: readonly string[]): SheetRow {
  return { cells: labels.map((label) => ({ v: label, s: STYLE.header })) };
}

function summarySheet(model: ReportModel): SheetSpec {
  const rows: SheetRow[] = [];
  const errorCount = model.issues.filter((issue) => issue.severity === 'error').length;
  const warningCount = model.issues.filter((issue) => issue.severity === 'warning').length;
  const infoCount = model.issues.filter((issue) => issue.severity === 'info').length;
  const rowsRead = model.coverage.reduce((sum, item) => sum + item.totalRows, 0);
  const duplicates = model.coverage.reduce((sum, item) => sum + item.duplicateRows, 0);
  const conflicts = model.coverage.reduce((sum, item) => sum + item.conflictRows, 0);
  const rejected = model.coverage.reduce((sum, item) => sum + item.rejectedRows, 0);

  rows.push({ cells: [{ v: model.title, s: STYLE.title }], height: 24 });
  rows.push({
    cells: [{
      v: `Generated ${model.createdAt} · ${model.coverage.length} input(s) · ${model.included.length} figure(s) · ${model.issues.length} issue(s)`,
      s: STYLE.subtitle,
    }],
  });
  rows.push({ cells: [] });
  rows.push(headerRow(['Metric', 'Value']));

  const metrics: Array<[string, string | number]> = [
    ['Report title', model.title],
    ['Generated (UTC)', model.createdAt],
    ['Input files', model.coverage.length],
    ['Rows read', rowsRead],
    ['Figures included', model.included.length],
    ['Duplicates collapsed', duplicates],
    ['Conflicting records', conflicts],
    ['Rejected rows', rejected],
    ['Issues (error/warning/info)', `${errorCount} / ${warningCount} / ${infoCount}`],
  ];
  if (model.totals.length === 1) {
    metrics.push([`Total (${model.totals[0].label})`, model.totals[0].amountCents / 100]);
  }
  for (const [label, value] of metrics) {
    const numeric = typeof value === 'number' && label.startsWith('Total');
    rows.push({
      cells: [
        { v: label, s: STYLE.label },
        numeric ? { v: value, s: STYLE.moneyBold } : { v: String(value), s: STYLE.wrap },
      ],
    });
  }

  rows.push({ cells: [] });
  rows.push(headerRow(['Currency', 'Total', 'Entries', 'Note']));
  for (const total of model.totals) {
    rows.push({
      cells: [
        { v: total.label, s: STYLE.label },
        { v: total.amountCents / 100, s: STYLE.moneyBold },
        { v: total.entryCount, s: STYLE.wrap },
        { v: 'Sum of included figures only', s: STYLE.wrap },
      ],
    });
  }

  rows.push({ cells: [] });
  rows.push(headerRow(['Input file', 'Rows', 'Included', 'Duplicates', 'Conflicts']));
  for (const coverage of model.coverage) {
    rows.push({
      cells: [
        { v: coverage.filename, s: STYLE.textBorder },
        { v: coverage.totalRows, s: STYLE.textBorder },
        { v: coverage.includedRows, s: STYLE.textBorder },
        { v: coverage.duplicateRows, s: STYLE.textBorder },
        { v: coverage.conflictRows, s: STYLE.textBorder },
      ],
    });
  }

  return {
    name: 'Summary',
    rows,
    widths: [30, 18, 12, 14, 34],
    freezeRows: 4,
    merges: ['A1:E1', 'A2:E2'],
  };
}

function detailSheet(model: ReportModel): SheetSpec {
  const rows: SheetRow[] = [];
  rows.push({ cells: [{ v: 'Detail', s: STYLE.title }], height: 24 });
  rows.push({
    cells: [{ v: 'Included figures with the exact source each one came from.', s: STYLE.subtitle }],
  });
  rows.push({ cells: [] });
  rows.push(headerRow([
    'ID', 'Date', 'Description', 'Kind', 'Currency', 'Amount', 'Status', 'Source', 'Source ID', 'Notes',
  ]));

  for (const entry of model.included) {
    rows.push({
      cells: [
        { v: entry.id, s: STYLE.textBorder },
        { v: entry.date ? excelSerial(entry.date) : null, s: STYLE.dateBorder },
        { v: entry.description, s: STYLE.textBorder },
        { v: entry.kind, s: STYLE.textBorder },
        { v: entry.currency || '(unspecified)', s: STYLE.textBorder },
        { v: entry.amountCents / 100, s: STYLE.moneyBorder },
        { v: entry.status, s: STYLE.textBorder },
        { v: entry.reference, s: STYLE.textBorder },
        { v: entry.sourceId, s: STYLE.textBorder },
        { v: entry.notes ?? null, s: STYLE.textBorder },
      ],
    });
  }

  rows.push({ cells: [] });
  for (const total of model.totals) {
    const cells: SheetCell[] = [{ v: `TOTAL (${total.label})`, s: STYLE.label }];
    while (cells.length < 5) cells.push({ v: null });
    cells.push({ v: total.amountCents / 100, s: STYLE.moneyBold });
    while (cells.length < 10) cells.push({ v: null });
    rows.push({ cells });
  }

  const lastDataRow = 4 + model.included.length;
  return {
    name: 'Detail',
    rows,
    widths: [16, 12, 34, 10, 12, 14, 12, 30, 10, 28],
    freezeRows: 4,
    filterRef: model.included.length ? `A4:J${lastDataRow}` : undefined,
    merges: ['A1:J1', 'A2:J2'],
  };
}

function issuesSheet(model: ReportModel): SheetSpec {
  const rows: SheetRow[] = [];
  rows.push({ cells: [{ v: 'Issues', s: STYLE.title }], height: 24 });
  rows.push({
    cells: [{ v: 'Everything that needed a human decision, with its exact location.', s: STYLE.subtitle }],
  });
  rows.push({ cells: [] });
  rows.push(headerRow(['Severity', 'Code', 'Message', 'Source', 'Detail']));

  if (!model.issues.length) {
    rows.push({ cells: [{ v: 'No issues found.', s: STYLE.wrap }] });
  }
  for (const issue of model.issues) {
    rows.push({
      cells: [
        { v: issue.severity, s: issue.severity === 'error' ? STYLE.label : STYLE.textBorder },
        { v: issue.code, s: STYLE.textBorder },
        { v: issue.message, s: STYLE.textBorder },
        { v: issue.source ? describeSource(issue.source) : null, s: STYLE.textBorder },
        { v: issue.detail ?? null, s: STYLE.textBorder },
      ],
    });
  }

  const lastRow = 4 + Math.max(model.issues.length, 1);
  return {
    name: 'Issues',
    rows,
    widths: [12, 24, 62, 34, 44],
    freezeRows: 4,
    filterRef: `A4:E${lastRow}`,
    merges: ['A1:E1', 'A2:E2'],
  };
}

function sourcesSheet(model: ReportModel): SheetSpec {
  const rows: SheetRow[] = [];
  rows.push({ cells: [{ v: 'Sources', s: STYLE.title }], height: 24 });
  rows.push({
    cells: [{ v: 'Every input row that was read, including the ones that were excluded.', s: STYLE.subtitle }],
  });
  rows.push({ cells: [] });
  rows.push(headerRow(['Source ID', 'File', 'Sheet', 'Row', 'Page', 'Paragraph', 'Reference', 'Note']));

  for (const record of model.sources) {
    rows.push({
      cells: [
        { v: record.id, s: STYLE.textBorder },
        { v: record.source.filename, s: STYLE.textBorder },
        { v: record.source.sheet ?? null, s: STYLE.textBorder },
        { v: record.source.row ?? null, s: STYLE.textBorder },
        { v: record.source.page ?? null, s: STYLE.textBorder },
        { v: record.source.paragraph ?? null, s: STYLE.textBorder },
        { v: record.reference, s: STYLE.textBorder },
        { v: record.note ?? null, s: STYLE.textBorder },
      ],
    });
  }

  const lastRow = 4 + Math.max(model.sources.length, 1);
  return {
    name: 'Sources',
    rows,
    widths: [12, 26, 14, 8, 8, 12, 34, 34],
    freezeRows: 4,
    filterRef: `A4:H${lastRow}`,
    merges: ['A1:H1', 'A2:H2'],
  };
}

/** Build a polished XLSX workbook in memory from a reviewed report model. */
export async function generateReportWorkbook(model: ReportModel): Promise<Uint8Array> {
  assertReportComplete(model);
  const sheets = [summarySheet(model), detailSheet(model), issuesSheet(model), sourcesSheet(model)];
  const zip = new JSZip();

  const overrides = sheets
    .map((_, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
    .join('');
  zip.file('[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${CONTENT_TYPES_NS}">`
    + `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`
    + `<Default Extension="xml" ContentType="application/xml"/>`
    + `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>`
    + overrides
    + `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>`
    + `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>`
    + `<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>`
    + `</Types>`);

  zip.file('_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL_NS}">`
    + `<Relationship Id="rId1" Type="${OFFICE_REL}/officeDocument" Target="xl/workbook.xml"/>`
    + `<Relationship Id="rId2" Type="${OFFICE_REL}/metadata/core-properties" Target="docProps/core.xml"/>`
    + `<Relationship Id="rId3" Type="${OFFICE_REL}/extended-properties" Target="docProps/app.xml"/>`
    + `</Relationships>`);

  const sheetEntries = sheets
    .map((sheet, index) => `<sheet name="${escapeXml(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`)
    .join('');
  zip.file('xl/workbook.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${OFFICE_REL}">`
    + `<sheets>${sheetEntries}</sheets></workbook>`);

  const sheetRels = sheets
    .map((_, index) => `<Relationship Id="rId${index + 1}" Type="${OFFICE_REL}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`)
    .join('');
  zip.file('xl/_rels/workbook.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL_NS}">`
    + sheetRels
    + `<Relationship Id="rId${sheets.length + 1}" Type="${OFFICE_REL}/styles" Target="styles.xml"/>`
    + `</Relationships>`);

  zip.file('xl/styles.xml', stylesXml());
  sheets.forEach((sheet, index) => zip.file(`xl/worksheets/sheet${index + 1}.xml`, sheetXml(sheet)));
  zip.file('docProps/core.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">`
    + `<dc:title>${escapeXml(model.title)}</dc:title><dc:creator>Lite Cowork</dc:creator><cp:lastModifiedBy>Lite Cowork</cp:lastModifiedBy>`
    + `</cp:coreProperties>`);
  zip.file('docProps/app.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">`
    + `<Application>Lite Cowork</Application></Properties>`);

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

/* ---------------------------------------------------------- verification */

export interface ReportWorkbookCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface ParsedSheet {
  readonly name: string;
  readonly rows: Array<Array<string | number | null>>;
}

export interface ReportWorkbookVerification {
  readonly ok: boolean;
  readonly checks: ReportWorkbookCheck[];
  readonly sheetNames: string[];
  readonly sheets: Record<string, ParsedSheet>;
}

function decodeXmlText(value: string): string {
  return value
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&#(\d+);/gu, (_match, code: string) => String.fromCharCode(Number(code)))
    .replace(/&amp;/gu, '&');
}

function parseSheetXml(name: string, xml: string): ParsedSheet {
  const rows: Array<Array<string | number | null>> = [];
  const cellPattern = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gu;
  const rowPattern = /<row\b[^>]*>([\s\S]*?)<\/row>/gu;
  let rowMatch = rowPattern.exec(xml);
  let rowIndex = 0;
  while (rowMatch) {
    const cells: Array<string | number | null> = [];
    const body = rowMatch[1];
    let cellMatch = cellPattern.exec(body);
    while (cellMatch) {
      const attributes = cellMatch[1] ?? '';
      const inner = cellMatch[2] ?? '';
      const refMatch = /r="([A-Z]+)(\d+)"/u.exec(attributes);
      const columnIndex = refMatch ? columnIndexOf(refMatch[1]) : cells.length;
      const typeMatch = /t="([^"]+)"/u.exec(attributes);
      const type = typeMatch ? typeMatch[1] : 'n';
      let value: string | number | null = null;
      if (type === 'inlineStr') {
        const textMatch = /<t\b[^>]*>([\s\S]*?)<\/t>/u.exec(inner);
        value = textMatch ? decodeXmlText(textMatch[1]) : '';
      } else if (type === 's') {
        const valueMatch = /<v>([\s\S]*?)<\/v>/u.exec(inner);
        value = valueMatch ? decodeXmlText(valueMatch[1]) : '';
      } else {
        const valueMatch = /<v>([\s\S]*?)<\/v>/u.exec(inner);
        if (valueMatch) {
          const parsed = Number(valueMatch[1]);
          value = Number.isFinite(parsed) ? parsed : decodeXmlText(valueMatch[1]);
        }
      }
      while (cells.length < columnIndex) cells.push(null);
      cells[columnIndex] = value;
      cellMatch = cellPattern.exec(body);
    }
    cellPattern.lastIndex = 0;
    rows[rowIndex] = cells;
    rowIndex += 1;
    rowMatch = rowPattern.exec(xml);
  }
  return { name, rows };
}

function columnIndexOf(name: string): number {
  let index = 0;
  for (const char of name) index = index * 26 + (char.charCodeAt(0) - 64);
  return index - 1;
}

function findRow(rows: Array<Array<string | number | null>>, first: string, second?: string): number {
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index] ?? [];
    if (row[0] === first && (second === undefined || row[1] === second)) return index;
  }
  return -1;
}

/** Rows of one table: everything after the header until the blank separator. */
function tableRows(rows: Array<Array<string | number | null>>, headerIndex: number): Array<Array<string | number | null>> {
  if (headerIndex < 0) return [];
  const table: Array<Array<string | number | null>> = [];
  for (let index = headerIndex + 1; index < rows.length; index += 1) {
    const row = rows[index] ?? [];
    const empty = row.every((cell) => cell === null || cell === undefined || cell === '');
    if (empty) break;
    table.push(row);
  }
  return table;
}

/**
 * Reopen a generated workbook and check its structure against the model.
 *
 * The bytes are parsed back out of the package, so this verifies what a
 * spreadsheet application will actually read, not the values we intended to
 * write.
 */
export async function verifyReportWorkbook(
  bytes: Uint8Array,
  model?: ReportModel,
): Promise<ReportWorkbookVerification> {
  if (model) assertReportComplete(model);
  const checks: ReportWorkbookCheck[] = [];
  const zip = await JSZip.loadAsync(bytes);

  const requiredParts = [
    '[Content_Types].xml',
    '_rels/.rels',
    'xl/workbook.xml',
    'xl/_rels/workbook.xml.rels',
    'xl/styles.xml',
    'xl/worksheets/sheet1.xml',
    'xl/worksheets/sheet2.xml',
    'xl/worksheets/sheet3.xml',
    'xl/worksheets/sheet4.xml',
  ];
  const missingParts = requiredParts.filter((part) => !zip.file(part));
  checks.push({
    name: 'package-parts',
    ok: missingParts.length === 0,
    detail: missingParts.length ? `missing parts: ${missingParts.join(', ')}` : 'all required parts present',
  });

  const workbookXml = await zip.file('xl/workbook.xml')?.async('string') ?? '';
  const sheetNames = [...workbookXml.matchAll(/<sheet\b[^>]*name="([^"]+)"/gu)].map((match) => decodeXmlText(match[1]));
  const expectedNames = ['Summary', 'Detail', 'Issues', 'Sources'];
  checks.push({
    name: 'sheet-names',
    ok: expectedNames.every((name, index) => sheetNames[index] === name),
    detail: `sheets: ${sheetNames.join(', ') || '(none)'}`,
  });

  const sheetXmls = await Promise.all(expectedNames.map(async (_, index) => {
    const file = zip.file(`xl/worksheets/sheet${index + 1}.xml`);
    return file ? file.async('string') : '';
  }));
  const formulaCells = sheetXmls.reduce((count, xml) => count + (xml.match(/<f[\s>]/gu)?.length ?? 0), 0);
  checks.push({
    name: 'no-formula-cells',
    ok: formulaCells === 0,
    detail: formulaCells === 0 ? 'every value is stored as an inert literal' : `${formulaCells} formula cells found`,
  });

  const sheets: Record<string, ParsedSheet> = {};
  expectedNames.forEach((name, index) => {
    sheets[name] = parseSheetXml(name, sheetXmls[index] ?? '');
  });

  if (model) {
    const detail = sheets.Detail?.rows ?? [];
    const detailHeader = findRow(detail, 'ID', 'Date');
    const detailRows = tableRows(detail, detailHeader);
    const detailIds = detailRows.map((row) => String(row[0] ?? ''));
    const expectedIds = model.included.map((entry) => entry.id);
    checks.push({
      name: 'detail-figures',
      ok: detailIds.length === expectedIds.length && expectedIds.every((id, index) => detailIds[index] === id),
      detail: `detail rows: ${detailIds.length}, expected: ${expectedIds.length}`,
    });

    const detailAmounts = detailRows.map((row) => Number(row[5]));
    const expectedAmounts = model.included.map((entry) => entry.amountCents / 100);
    checks.push({
      name: 'detail-amounts-numeric',
      ok: detailAmounts.length === expectedAmounts.length
        && detailAmounts.every((value, index) => Math.abs(value - expectedAmounts[index]) < 1e-9),
      detail: `amounts: ${detailAmounts.join(', ') || '(none)'}`,
    });

    const summary = sheets.Summary?.rows ?? [];
    const totalsHeader = findRow(summary, 'Currency', 'Total');
    const totalsRows = tableRows(summary, totalsHeader);
    const summaryTotals = totalsRows.map((row) => ({ label: String(row[0] ?? ''), value: Number(row[1]) }));
    const expectedTotals = model.totals.map((total) => ({ label: total.label, value: total.amountCents / 100 }));
    checks.push({
      name: 'summary-totals',
      ok: summaryTotals.length === expectedTotals.length
        && expectedTotals.every((total, index) => summaryTotals[index]?.label === total.label
          && Math.abs(summaryTotals[index].value - total.value) < 1e-9),
      detail: summaryTotals.map((total) => `${total.label}=${total.value}`).join('; ') || '(no totals)',
    });

    const issues = sheets.Issues?.rows ?? [];
    const issuesHeader = findRow(issues, 'Severity', 'Code');
    const issueRows = tableRows(issues, issuesHeader);
    checks.push({
      name: 'issues-listed',
      ok: issueRows.length === model.issues.length,
      detail: `issue rows: ${issueRows.length}, expected: ${model.issues.length}`,
    });

    const sources = sheets.Sources?.rows ?? [];
    const sourcesHeader = findRow(sources, 'Source ID', 'File');
    const sourceRows = tableRows(sources, sourcesHeader);
    checks.push({
      name: 'sources-listed',
      ok: sourceRows.length === model.sources.length,
      detail: `source rows: ${sourceRows.length}, expected: ${model.sources.length}`,
    });

    const knownSources = new Set(model.sources.map((source) => source.reference));
    const unresolved = model.included.filter((entry) => !knownSources.has(entry.reference));
    checks.push({
      name: 'provenance-complete',
      ok: unresolved.length === 0,
      detail: unresolved.length === 0
        ? 'every figure resolves to a listed source'
        : `unresolved: ${unresolved.map((entry) => entry.id).join(', ')}`,
    });
  }

  return { ok: checks.every((check) => check.ok), checks, sheetNames, sheets };
}

export interface CsvReport {
  readonly model: ReportModel;
  readonly bytes: Uint8Array;
}

/** One-call path: CSV text in, reviewed model and workbook bytes out. */
export async function createCsvReport(
  text: string,
  filename: string,
  options: CsvImportOptions & ReportModelOptions = {},
): Promise<CsvReport> {
  const input = importCsv(text, filename, options);
  const model = buildReportModel([input], options);
  const bytes = await generateReportWorkbook(model);
  return { model, bytes };
}
