import * as XLSX from "xlsx";
import * as codepages from "xlsx/dist/cpexcel.full.mjs";
import ExcelJS from "exceljs";
import { parse as parseCsv, type Options as CsvOptions } from "csv-parse";
import { Readable } from "node:stream";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import zipReader from "unzipper";
import { createHash, randomUUID } from "node:crypto";
import { keyFor } from "./headers.js";
import { readImageTable, readPdfTable } from "./pdf-table.js";
import {
  MAX_OTHER_REPORT_BYTES,
  MAX_REPORT_BUNDLE_BYTES,
  MAX_HISTORY_REPORT_RECORDS,
  MAX_HISTORY_XLSX_BYTES,
  MAX_REPORT_RECORDS,
  MAX_TEXT_REPORT_BYTES,
  reportKinds,
  requiredReportKinds,
  type BundleInspection,
  type FileInspection,
  type Dataset,
  type ReportKind,
  type Source,
  type Stock,
  type Price,
  type DemandObservation,
  type EventCalendarRow,
  type AssortmentSnapshotRow,
  type InboundReceipt,
  type Store,
} from "../src/domain.js";
import { HistoryStore, DuplicateCandidateDemandError, type CandidateDemandRow } from "./history-store.js";
XLSX.set_cptable(codepages);
const HISTORY_WRITE_BATCH_SIZE = 10_000;
export interface InputFile {
  name: string;
  kind: ReportKind;
  content: string;
}
export type UploadFile = Omit<InputFile, "kind"> & {
  kind?: ReportKind;
  stagedPath?: string;
  sheetKinds?: Record<string, ReportKind>;
  sheetMappings?: Record<string, { headerRow: number; columns: Record<string, number> }>;
};
const canonicalFields = [
  "sku", "name", "category", "brand", "packageSize", "snapshotDate", "store", "onHand", "inTransit", "sales14", "sales90",
  "receiptRef", "expectedReceiptDate", "receiptUnits",
  "casePack", "moq", "increment", "asOf", "price", "promo", "start", "end",
  "unitsSold", "stockout", "promotion", "calendarAvailableFrom", "coveredStart",
  "coveredEnd", "coverageComplete", "eventDate", "eventType",
] as const;
const requiredFieldsFor = (kind: ReportKind) =>
  kind === "history" ? ["sku", "store", "unitsSold", "asOf"]
  : kind === "calendar" ? ["store", "calendarAvailableFrom", "coveredStart", "coveredEnd", "coverageComplete"]
  : kind === "assortment" ? ["store", "sku", "snapshotDate", "coverageComplete"]
  : kind === "inbound" ? ["store", "sku", "receiptRef", "expectedReceiptDate", "receiptUnits"]
  : kind === "reorder" || kind === "reference" ? ["sku", "store", "onHand", "sales14", "asOf"]
  : ["sku", "price", "asOf"];
const streamedXlsxOptions = {
  worksheets: "emit" as const,
  sharedStrings: "cache" as const,
  hyperlinks: "ignore" as const,
  styles: "ignore" as const,
};

const unzipper = zipReader as {
  Open: { file(path: string): Promise<{ files: Array<{ path: string; buffer(): Promise<Buffer> }> }> };
};

function streamingXlsxRowValues(row: ExcelJS.Row): unknown[] {
  const values: unknown[] = [];
  for (let column = 1; column <= row.cellCount; column += 1) {
    const cell = row.getCell(column);
    if (cell.type === ExcelJS.ValueType.Error)
      throw new Error("Spreadsheet error cells are unsupported; correct them before importing.");
    if (cell.type === ExcelJS.ValueType.Formula)
      throw new Error("Formula cells are unsupported; export values only.");
    const value = cell.value;
    if (value instanceof Date) values.push(value.toISOString().slice(0, 10));
    else if (typeof value === "object" && value !== null)
      throw new Error("Complex cells are unsupported; export plain values.");
    else values.push(value ?? null);
  }
  return values;
}

function appendStreamingXlsxRow(rows: unknown[][], row: ExcelJS.Row): void {
  while (rows.length < row.number - 1) rows.push([]);
  rows.push(streamingXlsxRowValues(row));
}

async function validateLargeXlsxMetadata(path: string): Promise<void> {
  // Read only the ZIP central directory and the small workbook.xml entry. The
  // workbook writer can place worksheet XML before workbook.xml in the archive,
  // so WorkbookReader.model is not ready when its first sheet is yielded.
  const archive = await unzipper.Open.file(path);
  const workbookEntry = archive.files.find((file) => file.path === "xl/workbook.xml");
  if (!workbookEntry) throw new Error("Workbook metadata is missing; export a valid XLSX file.");
  const workbookXml = (await workbookEntry.buffer()).toString("utf8");
  const sheets = workbookXml.match(/<sheet\b[^>]*\/?\s*>/g) ?? [];
  if (!sheets.length || sheets.length > 20)
    throw new Error("Use a workbook with one to twenty report sheets.");
  if (sheets.some((sheet) => {
    const state = sheet.match(/\bstate=["']([^"']+)["']/)?.[1];
    return state !== undefined && state !== "visible";
  }))
    throw new Error("Hidden worksheets are unsupported; unhide or remove them.");
  if (sheets.length !== 1)
    throw new Error("XLSX files over 5 MB must contain one dated sales history worksheet. Split other worksheets into separate files.");
}

