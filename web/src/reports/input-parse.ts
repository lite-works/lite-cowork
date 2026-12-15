/**
 * Shared parsing helpers for report input adapters.
 *
 * These helpers turn raw text rows into the same reviewed records the CSV
 * adapter produces: one shared schema (identifier, amount, and the optional
 * date / type / currency / description columns) and one shared set of issue
 * codes, so a spreadsheet, a Word table and a plain text file all land in the
 * core review model the same way.
 */
import {
  detectReportColumns,
  detectReportKind,
  parseMoneyAmount,
  parseReportDate,
  REPORT_LIMITS,
  type ReportInput,
  type ReportIssue,
  type ReportKind,
  type ReportRecord,
  type ReportSource,
} from './core.ts';

export { REPORT_LIMITS };

/** Longest text kept for a single cell. */
export function clampText(value: string): string {
  return value.length > REPORT_LIMITS.maxCellTextLength
    ? `${value.slice(0, REPORT_LIMITS.maxCellTextLength)}…`
    : value;
}

/** Where a parsed row came from. */
export interface ParseContext {
  readonly filename: string;
  /** Sheet name, or `table N` for a Word table. */
  readonly sheet?: string;
  readonly page?: number;
  readonly paragraph?: number;
  /** Absolute row number of the first row of this block, when known. */
  readonly firstRow?: number;
}

/** Build the source reference for one row of a block. */
export function sourceAt(context: ParseContext, rowIndex: number): ReportSource {
  return {
    filename: context.filename,
    sheet: context.sheet,
    row: context.firstRow === undefined ? undefined : context.firstRow + rowIndex,
    page: context.page,
    paragraph: context.paragraph,
  };
}

function rowLabel(context: ParseContext, rowIndex: number): string {
  const number = context.firstRow === undefined ? rowIndex + 1 : context.firstRow + rowIndex;
  if (context.sheet) return `${context.sheet} row ${number}`;
  if (context.page !== undefined) return `page ${context.page} row ${number}`;
  return `row ${number}`;
}

export interface ParseResult {
  readonly records: ReportRecord[];
  readonly issues: ReportIssue[];
}

/* ------------------------------------------------------------ table rows */

/**
 * Read a block of rows that starts with a header row.
 *
 * The column mapping is the one the CSV adapter uses, so an XLSX sheet, a
 * Word table and a delimited text block all accept the same English and
 * Chinese headers. Rows that cannot be read become invalid records plus an
 * issue; they are never dropped and never coerced to zero.
 */