async function readLargeXlsxTable(path: string) {
  await validateLargeXlsxMetadata(path);

  const reader = new ExcelJS.stream.xlsx.WorkbookReader(path, streamedXlsxOptions);
  const workbookIterator = reader[Symbol.asyncIterator]();
  const firstWorksheet = await workbookIterator.next();
  if (firstWorksheet.done) {
    (reader as unknown as { stream?: { destroy(): void } }).stream?.destroy();
    throw new Error("Workbook contains no non-empty report sheets.");
  }
  try {
    const worksheet = firstWorksheet.value as typeof firstWorksheet.value & {
      id: number;
      name: string;
      state?: string;
    };
    const worksheetIterator = worksheet[Symbol.asyncIterator]();
    const rows: unknown[][] = [];
    while (rows.length < 21) {
      const next = await worksheetIterator.next();
      if (next.done) break;
      appendStreamingXlsxRow(rows, next.value);
    }
    if (!rows.length) throw new Error("Workbook contains no non-empty report sheets.");

    const closeReader = () =>
      (reader as unknown as { stream?: { destroy(): void } }).stream?.destroy();
    let firstStreamAvailable = true;
    const rowStream = (): AsyncIterable<unknown[]> => {
      if (firstStreamAvailable) {
        firstStreamAvailable = false;
        return (async function* () {
          let lastRowNumber = rows.length;
          try {
            yield* rows;
            while (true) {
              const next = await worksheetIterator.next();
              if (next.done) break;
              while (lastRowNumber < next.value.number - 1) {
                yield [];
                lastRowNumber += 1;
              }
              yield streamingXlsxRowValues(next.value);
              lastRowNumber = next.value.number;
            }
            const extraWorksheet = await workbookIterator.next();
            if (!extraWorksheet.done)
              throw new Error("Large XLSX files must contain one worksheet.");
          } finally {
            closeReader();
          }
        })();
      }
      return (async function* () {
        const replayReader = new ExcelJS.stream.xlsx.WorkbookReader(path, streamedXlsxOptions);
        try {
          await validateLargeXlsxMetadata(path);
          let found = false;
          for await (const replayWorksheet of replayReader) {
            if ((replayWorksheet as typeof worksheet).id !== worksheet.id)
              throw new Error("Workbook changed between XLSX history scans.");
            found = true;
            let lastRowNumber = 0;
            for await (const row of replayWorksheet) {
              while (lastRowNumber < row.number - 1) {
                yield [];
                lastRowNumber += 1;
              }
              yield streamingXlsxRowValues(row);
              lastRowNumber = row.number;
            }
          }
          if (!found) throw new Error("Workbook changed between XLSX history scans.");
        } finally {
          (replayReader as unknown as { stream?: { destroy(): void } }).stream?.destroy();
        }
      })();
    };
    return {
      rows,
      rowStream,
      closeStream: async () => {
        firstStreamAvailable = false;
        await worksheetIterator.return?.(undefined);
        closeReader();
      },
      sheetName: worksheet.name,
      sheetIndex: 0,
    };
  } catch (error) {
    (reader as unknown as { stream?: { destroy(): void } }).stream?.destroy();
    throw error;
  }
}