export function rowsToRecords(rows: string[][], context: ParseContext): ParseResult {
  const issues: ReportIssue[] = [];
  const records: ReportRecord[] = [];

  const headerIndex = rows.findIndex((row) => row.some((cell) => cell.trim() !== ''));
  if (headerIndex < 0) {
    issues.push({
      severity: 'error',
      code: 'input-empty',
      message: 'No header row was found.',
      source: sourceAt(context, 0),
    });
    return { records, issues };
  }

  const header = rows[headerIndex];
  const { columns, unmapped } = detectReportColumns(header);
  const headerSource = sourceAt(context, headerIndex);
  if (unmapped.length) {
    issues.push({
      severity: 'info',
      code: 'columns-unmapped',
      message: `Ignored unmapped columns: ${unmapped.join(', ')}.`,
      source: headerSource,
    });
  }
  if (columns.id === undefined || columns.amount === undefined) {
    const missing: string[] = [];
    if (columns.id === undefined) missing.push('identifier (id, invoice no, 编号, 单号)');
    if (columns.amount === undefined) missing.push('amount (amount, total, 金额, 合计)');
    issues.push({
      severity: 'error',
      code: 'missing-column',
      message: `Required column not found: ${missing.join('; ')}.`,
      source: headerSource,
    });
    return { records, issues };
  }

  for (let index = headerIndex + 1; index < rows.length; index += 1) {
    const cells = rows[index] ?? [];
    if (!cells.some((cell) => cell.trim() !== '')) continue;
    // Markdown rules and blank filler rows carry no figure.
    if (cells.every((cell) => /^[-:]+$/u.test(cell.trim()))) continue;
    const source = sourceAt(context, index);
    const label = rowLabel(context, index);
    const idRaw = clampText((cells[columns.id] ?? '').trim());
    const amountRaw = cells[columns.amount] ?? '';

    if (!idRaw) {
      const message = `${label} has no identifier; the row was excluded.`;
      issues.push({ severity: 'error', code: 'missing-id', message, source });
      records.push({ source, valid: false, error: { code: 'missing-id', message } });
      continue;
    }

    const money = parseMoneyAmount(amountRaw);
    if (!money.ok) {
      const message = `${label} (${idRaw}) has an unusable amount "${amountRaw.trim()}": ${money.message ?? 'unusable value'}`;
      issues.push({ severity: 'error', code: money.code ?? 'amount-malformed', message, source });
      records.push({ source, id: idRaw, valid: false, error: { code: money.code ?? 'amount-malformed', message } });
      continue;
    }

    const notes: string[] = [];
    let date: string | undefined;
    if (columns.date !== undefined) {
      const dateRaw = (cells[columns.date] ?? '').trim();
      const parsedDate = parseReportDate(dateRaw);
      if (!parsedDate.ok) {
        notes.push('date dropped');
        issues.push({
          severity: 'warning',
          code: parsedDate.code ?? 'date-invalid',
          message: `${label} (${idRaw}): ${parsedDate.message ?? 'unusable date'} The figure was kept without a date.`,
          source,
        });
      } else {
        date = parsedDate.value;
      }
    }

    let kind: ReportKind = 'charge';
    if (columns.kind !== undefined) {
      const kindRaw = (cells[columns.kind] ?? '').trim();
      const detected = detectReportKind(kindRaw);
      kind = detected.kind;
      if (!detected.recognized) {
        issues.push({
          severity: 'warning',
          code: 'unrecognized-kind',
          message: `${label} (${idRaw}) has an unknown type "${kindRaw}"; it was treated as a non-refund entry.`,
          source,
        });
      }
    }

    let currency = '';
    if (columns.currency !== undefined) currency = (cells[columns.currency] ?? '').trim().toUpperCase();
    if (!currency) currency = money.currencyHint ?? '';

    let description = '';
    if (columns.description !== undefined) description = clampText((cells[columns.description] ?? '').trim());

    records.push({
      source,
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

  return { records, issues };
}

/* --------------------------------------------------------- plain records */

/**
 * Split a line on the commas that separate fields.
 *
 * A comma that groups thousands is kept: a plain number followed by exactly
 * three digits is one grouped amount, not two fields.
 */
function splitOnCommas(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== ',') continue;
    const before = text.slice(start, index);
    const after = text.slice(index + 1);
    if (/^\d+$/u.test(before) && /^\d{3}(?!\d)/u.test(after)) continue;
    parts.push(before);
    start = index + 1;
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter((part) => part !== '');
}

/** Split a text line into candidate fields. */
export function splitFields(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed) return [];
  let fields = trimmed
    .split(/\t+| {2,}|\s*\|\s*|\s*;\s*/u)
    .map((field) => field.trim())
    .filter((field) => field !== '');
  if (fields.length <= 1) {
    const alternative = splitOnCommas(trimmed);
    if (alternative.length > 1) fields = alternative;
  }
  if (fields.length <= 1) {
    const tokens = trimmed.split(/\s+/u).filter((field) => field !== '');
    if (tokens.length > 1) fields = tokens;
  }
  return fields;
}

const DATE_PATTERN = /\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{4}年\d{1,2}月\d{1,2}日|\d{1,2}[-/]\d{1,2}[-/]\d{4}/u;
const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/u;
const YEAR_PATTERN = /^(?:19|20)\d{2}$/u;
const LETTER_PATTERN = /[\p{L}]/u;
const CURRENCY_TOKEN_PATTERN = /(?:HK\$|CA\$|A\$|US\$|\$|€|£|RMB|CNY|JPY|CHF|USD|EUR|GBP|HKD|CAD|AUD|¥|￥)/iu;
const DECIMAL_WITH_CODE_PATTERN = /[.,]\d{1,2}\s*[A-Za-z]{3}\s*$/u;
const GROUPED_NUMBER_PATTERN = /^\d{1,3}(?:[.,]\d{3})+$/u;
const DECIMAL_MONEY_PATTERN = /[.,]\d{1,2}\s*$/u;
const SYMBOL_PATTERN = /[$€£¥￥]/u;

function isIdLike(field: string): boolean {
  if (!field) return false;
  if (DATE_PATTERN.test(field)) return false;
  if (YEAR_PATTERN.test(field)) return false;
  if (CURRENCY_CODE_PATTERN.test(field)) return false;
  if (isDecimalMoney(field)) return false;
  if (!/\d/u.test(field)) return false;
  return /^[\p{L}\p{N}][\p{L}\p{N}._\-/]*$/u.test(field);
}

function isDecimalMoney(field: string): boolean {
  return DECIMAL_MONEY_PATTERN.test(field) || SYMBOL_PATTERN.test(field) || /[()]/u.test(field) || /[A-Z]{3}\s*$/u.test(field);
}

/**
 * True when a money shaped token is really an identifier.
 *
 * A token that carries letters is an identifier unless it also carries a
 * currency mark or a decimal amount, for example `INV-1001` or `12.50USD`.
 */
function looksLikeIdentifier(field: string): boolean {
  if (!LETTER_PATTERN.test(field)) return false;
  if (CURRENCY_TOKEN_PATTERN.test(field)) return false;
  if (DECIMAL_MONEY_PATTERN.test(field)) return false;
  if (DECIMAL_WITH_CODE_PATTERN.test(field)) return false;
  return true;
}

/**
 * Read clear text records that are not laid out as a table.
 *
 * A record line carries an identifier and an amount, for example
 * `INV-1001 coffee 12.50 USD 2026-01-05` or `INV-1001,12.50,USD`. Lines without
 * any figure are prose and are left alone; clearly identifiable but unreadable
 * records are excluded with an issue, while ambiguous text is reported without
 * guessing a figure.
 */
export function textRecords(lines: string[], context: ParseContext): ParseResult {
  const issues: ReportIssue[] = [];
  const records: ReportRecord[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const trimmed = line.trim();
    if (!trimmed) continue;
    const fields = splitFields(trimmed);
    if (!fields.length) continue;

    // A money shaped token. A full date and a bare year are never figures,
    // so they are removed before any amount can be chosen.
    const moneyFields = fields
      .map((field, fieldIndex) => ({ field, fieldIndex, money: parseMoneyAmount(field) }))
      .filter((entry) => entry.money.ok && !DATE_PATTERN.test(entry.field) && !YEAR_PATTERN.test(entry.field));

    // A grouped thousands amount may have been split across two fields.
    if (moneyFields.length > 1) {
      for (let first = 0; first < moneyFields.length - 1; first += 1) {
        const a = moneyFields[first];
        const b = moneyFields[first + 1];
        if (b.fieldIndex !== a.fieldIndex + 1) continue;
        // Only a grouped number or a plain decimal pair is one amount.
        const grouped = GROUPED_NUMBER_PATTERN.test(a.field) && /^\d{1,3}$/u.test(b.field);
        const decimalPair = /^\d{1,3}$/u.test(a.field) && /^\d{2}$/u.test(b.field);
        if (!grouped && !decimalPair) continue;
        const merged = parseMoneyAmount(`${a.field},${b.field}`);
        if (merged.ok) {
          moneyFields.splice(first, 2, { field: `${a.field},${b.field}`, fieldIndex: a.fieldIndex, money: merged });
          break;
        }
      }
    }

    // A lettered token is a clear identifier. A bare numeric identifier is
    // only inferred when another numeric token is present on the same line.
    const letteredIdIndex = fields.findIndex((field) =>
      LETTER_PATTERN.test(field) && isIdLike(field) && !CURRENCY_CODE_PATTERN.test(field));
    const numericIdIndex = letteredIdIndex < 0 && moneyFields.length > 1
      ? fields.findIndex((field) => isIdLike(field) && !DATE_PATTERN.test(field) && !CURRENCY_CODE_PATTERN.test(field))
      : -1;
    const likelyIdIndex = letteredIdIndex >= 0 ? letteredIdIndex : numericIdIndex;
    const figureCandidates = moneyFields.filter((entry) =>
      !looksLikeIdentifier(entry.field) && entry.fieldIndex !== likelyIdIndex);

    if (!figureCandidates.length) {
      // Nothing on the line reads as a figure. A line that still carries an
      // identifier and a value is a record that could not be read; anything
      // else is prose and is left alone.
      const idFieldIndex = fields.findIndex((field) => isIdLike(field));
      if (idFieldIndex >= 0) {
        const valueIndex = fields.findIndex((field, fieldIndex) => fieldIndex !== idFieldIndex && /\d/u.test(field));
        if (valueIndex >= 0) {
          const source = sourceAt(context, index);
          const idRaw = clampText(fields[idFieldIndex]);
          const message = `${rowLabel(context, index)} (${idRaw}) has an unusable amount "${fields[valueIndex].trim()}": no figure could be read.`;
          issues.push({ severity: 'error', code: 'amount-not-numeric', message, source });
          records.push({ source, id: idRaw, valid: false, error: { code: 'amount-not-numeric', message } });
        }
      }
      continue;
    }

    // A figure written with decimals or a currency mark wins over a plain
    // number, so a quantity is never mistaken for the amount.
    const strongFigures = figureCandidates.filter((entry) => isDecimalMoney(entry.field));
    const figurePool = strongFigures.length ? strongFigures : figureCandidates;

    // The identifier is the first token that reads like an id; a token that
    // carries letters wins over a bare number.
    const idOf = (excluded: number): number => {
      if (likelyIdIndex >= 0 && likelyIdIndex !== excluded) return likelyIdIndex;
      const lettered = fields.findIndex((field, fieldIndex) =>
        fieldIndex !== excluded && isIdLike(field) && LETTER_PATTERN.test(field));
      if (lettered >= 0) return lettered;
      return fields.findIndex((field, fieldIndex) => fieldIndex !== excluded && isIdLike(field));
    };

    if (figurePool.length > 1) {
      // Two figures on one line: never guess which one is the amount.
      const source = sourceAt(context, index);
      const label = rowLabel(context, index);
      const idFieldIndex = idOf(figurePool[0].fieldIndex);
      const idRaw = idFieldIndex >= 0 ? clampText(fields[idFieldIndex]) : '';
      const shown = figurePool.map((entry) => entry.field).join('", "');
      const message = `${label}${idRaw ? ` (${idRaw})` : ''} carries more than one amount ("${shown}"); it was excluded.`;
      issues.push({ severity: 'error', code: 'amount-ambiguous', message, source });
      records.push({ source, id: idRaw || undefined, valid: false, error: { code: 'amount-ambiguous', message } });
      continue;
    }

    const amount = figurePool[0];
    const idFieldIndex = idOf(amount.fieldIndex);
    const source = sourceAt(context, index);
    const label = rowLabel(context, index);
    const idRaw = idFieldIndex >= 0 ? clampText(fields[idFieldIndex]) : '';

    if (!idRaw) {
      // A figure without an identifier is reported as unreadable text: no
      // figure is taken from it and no figure is invented.
      const message = `${label} carries an amount ("${amount.field}") but no identifier; it was reported as unreadable text and no figure was taken from it.`;
      issues.push({ severity: 'warning', code: 'unparsed-text', message, source });
      continue;
    }

    const money = amount.money;
    const notes: string[] = [];
    let date: string | undefined;
    const dateIndex = fields.findIndex((field, fieldIndex) =>
      fieldIndex !== amount.fieldIndex && fieldIndex !== idFieldIndex && DATE_PATTERN.test(field));
    if (dateIndex >= 0) {
      const parsedDate = parseReportDate(fields[dateIndex]);
      if (!parsedDate.ok) {
        notes.push('date dropped');
        issues.push({
          severity: 'warning',
          code: parsedDate.code ?? 'date-invalid',
          message: `${label} (${idRaw}): ${parsedDate.message ?? 'unusable date'} The figure was kept without a date.`,
          source,
        });
      } else {
        date = parsedDate.value;
      }
    }

    let currency = money.currencyHint ?? '';
    const currencyIndex = fields.findIndex((field, fieldIndex) =>
      fieldIndex !== amount.fieldIndex && fieldIndex !== idFieldIndex && CURRENCY_CODE_PATTERN.test(field));
    if (currencyIndex >= 0) currency = fields[currencyIndex].toUpperCase();

    const kind: ReportKind = detectReportKind(trimmed).kind === 'refund' ? 'refund' : 'charge';
    const description = fields
      .filter((_, fieldIndex) => fieldIndex !== amount.fieldIndex
        && fieldIndex !== idFieldIndex
        && fieldIndex !== dateIndex
        && fieldIndex !== currencyIndex)
      .join(' ')
      .trim();

    records.push({
      source,
      id: idRaw,
      amountCents: money.cents,
      currency,
      date,
      kind,
      description: clampText(description),
      notes: notes.length ? notes.join('; ') : undefined,
      valid: true,
    });
  }

  return { records, issues };
}

/**
 * Read a text file that may mix a header table with free text.
 *
 * A header line is recognised with the same aliases as a table header. Rows
 * below it are read as table rows until the first blank line; every other
 * line is read as a clear text record.
 */
export function mixedTextRecords(lines: string[], context: ParseContext): ParseResult {
  const headerIndex = lines.findIndex((line) => {
    const fields = splitFields(line);
    if (!fields.length) return false;
    const { columns } = detectReportColumns(fields);
    return columns.id !== undefined && columns.amount !== undefined;
  });

  if (headerIndex < 0) return textRecords(lines, context);

  const issues: ReportIssue[] = [];
  const records: ReportRecord[] = [];
  const tableRows: string[][] = [];
  let index = headerIndex;
  for (; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (!line.trim() && index > headerIndex) break;
    const fields = splitFields(line);
    if (!fields.length) continue;
    tableRows.push(fields);
  }

  const head = textRecords(lines.slice(0, headerIndex), { ...context, firstRow: context.firstRow ?? 0 });
  issues.push(...head.issues);
  records.push(...head.records);

  const table = rowsToRecords(tableRows, { ...context, firstRow: (context.firstRow ?? 0) + headerIndex });
  issues.push(...table.issues);
  records.push(...table.records);

  const tail = textRecords(lines.slice(index), { ...context, firstRow: (context.firstRow ?? 0) + index });
  issues.push(...tail.issues);
  records.push(...tail.records);
  return { records, issues };
}

/** Combine parsed blocks into one reviewed input for a single file. */
export function mergeInput(filename: string, blocks: ParseResult[]): ReportInput {
  const records: ReportRecord[] = [];
  const issues: ReportIssue[] = [];
  for (const block of blocks) {
    records.push(...block.records);
    issues.push(...block.issues);
  }
  return { filename, records, issues, totalRows: records.length };
}