function date(s: unknown) {
  const v = String(s ?? "").trim();
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(v) ||
    !Number.isFinite(Date.parse(v)) ||
    new Date(v).toISOString().slice(0, 10) !== v
  )
    throw new Error(`Invalid date '${v.slice(0, 20)}'; use YYYY-MM-DD.`);
  return v;
}
function num(s: unknown, field: string, integer = false): number | null {
  if (s === undefined || s === null || String(s).trim() === "") return null;
  const n = Number(String(s).replace(/[$,]/g, ""));
  if (
    !Number.isFinite(n) ||
    n < 0 ||
    n > 1e8 ||
    (integer && !Number.isInteger(n))
  )
    throw new Error(
      `Invalid ${field}; use a non-negative ${integer ? "integer" : "number"}.`,
    );
  return n;
}
async function readTables(file: UploadFile, allowUnmappedHeaders = false) {
  if (!/\.(csv|tsv|xlsx|xlsb|xls|ods|pdf|png|jpe?g)$/i.test(file.name))
    throw new Error("Use CSV, TSV, XLS, XLSX, XLSB, ODS, PDF, PNG or JPEG files.");
  const isCsv = /\.(csv|tsv)$/i.test(file.name);
  const isStagedXlsx = /\.xlsx$/i.test(file.name) && Boolean(file.stagedPath);
  const stagedSize = file.stagedPath ? (await stat(file.stagedPath)).size : null;
  const buffer = file.stagedPath && isCsv
    ? null
    : file.stagedPath
      ? await readFile(file.stagedPath)
      : Buffer.from(file.content, "base64");
  const fileSize = stagedSize ?? buffer!.length;
  const maxFileBytes = isCsv
    ? MAX_TEXT_REPORT_BYTES
    : isStagedXlsx ? MAX_HISTORY_XLSX_BYTES : MAX_OTHER_REPORT_BYTES;
  if (fileSize > maxFileBytes)
    throw new Error(isStagedXlsx
      ? "XLSX files over 5 MB may be up to 150 MB only for a single-sheet dated sales history report."
      : "CSV/TSV files may be up to 150 MB; other report files are limited to 5 MB.");
  type RowStream = () => AsyncIterable<unknown[]>;
  let tables: { rows: unknown[][]; sheetName: string; sheetIndex: number; ocr?: boolean; rowStream?: RowStream; closeStream?: () => Promise<void> }[];
  if (/\.pdf$/i.test(file.name)) {
    const result = await readPdfTable(buffer!);
    tables = [{ rows: result.rows, sheetName: result.sheetName, sheetIndex: 0, ocr: result.ocr }];
  } else if (/\.(png|jpe?g)$/i.test(file.name)) {
    const format = /\.png$/i.test(file.name) ? "png" : "jpeg";
    const result = await readImageTable(buffer!, format);
    tables = [{ rows: result.rows, sheetName: result.sheetName, sheetIndex: 0, ocr: true }];
  } else if (isStagedXlsx && fileSize > MAX_OTHER_REPORT_BYTES) {
    tables = [await readLargeXlsxTable(file.stagedPath!)];
  } else if (/\.(xlsx|xlsb|xls|ods)$/i.test(file.name)) {
    let book: XLSX.WorkBook;
    try {
      book = XLSX.read(buffer!, { type: "buffer", cellDates: true });
    } catch {
      throw new Error(
        "Could not read this Excel file. Export a valid values-only workbook.",
      );
    }
    if (!book.SheetNames.length || book.SheetNames.length > 20)
      throw new Error("Use a workbook with one to twenty report sheets.");
    if (book.SheetNames.some((_, index) => (book.Workbook?.Sheets?.[index]?.Hidden ?? 0) !== 0))
      throw new Error("Hidden worksheets are unsupported; unhide or remove them.");
    tables = book.SheetNames.map((sheetName, sheetIndex) => {
      const sheet = book.Sheets[sheetName];
      for (const [address, cell] of Object.entries(sheet)) {
        if (address.startsWith("!")) continue;
        if (cell.f !== undefined)
          throw new Error("Formula cells are unsupported; export values only.");
        if (cell.t === "e")
          throw new Error("Spreadsheet error cells are unsupported; correct them before importing.");
      }
      const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
        header: 1,
        raw: true,
        defval: null,
        blankrows: true,
      }).map((row) => row.map((value) => {
        if (value instanceof Date) return value.toISOString().slice(0, 10);
        if (typeof value === "object" && value !== null)
          throw new Error("Complex cells are unsupported; export plain values.");
        return value;
      }));
      return { rows, sheetName, sheetIndex };
    });
  } else {
    try {
      const csvOptions: CsvOptions = {
        encoding: "utf8",
        bom: true,
        skip_empty_lines: true,
        relax_column_count: true,
        delimiter: [",", "\t", ";", "|"],
        record_delimiter: ["\r\n", "\n", "\r"],
      };
      const openParser = () =>
        (file.stagedPath ? createReadStream(file.stagedPath) : Readable.from([buffer!])).pipe(parseCsv(csvOptions));
      const parser = openParser();
      const iterator = parser[Symbol.asyncIterator]();
      const rows: unknown[][] = [];
      for (let index = 0; index < 21; index++) {
        let next: IteratorResult<unknown[]>;
        try {
          next = await iterator.next();
        } catch {
          try {
            await iterator.return?.();
          } finally {
            parser.destroy();
          }
          throw new Error("Could not read this CSV file. Check its quoting and separators.");
        }
        if (next.done) break;
        rows.push(next.value);
      }
      let firstStreamAvailable = true;
      const closeStream = async () => {
        if (!firstStreamAvailable) return;
        firstStreamAvailable = false;
        try {
          await iterator.return?.();
        } finally {
          parser.destroy();
        }
      };
      const rowStream: RowStream = () => {
        if (firstStreamAvailable) {
          firstStreamAvailable = false;
          return (async function* () {
            let finished = false;
            try {
              yield* rows;
              while (true) {
                let next: IteratorResult<unknown[]>;
                try {
                  next = await iterator.next();
                } catch {
                  throw new Error("Could not read this CSV file. Check its quoting and separators.");
                }
                if (next.done) {
                  finished = true;
                  break;
                }
                yield next.value;
              }
            } finally {
              if (!finished) await iterator.return?.();
              parser.destroy();
            }
          })();
        }
        const rowParser = openParser();
        return (async function* () {
          try {
            for await (const row of rowParser) yield row as unknown[];
          } catch {
            throw new Error("Could not read this CSV file. Check its quoting and separators.");
          } finally {
            rowParser.destroy();
          }
        })();
      };
      tables = [{ rows, rowStream, closeStream, sheetName: "", sheetIndex: 0 }];
    } catch {
      throw new Error(
        "Could not read this CSV file. Check its quoting and separators.",
      );
    }
  }
  return tables.filter((table) => table.rowStream || table.rows.some((row) => row.some((v) => v !== null && v !== undefined && String(v).trim() !== ""))).map((table) => {
    const mapping = file.sheetMappings?.[String(table.sheetIndex)];
    const detectedHeader = table.rows.findIndex(
      (r, index) => {
        if (index > 20) return false;
        const fields = r.map(keyFor);
        const ordinary = fields.includes("sku") && fields.includes("asOf");
        const calendar = fields.includes("store") && fields.includes("calendarAvailableFrom") &&
          fields.includes("coveredStart") && fields.includes("coveredEnd") &&
          fields.includes("coverageComplete");
        const assortment = fields.includes("store") && fields.includes("sku") &&
          fields.includes("snapshotDate") && fields.includes("coverageComplete");
        const inbound = fields.includes("store") && fields.includes("sku") &&
          fields.includes("receiptRef") && fields.includes("expectedReceiptDate") &&
          fields.includes("receiptUnits");
        return ordinary || calendar || assortment || inbound;
      },
    );
    let headerCandidates = table.rows
      .slice(0, 21)
      .map((headers, row) => ({ row, headers: headers.slice(0, 200).map((value) => String(value ?? "").trim().slice(0, 100)) }))
      .filter((candidate) => candidate.headers.some(Boolean))
      .sort((a, b) => b.headers.filter(Boolean).length - a.headers.filter(Boolean).length || a.row - b.row)
      .slice(0, 8)
      .sort((a, b) => a.row - b.row);
    const selectedHeaderRow = mapping?.headerRow ?? detectedHeader;
    if (selectedHeaderRow >= 0 && table.rows[selectedHeaderRow] && !headerCandidates.some((candidate) => candidate.row === selectedHeaderRow)) {
      headerCandidates = [...headerCandidates.slice(0, 7), {
        row: selectedHeaderRow,
        headers: table.rows[selectedHeaderRow].slice(0, 200).map((value) => String(value ?? "").trim().slice(0, 100)),
      }].sort((a, b) => a.row - b.row);
    }
    if (mapping) {
      const { headerRow, columns } = mapping;
      if (!Number.isInteger(headerRow) || headerRow < 0 || headerRow > 20 || !table.rows[headerRow])
        throw new Error("Choose a header row within the first 21 rows.");
      const sourceHeaders = table.rows[headerRow];
      const mappedHeaders: (string | undefined)[] = Array(sourceHeaders.length).fill(undefined);
      const usedColumns = new Set<number>();
      for (const [field, column] of Object.entries(columns)) {
        if (!canonicalFields.includes(field as (typeof canonicalFields)[number]))
          throw new Error("Unknown canonical field in column mapping.");
        if (!Number.isInteger(column) || column < 0 || column >= sourceHeaders.length)
          throw new Error("Column mapping points outside the selected header row.");
        if (usedColumns.has(column))
          throw new Error("Each source column can map to only one field.");
        if (!String(sourceHeaders[column] ?? "").trim())
          throw new Error("Mapped columns must have a non-empty header.");
        usedColumns.add(column);
        mappedHeaders[column] = field;
      }
      return { ...table, h: headerRow, headers: mappedHeaders, headerCandidates, mappingRequired: Object.keys(columns).length === 0 };
    }
    if (detectedHeader < 0 && !mapping && !allowUnmappedHeaders)
      throw new Error(
        `Header not found${table.sheetName ? ` on worksheet '${table.sheetName}'` : ""} in the first 21 rows. Required: Product ID / SKU and Report Date.`,
      );
    const h = detectedHeader >= 0 ? detectedHeader : headerCandidates[0]?.row ?? -1;
    const headers = h < 0 ? [] : table.rows[h].map(keyFor);
    const known = headers.filter(Boolean);
    const duplicateColumns = new Set(known).size !== known.length;
    if (duplicateColumns && !allowUnmappedHeaders)
      throw new Error(`${table.sheetName ? `Worksheet '${table.sheetName}' ` : ""}has ambiguous duplicate columns in header.`);
    return { ...table, h, headers, headerCandidates, mappingRequired: detectedHeader < 0 || duplicateColumns };
  });
}
type Table = Awaited<ReturnType<typeof readTables>>[number];
export interface ParseFileOptions {
  collectHistory?: boolean;
  onHistoryRow?: (row: DemandObservation) => void | Promise<void>;
  sourceId?: string;
}
export async function parseFile(file: InputFile, table?: Table, options?: ParseFileOptions) {
  if (!reportKinds.includes(file.kind)) throw new Error("Unknown report type.");
  let selectedTable = table;
  if (!selectedTable) {
    const tables = await readTables(file);
    if (tables.length !== 1)
      throw new Error("Select a worksheet before parsing this workbook.");
    selectedTable = tables[0];
  }
  const activeTable = selectedTable;
  try {
  const { rows, h, headers } = activeTable;
  const historyKind = file.kind === "history";
  const calendarKind = file.kind === "calendar";
  const assortmentKind = file.kind === "assortment";
  const inboundKind = file.kind === "inbound";
  const stockKind = file.kind === "reorder" || file.kind === "reference";
  const snapshotCoverageByGroup = new Map<string, boolean>();
  for (const k of calendarKind
    ? requiredFieldsFor("calendar")
    : assortmentKind ? requiredFieldsFor("assortment")
    : inboundKind ? requiredFieldsFor("inbound")
    : historyKind
    ? ["sku", "store", "unitsSold", "asOf"]
    : stockKind
      ? ["sku", "store", "onHand", "sales14", "asOf"]
      : ["sku", "price", "asOf"])
    if (!headers.includes(k)) throw new Error(`Required column missing: ${k}.`);
  const records: (Stock | Price | DemandObservation | EventCalendarRow | AssortmentSnapshotRow | InboundReceipt)[] = [];
  const seen = new Set<string>();
  const warnings: string[] = [];
  let recordCount = 0;
  if (selectedTable.ocr)
    warnings.push(
      "OCR extracted this PDF locally. Review every recognized value against the source before importing. / OCR 已在本机识别此 PDF。导入前请逐项对照原文件检查识别结果。",
    );
  const rowsAfterHeader = async function* () {
    if (activeTable.rowStream) {
      let rowIndex = 0;
      for await (const row of activeTable.rowStream()) {
        if (rowIndex++ > h) yield row;
      }
      return;
    }
    yield* rows.slice(h + 1);
  };
  let rowNumber = 0;
  for await (const r of rowsAfterHeader()) {
    const i = rowNumber++;
    if (
      !r.some((v) => v !== null && v !== undefined && String(v).trim() !== "")
    )
      continue;
    const obj: Record<string, unknown> = {};
    headers.forEach((k, j) => {
      if (k) obj[k] = r[j];
    });
    if (calendarKind) {
      const store = String(obj.store ?? "").trim();
      // eslint-disable-next-line no-control-regex -- Imported store labels must reject control bytes.
      if (!store || store.length > 80 || /[\u0000-\u001f\u007f]/u.test(store))
        throw new Error("Invalid store name; use 1 to 80 printable characters.");
      const availableFrom = date(obj.calendarAvailableFrom);
      const coveredStart = date(obj.coveredStart);
      const coveredEnd = date(obj.coveredEnd);
      const complete = String(obj.coverageComplete ?? "").trim().toLowerCase();
      if (!["true", "yes", "y", "1", "是"].includes(complete))
        throw new Error("Every calendar row must explicitly confirm complete coverage with true/yes/1.");
      if (coveredEnd < coveredStart)
        throw new Error(`Row ${h + i + 2}: calendar coverage ends before it starts.`);
      const eventDate = String(obj.eventDate ?? "").trim()
        ? date(obj.eventDate)
        : null;
      const eventType = String(obj.eventType ?? "").trim();
      if (Boolean(eventDate) !== Boolean(eventType))
        throw new Error(`Row ${h + i + 2}: event date and type must both be filled or both blank.`);
      if (eventDate && (eventDate < coveredStart || eventDate > coveredEnd))
        throw new Error(`Row ${h + i + 2}: event date falls outside its declared coverage.`);
      // eslint-disable-next-line no-control-regex -- Imported event labels must reject control bytes.
      if (eventType.length > 80 || /[\u0000-\u001f\u007f]/u.test(eventType))
        throw new Error(`Row ${h + i + 2}: invalid event type.`);
      records.push({
        store: store as Store,
        availableFrom,
        coverageComplete: true,
        coveredStart,
        coveredEnd,
        eventDate,
        eventType: eventType || null,
      });
      const calendarId = JSON.stringify([
        store, availableFrom, coveredStart, coveredEnd, eventDate, eventType || null,
      ]);
      if (seen.has(calendarId))
        throw new Error(`Row ${h + i + 2}: duplicate calendar declaration.`);
      seen.add(calendarId);
      recordCount++;
      if (recordCount > MAX_REPORT_RECORDS)
        throw new Error(`Report exceeds ${MAX_REPORT_RECORDS.toLocaleString("en-US")} records.`);
      continue;
    }
    if (assortmentKind) {
      const store = String(obj.store ?? "").trim();
      // eslint-disable-next-line no-control-regex -- Imported store labels must reject control bytes.
      if (!store || store.length > 80 || /[\u0000-\u001f\u007f]/u.test(store))
        throw new Error("Invalid store name; use 1 to 80 printable characters.");
      const sku = String(obj.sku ?? "").trim();
      if (!/^[a-zA-Z0-9_-]{1,40}$/.test(sku))
        throw new Error(`Row ${h + i + 2}: invalid Product ID.`);
      const snapshotDate = date(obj.snapshotDate);
      const complete = String(obj.coverageComplete ?? "").trim().toLowerCase();
      if (!["true", "yes", "y", "1", "是", "false", "no", "n", "0", "否"].includes(complete))
        throw new Error("Every assortment row must explicitly declare complete coverage true/false.");
      const coverageComplete = ["true", "yes", "y", "1", "是"].includes(complete);
      const group = JSON.stringify([store, snapshotDate]);
      const priorCoverage = snapshotCoverageByGroup.get(group);
      if (priorCoverage !== undefined && priorCoverage !== coverageComplete)
        throw new Error(`Row ${h + i + 2}: coverageComplete must match for every store snapshot.`);
      snapshotCoverageByGroup.set(group, coverageComplete);
      const id = JSON.stringify([store, sku, snapshotDate]);
      if (seen.has(id)) throw new Error(`Duplicate assortment row ${store}:${sku}:${snapshotDate}.`);
      seen.add(id);
      const casePack = num(obj.casePack, "case pack", true);
      if (casePack === 0) throw new Error(`${sku}: case pack must be positive.`);
      const label = (value: unknown, field: string, max: number) => {
        const text = String(value ?? "").trim();
        // eslint-disable-next-line no-control-regex -- Imported catalog labels must reject control bytes.
        if (text.length > max || /[\u0000-\u001f\u007f]/u.test(text)) throw new Error(`Invalid ${field}.`);
        return text || null;
      };
      records.push({ store: store as Store, sku, snapshotDate, coverageComplete,
        name: label(obj.name, "product name", 180), category: label(obj.category, "category", 60),
        brand: label(obj.brand, "brand", 100), packageSize: label(obj.packageSize, "package size", 80), casePack });
      recordCount++;
      if (recordCount > MAX_REPORT_RECORDS) throw new Error(`Report exceeds ${MAX_REPORT_RECORDS.toLocaleString("en-US")} records.`);
      continue;
    }
    if (inboundKind) {
      const store = String(obj.store ?? "").trim();
      // eslint-disable-next-line no-control-regex -- Imported store labels must reject control bytes.
      if (!store || store.length > 80 || /[\u0000-\u001f\u007f]/u.test(store))
        throw new Error("Invalid store name; use 1 to 80 printable characters.");
      const sku = String(obj.sku ?? "").trim();
      if (!/^[a-zA-Z0-9_-]{1,40}$/.test(sku))
        throw new Error(`Row ${h + i + 2}: invalid Product ID.`);
      const receiptRef = String(obj.receiptRef ?? "").trim();
      // eslint-disable-next-line no-control-regex -- Imported receipt references are inert identifiers.
      if (!receiptRef || receiptRef.length > 100 || /[\u0000-\u001f\u007f]/u.test(receiptRef))
        throw new Error(`Row ${h + i + 2}: invalid receipt reference.`);
      const expectedDate = date(obj.expectedReceiptDate);
      const units = num(obj.receiptUnits, "receipt units", true);
      if (units === null || units <= 0)
        throw new Error(`Row ${h + i + 2}: receipt units must be a positive integer.`);
      const id = JSON.stringify([store, sku, receiptRef]);
      if (seen.has(id)) throw new Error(`Duplicate inbound receipt reference ${store}:${sku}:${receiptRef}.`);
      seen.add(id);
      records.push({
        store: store as Store,
        sku,
        receiptRef,
        expectedDate,
        units,
        sourceId: options?.sourceId ?? "",
        sourceRow: h + i + 2,
      });
      recordCount++;
      if (recordCount > MAX_REPORT_RECORDS)
        throw new Error(`Report exceeds ${MAX_REPORT_RECORDS.toLocaleString("en-US")} records.`);
      continue;
    }
    const sku = String(obj.sku ?? "").trim();
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(sku))
      throw new Error(`Row ${h + i + 2}: invalid Product ID.`);
    const id = historyKind
      ? `${String(obj.store)}:${sku}:${String(obj.asOf)}`
      : stockKind
        ? `${String(obj.store)}:${sku}`
        : sku;
    if (!(historyKind && options?.onHistoryRow)) {
      if (seen.has(id))
        throw new Error(
          `Duplicate record ${id}; resolve duplicates before importing.`,
        );
      seen.add(id);
    }
    const asOf = date(obj.asOf);
    if (historyKind) {
      const storeName = String(obj.store ?? "").trim();
      // eslint-disable-next-line no-control-regex -- Imported store labels must reject control bytes.
      const hasControlCharacters = /[\u0000-\u001f\u007f]/u.test(storeName);
      if (!storeName || storeName.length > 80 || hasControlCharacters)
        throw new Error("Invalid store name; use 1 to 80 printable characters.");
      const unitsSold = num(obj.unitsSold, "units sold");
      if (unitsSold === null)
        throw new Error("Units sold is required; blank values are not zero sales.");
      const flag = (value: unknown, field: string): boolean | null => {
        if (value === undefined || value === null || String(value).trim() === "")
          return null;
        const normalized = String(value).trim().toLowerCase();
        if (["true", "yes", "y", "1"].includes(normalized)) return true;
        if (["false", "no", "n", "0"].includes(normalized)) return false;
        throw new Error(`Invalid ${field}; use true or false.`);
      };
      const observation: DemandObservation = {
        sku,
        name: String(obj.name ?? `SKU ${sku}`).slice(0, 180),
        category: String(obj.category ?? "Unclassified").slice(0, 60),
        store: storeName as Store,
        date: asOf,
        unitsSold,
        stockout: flag(obj.stockout, "stockout flag"),
        promotion: flag(obj.promotion, "promotion flag"),
      };
      if (options?.onHistoryRow) await options.onHistoryRow(observation);
      if (options?.collectHistory !== false) records.push(observation);
      recordCount++;
    } else if (stockKind) {
      const storeName = String(obj.store ?? "").trim();
      // eslint-disable-next-line no-control-regex -- Imported store labels must reject control bytes.
      const hasControlCharacters = /[\u0000-\u001f\u007f]/u.test(storeName);
      if (
        !storeName ||
        storeName.length > 80 ||
        hasControlCharacters
      )
        throw new Error("Invalid store name; use 1 to 80 printable characters.");
      const store = storeName as Store;
      const stock: Stock = {
        sku,
        name: String(obj.name ?? `SKU ${sku}`).slice(0, 180),
        category: String(obj.category ?? "Unclassified").slice(0, 60),
        store,
        onHand: num(obj.onHand, "on hand", true),
        inTransit: num(obj.inTransit, "in transit", true),
        sales14: num(obj.sales14, "two-week sales", true),
        sales90: num(obj.sales90, "three-month sales", true),
        casePack: num(obj.casePack, "units per case", true),
        moq: num(obj.moq, "MOQ", true),
        increment: num(obj.increment, "case increment", true),
        asOf,
      };
      for (const k of ["casePack", "moq", "increment"] as const)
        if (stock[k] === 0) throw new Error(`${sku}: ${k} must be positive.`);
      if (
        file.kind === "reorder" &&
        [
          stock.inTransit,
          stock.sales90,
          stock.casePack,
          stock.moq,
          stock.increment,
        ].includes(null)
      )
        warnings.push(
          `${sku} / ${store}: missing critical fields; quantities will be withheld.`,
        );
      records.push(stock);
      recordCount++;
    } else {
      const price = num(obj.price, "price");
      if (price === null || price === 0)
        throw new Error(`${sku}: regular price must be positive.`);
      const promo = num(obj.promo, "promo");
      if (promo === 0) throw new Error(`${sku}: promo price must be positive.`);
      const start = obj.start ? date(obj.start) : null,
        end = obj.end ? date(obj.end) : null;
      if (start && end && end < start)
        throw new Error(`${sku}: promotion end precedes start.`);
      records.push({ sku, price, promo, start, end, asOf });
      recordCount++;
    }
    const maxRecords = historyKind && activeTable.rowStream && options?.collectHistory === false && options.onHistoryRow
      ? MAX_HISTORY_REPORT_RECORDS
      : MAX_REPORT_RECORDS;
    if (recordCount > maxRecords)
      throw new Error(`Report exceeds ${maxRecords.toLocaleString("en-US")} records.`);
  }
  if (!recordCount) throw new Error("Report contains no product records.");
  return {
    records,
    warnings,
    source: {
      name: (activeTable.sheetName ? `${file.name} · ${activeTable.sheetName}` : file.name).slice(0, 180),
      kind: file.kind,
      rows: recordCount,
      uploadedAt: new Date().toISOString(),
    },
  };
  } finally {
    await activeTable.closeStream?.();
  }
}
async function detectKind(file: UploadFile, table: Table) {
  const { headers, rows, h, sheetName, sheetIndex } = table;
  const selectedKind = file.sheetKinds?.[String(sheetIndex)] ?? file.kind;
  const hasHistory = headers.includes("unitsSold");
  const hasCalendar = headers.includes("calendarAvailableFrom") &&
    headers.includes("coveredStart") && headers.includes("coveredEnd") &&
    headers.includes("coverageComplete") && headers.includes("store");
  const hasAssortment = headers.includes("snapshotDate") && headers.includes("coverageComplete") && headers.includes("store") && headers.includes("sku");
  const hasInbound = headers.includes("receiptRef") && headers.includes("expectedReceiptDate") &&
    headers.includes("receiptUnits") && headers.includes("store") && headers.includes("sku");
  const hasPrice = headers.includes("price");
  // Stock reports may also contain price columns, and store-specific price
  // reports may contain a Store column. Quantity columns establish stock role.
  const hasStock =
    headers.some((k) => ["onHand", "sales14"].includes(k ?? "")) ||
    (!hasPrice && headers.includes("store"));
  const family: ReportKind[] = hasCalendar
    ? ["calendar"]
    : hasAssortment ? ["assortment"]
    : hasInbound ? ["inbound"]
    : hasHistory
    ? ["history"]
    : hasStock
      ? ["reorder", "reference"]
      : ["current", "future"];
  const dataRows = async function* () {
    if (table.rowStream) {
      let rowIndex = 0;
      for await (const row of table.rowStream()) {
        if (rowIndex++ > h) yield row;
      }
      return;
    }
    yield* rows.slice(h + 1);
  };
  for (const key of hasCalendar
    ? requiredFieldsFor("calendar")
    : hasAssortment ? requiredFieldsFor("assortment")
    : hasInbound ? requiredFieldsFor("inbound")
    : hasHistory
    ? ["sku", "store", "unitsSold", "asOf"]
    : hasStock
      ? ["sku", "store", "onHand", "sales14", "asOf"]
      : ["sku", "price", "asOf"])
    if (!headers.includes(key))
      throw new Error(`Required column missing: ${key}.`);
  if (selectedKind) {
    if (!family.includes(selectedKind))
      throw new Error("Selected report type does not match the file columns.");
    return {
      kind: selectedKind,
      candidates: family,
      reason:
        "Report type confirmed by you; columns and records checked locally.",
    };
  }
  if (hasCalendar)
    return {
      kind: "calendar" as const,
      candidates: family,
      reason: "Store-scoped event coverage and snapshot dates were recognized from the columns.",
    };
  if (hasAssortment)
    return { kind: "assortment" as const, candidates: family, reason: "Store catalog snapshot date and coverage were recognized from the columns." };
  if (hasInbound)
    return { kind: "inbound" as const, candidates: family, reason: "Store-scoped purchase receipt references, quantities and expected dates were recognized." };
  if (hasHistory)
    return {
      kind: "history" as const,
      candidates: family,
      reason: "Dated sales rows were recognized from their columns.",
    };
  const label =
    `${file.name.replace(/\.(csv|xlsx|xlsb|xls|ods|pdf)$/i, "")} ${sheetName}`.toLowerCase();
  const hints: ReportKind[] = [];
  if (/(^|[^a-z])(reorder|replenishment)([^a-z]|$)|补货|订货/.test(label))
    hints.push("reorder");
  if (
    /(^|[^a-z])(reference|donor|other[\s_-]*stores?)([^a-z]|$)|其他门店|其它门店|参考/.test(
      label,
    )
  )
    hints.push("reference");
  if (/(^|[^a-z])(current|regular)([^a-z]|$)|当前价格|现价/.test(label))
    hints.push("current");
  if (/(^|[^a-z])(future|upcoming)([^a-z]|$)|未来价格|未来促销/.test(label))
    hints.push("future");
  if (hints.some((kind) => !family.includes(kind)))
    throw new Error(
      "File name and report columns disagree. Check the file or confirm its report type.",
    );
  if (hints.length === 1)
    return {
      kind: hints[0],
      candidates: family,
      reason: "Recognized from report columns and the file or worksheet name.",
    };
  if (!hints.length && hasStock) {
    const full = ["inTransit", "sales90", "casePack", "moq", "increment"].every(
      (k) => headers.includes(k),
    );
    const storeIndex = headers.indexOf("store");
    const locations = new Set<string>();
    for await (const row of dataRows()) {
      if (String(row[headers.indexOf("sku")] ?? "").trim())
        locations.add(String(row[storeIndex] ?? "").trim());
    }
    if (full && locations.size === 1)
      return {
        kind: "reorder" as const,
        candidates: family,
        reason:
          "Single-store inventory with replenishment and case-order columns.",
      };
    // A short inventory export might also be an incomplete Reorder report.
    // Never decide its role solely from absent columns or the number of stores.
  }
  if (!hints.length && !hasStock) {
    if (
      !headers.includes("promo") &&
      !headers.includes("start") &&
      !headers.includes("end")
    )
      return {
        kind: "current" as const,
        candidates: family,
        reason: "Regular prices without promotion columns.",
      };
    let entries = 0;
    let allFuture = true;
    let allCurrent = true;
    for await (const row of dataRows()) {
      if (!String(row[headers.indexOf("sku")] ?? "").trim()) continue;
      entries++;
      const promo = row[headers.indexOf("promo")];
      const start = String(row[headers.indexOf("start")] ?? "").trim();
      const asOf = String(row[headers.indexOf("asOf")] ?? "").trim();
      const future = !String(promo ?? "").trim() ? false : !start ? null : date(start) > date(asOf);
      allFuture &&= future === true;
      allCurrent &&= future === false;
    }
    if (entries && allFuture)
      return {
        kind: "future" as const,
        candidates: family,
        reason: "All promotions begin after their report snapshot date.",
      };
    if (entries && allCurrent)
      return {
        kind: "current" as const,
        candidates: family,
        reason: "Regular or active prices at the report snapshot date.",
      };
  }
  return {
    kind: null,
    candidates: family,
    reason: hasStock
      ? "These inventory columns fit both Reorder and other-store reference reports. Confirm this file's role."
      : "These price columns do not distinguish current from future prices. Confirm this file's role.",
  };
}
type ParsedFile = Awaited<ReturnType<typeof parseFile>>;
export interface HistoryRowTarget {
  datasetId: string;
  write(rows: CandidateDemandRow[]): void | Promise<void>;
}
async function prepareBundle(files: UploadFile[], historyTarget?: HistoryRowTarget) {
  if (!files.length || files.length > 20)
    throw new Error("Choose between one and twenty reports.");
  if (
    (await Promise.all(files.map(async (file) =>
      file.stagedPath ? (await stat(file.stagedPath)).size : Buffer.byteLength(file.content, "base64"),
    ))).reduce((sum, size) => sum + size, 0) > MAX_REPORT_BUNDLE_BYTES
  )
    throw new Error("The report bundle exceeds the 160 MB total limit.");
  const inspections: FileInspection[] = [];
  const parsed: (ParsedFile | null)[] = [];
  let pendingHistoryRows: CandidateDemandRow[] = [];
  const flushHistoryRows = async () => {
    if (!historyTarget || !pendingHistoryRows.length) return;
    const rows = pendingHistoryRows;
    pendingHistoryRows = [];
    await historyTarget.write(rows);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  for (const [index, file] of files.entries()) {
    try {
      const fileBytes = file.stagedPath
        ? (await stat(file.stagedPath)).size
        : Buffer.byteLength(file.content, "base64");
      const largeXlsx = /\.xlsx$/i.test(file.name) && fileBytes > MAX_OTHER_REPORT_BYTES;
      const tables = await readTables(file, true);
      if (!tables.length) throw new Error("Workbook contains no non-empty report sheets.");
      for (const table of tables) {
        const inspection: FileInspection = {
          index,
          sheetIndex: table.sheetIndex,
          sheetName: table.sheetName || undefined,
          name: file.name,
          kind: null,
          candidates: [],
          status: "invalid",
          ocr: table.ocr ?? false,
          rows: 0,
          reason: "",
          error: null,
          warnings: [],
        };
        inspection.headerRow = table.h;
        inspection.headerCandidates = table.headerCandidates;
        if (table.h >= 0 && table.rows[table.h]) {
          const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
          const headers = table.rows[table.h].slice(0, 200).map((value) => String(value ?? "").normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " "));
          inspection.mappingFingerprint = createHash("sha256").update(JSON.stringify([extension, table.sheetName.normalize("NFKC").trim().toLowerCase(), table.h, headers])).digest("hex");
        }
        if (table.mappingRequired) {
          await table.closeStream?.();
          inspection.status = "mapping-needed";
          inspection.candidates = reportKinds;
          inspection.reason = "Review the header row and map columns before importing.";
          parsed.push(null);
          inspections.push(inspection);
          continue;
        }
        try {
          const selectedKind = file.sheetKinds?.[String(table.sheetIndex)] ?? file.kind;
          const hasOperatorMapping = Boolean(file.sheetMappings?.[String(table.sheetIndex)]);
          const family = familyForHeaders(table.headers);
          if (selectedKind && family && !family.includes(selectedKind))
            throw new Error("Selected report type does not match the file columns.");
          const fieldsToCheck = selectedKind
            ? requiredFieldsFor(selectedKind)
            : headersForKind(table.headers);
          if (
            (hasOperatorMapping && !selectedKind) ||
            (!selectedKind && !fieldsToCheck) ||
            (fieldsToCheck && fieldsToCheck.some((field) => !table.headers.includes(field)))
          ) {
            await table.closeStream?.();
            inspection.status = "mapping-needed";
            inspection.candidates = reportKinds;
            inspection.reason = "Review the header row and map columns before importing.";
            parsed.push(null);
            inspections.push(inspection);
            continue;
          }
          const detection = await detectKind(file, table);
          if (largeXlsx && detection.kind !== "history")
            throw new Error("XLSX files over 5 MB are supported only for dated sales history reports.");
          Object.assign(inspection, detection);
          const sourceId = `${index}:${table.sheetIndex}`;
          const result = await parseFile(
            { ...file, kind: detection.kind ?? detection.candidates[0] },
            table,
            historyTarget && detection.kind === "history"
              ? {
                  collectHistory: false,
                  onHistoryRow: async (row) => {
                    pendingHistoryRows.push({ row, sourceId });
                    if (pendingHistoryRows.length >= HISTORY_WRITE_BATCH_SIZE) await flushHistoryRows();
                  },
                }
              : detection.kind === "inbound"
                ? { sourceId }
                : undefined,
          );
          (result.source as Source).id = sourceId;
          await flushHistoryRows();
          inspection.rows = result.source.rows;
          inspection.warnings = result.warnings;
          inspection.status = detection.kind ? "valid" : "ambiguous";
          parsed.push(detection.kind ? result : null);
        } catch (error) {
          await table.closeStream?.();
          inspection.error = error instanceof Error ? error.message : "Could not read this report.";
          if (error instanceof DuplicateCandidateDemandError && error.sourceId) {
            const priorIndex = Number(error.sourceId.split(":", 1)[0]);
            for (const prior of inspections.filter((item) => item.index === priorIndex)) {
              prior.status = "invalid";
              prior.error = error.message;
            }
          }
          parsed.push(null);
        }
        inspections.push(inspection);
      }
    } catch (error) {
      inspections.push({
        index,
        name: file.name,
        kind: null,
        candidates: [],
        status: "invalid",
        ocr: false,
        rows: 0,
        reason: "",
        error: error instanceof Error ? error.message : "Could not read this report.",
        warnings: [],
      });
      parsed.push(null);
    }
  }
  await flushHistoryRows();
  const historyRows = parsed.reduce((sum, result) => sum + (result?.source.kind === "history" ? result.source.rows : 0), 0);
  const otherRows = parsed.reduce((sum, result) => sum + (result && result.source.kind !== "history" ? result.source.rows : 0), 0);
  if (historyRows > MAX_HISTORY_REPORT_RECORDS)
    throw new Error(`History reports exceed ${MAX_HISTORY_REPORT_RECORDS.toLocaleString("en-US")} records.`);
  if (otherRows > MAX_REPORT_RECORDS)
    throw new Error(`Non-history reports exceed ${MAX_REPORT_RECORDS.toLocaleString("en-US")} records.`);
  const calendarDeclarations = new Map<string, number>();
  const assortmentIds = new Map<string, number>();
  const assortmentCoverage = new Map<string, { complete: boolean; index: number }>();
  const snapshotCoverage = new Map<string, Map<string, { start: string; end: string; index: number }>>();
  const markCalendarConflict = (indexes: number[], message: string) => {
    for (const index of new Set(indexes)) {
      inspections[index].status = "invalid";
      inspections[index].error = message;
    }
  };
  for (const [index, result] of parsed.entries()) {
    if (result?.source.kind === "assortment") {
      for (const row of result.records) {
        if (!("snapshotDate" in row)) continue;
        const group = JSON.stringify([row.store, row.snapshotDate]);
        const prior = assortmentCoverage.get(group);
        if (prior && prior.complete !== row.coverageComplete)
          markCalendarConflict([prior.index, index], "Assortment coverageComplete must match across every row in a store snapshot.");
        else if (!prior) assortmentCoverage.set(group, { complete: row.coverageComplete, index });
        const key = JSON.stringify([row.store, row.sku, row.snapshotDate]);
        const previous = assortmentIds.get(key);
        if (previous !== undefined)
          markCalendarConflict([previous, index], `Duplicate assortment row across reports: ${key}.`);
        else assortmentIds.set(key, index);
      }
      continue;
    }
    if (!result || result.source.kind !== "calendar") continue;
    for (const row of result.records) {
      if (!("availableFrom" in row)) continue;
      const declaration = row.eventDate
        ? JSON.stringify([row.store, row.availableFrom, row.eventDate, row.eventType])
        : JSON.stringify([row.store, row.availableFrom, row.coveredStart, row.coveredEnd, null]);
      const previousDeclaration = calendarDeclarations.get(declaration);
      if (previousDeclaration !== undefined)
        markCalendarConflict([previousDeclaration, index], "Duplicate calendar declaration across reports.");
      else calendarDeclarations.set(declaration, index);
      const groupKey = JSON.stringify([row.store, row.availableFrom]);
      const coverageKey = JSON.stringify([row.coveredStart, row.coveredEnd]);
      const intervals = snapshotCoverage.get(groupKey) ?? new Map();
      intervals.set(coverageKey, { start: row.coveredStart, end: row.coveredEnd, index });
      snapshotCoverage.set(groupKey, intervals);
    }
  }
  for (const intervals of snapshotCoverage.values()) {
    const ordered = [...intervals.values()].sort((left, right) => left.start.localeCompare(right.start));
    for (let index = 1; index < ordered.length; index += 1) {
      const previous = ordered[index - 1];
      const current = ordered[index];
      if (previous.end >= current.start)
        markCalendarConflict([previous.index, current.index], "Calendar coverage intervals overlap within a store snapshot.");
    }
  }
  const ids = new Map<string, number>();
  const inboundReceiptIds = new Map<string, number>();
  for (const [index, result] of parsed.entries()) {
    if (!result) continue;
    if (result.source.kind === "inbound") {
      for (const row of result.records) {
        if (!("receiptRef" in row)) continue;
        const key = JSON.stringify([row.store, row.sku, row.receiptRef]);
        const previous = inboundReceiptIds.get(key);
        if (previous !== undefined) {
          for (const conflicting of [previous, index]) {
            inspections[conflicting].status = "invalid";
            inspections[conflicting].error = "Duplicate inbound receipt reference across reports.";
          }
        } else inboundReceiptIds.set(key, index);
      }
      continue;
    }
    if (result.source.kind === "calendar" || result.source.kind === "assortment") continue;
    for (const row of result.records) {
      if ("availableFrom" in row) continue;
      const key =
        "unitsSold" in row
          ? `history:${row.store}:${row.sku}:${row.date}`
          : "store" in row
            ? `stock:${row.store}:${row.sku}`
            : `${result.source.kind}:${row.sku}`;
      const previous = ids.get(key);
      if (previous !== undefined) {
        for (const conflicting of [previous, index]) {
          inspections[conflicting].status = "invalid";
          inspections[conflicting].error = `Duplicate across reports: ${key}.`;
        }
      } else ids.set(key, index);
    }
  }
  const inspection: BundleInspection = {
    files: inspections,
    missing: requiredReportKinds.filter(
      (kind) =>
        !inspections.some(
          (file) => file.status === "valid" && file.kind === kind,
        ),
    ),
    canImport: inspections.every((file) => file.status === "valid"),
  };
  return { inspection, parsed };
}
function headersForKind(headers: (string | undefined)[]): string[] | null {
  if (headers.includes("calendarAvailableFrom") && headers.includes("coveredStart") && headers.includes("coveredEnd") && headers.includes("coverageComplete"))
    return requiredFieldsFor("calendar");
  if (headers.includes("snapshotDate") && headers.includes("coverageComplete") && headers.includes("store") && headers.includes("sku"))
    return requiredFieldsFor("assortment");
  if (headers.includes("receiptRef") && headers.includes("expectedReceiptDate") && headers.includes("receiptUnits") && headers.includes("store") && headers.includes("sku"))
    return requiredFieldsFor("inbound");
  if (headers.includes("unitsSold")) return requiredFieldsFor("history");
  if (headers.some((field) => field === "onHand" || field === "sales14"))
    return requiredFieldsFor("reorder");
  if (headers.includes("price")) return requiredFieldsFor("current");
  return null;
}
function familyForHeaders(headers: (string | undefined)[]): ReportKind[] | null {
  if (headers.includes("calendarAvailableFrom") && headers.includes("coveredStart") && headers.includes("coveredEnd") && headers.includes("coverageComplete") && headers.includes("store"))
    return ["calendar"];
  if (headers.includes("snapshotDate") && headers.includes("coverageComplete") && headers.includes("store") && headers.includes("sku"))
    return ["assortment"];
  if (headers.includes("receiptRef") && headers.includes("expectedReceiptDate") && headers.includes("receiptUnits") && headers.includes("store") && headers.includes("sku"))
    return ["inbound"];
  if (headers.includes("unitsSold")) return ["history"];
  if (headers.some((field) => field === "onHand" || field === "sales14") || (!headers.includes("price") && headers.includes("store")))
    return ["reorder", "reference"];
  if (headers.includes("price")) return ["current", "future"];
  return null;
}
export async function inspectFiles(
  files: UploadFile[],
): Promise<BundleInspection> {
  const directory = await mkdtemp(join(tmpdir(), "cellar-import-inspection-"));
  const validator = new HistoryStore(join(directory, "history.sqlite"));
  const datasetId = `inspection-${randomUUID()}`;
  validator.beginHistoryCandidate(datasetId);
  try {
    return (await prepareBundle(files, {
      datasetId,
      write: (rows) => validator.stageCandidateHistory(datasetId, rows),
    })).inspection;
  } finally {
    validator.close();
    await rm(directory, { recursive: true, force: true });
  }
}
export async function importFiles(
  files: UploadFile[],
  synthetic = false,
  confirmOcrReview = false,
  historyTarget?: HistoryRowTarget,
): Promise<Dataset> {
  const { inspection, parsed } = await prepareBundle(files, historyTarget);
  if (!inspection.canImport) {
    const rejected = inspection.files.find((file) => file.status !== "valid")!;
    throw new Error(`${rejected.name}: ${rejected.error ?? rejected.reason}`);
  }
  if (inspection.files.some((file) => file.ocr) && !confirmOcrReview)
    throw new Error(
      "Confirm that you reviewed all OCR-extracted values against the source files. / 请确认您已对照原文件检查全部 OCR 识别结果。",
    );
  const result: Dataset = {
    id: historyTarget?.datasetId ?? randomUUID(),
    synthetic,
    stocks: [],
    current: [],
    future: [],
    history: [],
    calendar: [],
    assortment: [],
    inboundReceipts: [],
    sources: [],
    warnings: [],
  };
  for (const p of parsed) {
    if (!p) continue;
    result.sources.push(p.source);
    result.warnings.push(...p.warnings);
    for (const r of p.records) {
      if ("unitsSold" in r) result.history.push(r);
      else if ("availableFrom" in r) result.calendar!.push(r);
      else if ("snapshotDate" in r) result.assortment!.push(r);
      else if ("receiptRef" in r) result.inboundReceipts!.push(r);
      else if ("store" in r) result.stocks.push(r);
      else if (p.source.kind === "current") result.current.push(r);
      else result.future.push(r);
    }
  }
  if (!result.stocks.length)
    result.warnings.push(
      "No inventory report: upload Reorder and reference reports together for quantities.",
    );
  return result;
}
