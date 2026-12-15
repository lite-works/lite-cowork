import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import JSZip from 'jszip';
import {
  buildReportModel,
  createCsvReport,
  detectReportColumns,
  formatMoney,
  generateReportWorkbook,
  importCsv,
  parseMoneyAmount,
  assertReportComplete,
  verifyReportWorkbook,
} from './src/reports/core.ts';

const run = promisify(execFile);
import { outcomesFor } from "./src/reports/file-outcomes.ts";
const FIXTURES = new URL('./test-fixtures/', import.meta.url);

async function fixture(name) {
  return readFile(new URL(name, FIXTURES), 'utf8');
}

/** Rows of one table: everything after the header until the blank separator. */
function tableRows(rows, headerIndex) {
  const table = [];
  for (let index = headerIndex + 1; index < rows.length; index += 1) {
    const row = rows[index] ?? [];
    if (row.every((cell) => cell === null || cell === undefined || cell === '')) break;
    table.push(row);
  }
  return table;
}

/* ------------------------------------------------------------ money rules */

assert.equal(parseMoneyAmount('10.00').cents, 1000);
assert.equal(parseMoneyAmount('10').cents, 1000);
assert.equal(parseMoneyAmount('-2.00').cents, -200);
assert.equal(parseMoneyAmount('(12.34)').cents, -1234);
assert.equal(parseMoneyAmount('1,234.56').cents, 123456);
assert.equal(parseMoneyAmount('1.234,56').cents, 123456);
assert.equal(parseMoneyAmount('1,234').cents, 123400);
assert.equal(parseMoneyAmount('$1,000.50').cents, 100050);
assert.equal(parseMoneyAmount('¥100').currencyHint, 'CNY');
assert.equal(parseMoneyAmount('abc').ok, false);
assert.equal(parseMoneyAmount('').ok, false);
assert.equal(parseMoneyAmount('10.005').ok, false);
assert.equal(parseMoneyAmount('10.005').code, 'amount-precision');
assert.equal(formatMoney(800), '8.00');
assert.equal(formatMoney(-200), '-2.00');

const columns = detectReportColumns(['编号', '日期', '摘要', '类型', '金额', '币种']);
assert.equal(columns.columns.id, 0);
assert.equal(columns.columns.amount, 4);
assert.equal(columns.columns.kind, 3);

/* --------------------------------------------- mandatory ledger behaviour */

const ledgerText = await fixture('ledger.csv');
const ledgerInput = importCsv(ledgerText, 'ledger.csv');
const ledger = buildReportModel([ledgerInput], { title: 'Daily ledger', createdAt: '2026-01-15T00:00:00.000Z' });

const duplicateSourceModel = buildReportModel([
  importCsv('ID,Amount\n001,1.00\n', 'copy/ledger-copy.csv'),
  importCsv('ID,Amount\n001,1.00\n', 'ledger.csv'),
]);
assert.equal(duplicateSourceModel.included[0].reference, 'ledger.csv · row 2');
assert.equal(duplicateSourceModel.totals[0].amountCents, 100);

assert.equal(ledger.totals.length, 1);
assert.equal(ledger.totals[0].currency, 'USD');
assert.equal(ledger.totals[0].amountCents, 800);
assert.equal(formatMoney(ledger.totals[0].amountCents), '8.00');

assert.deepEqual(ledger.included.map((entry) => entry.id), ['000123', '000456']);
assert.equal(ledger.included[0].amountCents, 1000);
assert.equal(ledger.included[1].amountCents, -200);
assert.equal(ledger.included[0].id, '000123');

assert.equal(ledger.issues.length, 1);
assert.equal(ledger.issues[0].code, 'duplicate-identical');
assert.equal(ledger.issues[0].severity, 'info');

assert.equal(ledger.sources.length, 3);
const sourceIds = new Set(ledger.sources.map((source) => source.id));
assert.equal(sourceIds.size, 3);
for (const entry of ledger.included) {
  assert.ok(sourceIds.has(entry.sourceId), `figure ${entry.id} must be traceable`);
  assert.match(entry.reference, /^ledger\.csv · row \d+$/u);
}

assert.equal(ledger.coverage.length, 1);
assert.equal(ledger.coverage[0].totalRows, 3);
assert.equal(ledger.coverage[0].includedRows, 2);
assert.equal(ledger.coverage[0].duplicateRows, 1);
assert.equal(ledger.coverage[0].rejectedRows, 0);
assert.equal(ledger.coverage[0].coverage, 2 / 3);

/* -------------------------------------- unreadable source coverage */

const scanFiles = [
  { path: "empty.csv", data: "base64" },
  { path: "duplicate.csv", data: "base64" },
  ...Array.from({ length: 4 }, (_, index) => ({ path: `input-${index + 1}.csv`, data: "base64" })),
  { path: "broken.csv", issue: "file is not valid UTF-8 text" },
];
const scanCoverage = scanFiles.map((file) => ({
  filename: file.path,
  totalRows: file.path === "empty.csv" ? 0 : 1,
  includedRows: 1,
  duplicateRows: file.path === "duplicate.csv" ? 1 : 0,
  conflictRows: 0,
  rejectedRows: 0,
  coverage: 1,
}));
const partialModel = {
  complete: true,
  coverage: scanCoverage,
  issues: [{ severity: "error", code: "file-unreadable", message: "broken.csv could not be read" }],
  sources: Array.from({ length: 11 }, (_, index) => ({ id: `S${index + 1}` })),
};
const coverageOutcomes = outcomesFor(scanFiles, partialModel);
assert.equal(scanFiles.length, 7, "all discovered files remain in detected count");
assert.equal(coverageOutcomes.filter((file) => file.state === "read").length, 6);
assert.equal(coverageOutcomes.filter((file) => file.state === "failed").length, 1);
assert.equal(partialModel.sources.length, 11, "readable files continue to contribute all cited sources");
assert.equal(coverageOutcomes.find((file) => file.path === "broken.csv").state, "failed");
assert.match(coverageOutcomes.find((file) => file.path === "broken.csv").detail, /UTF-8/u);
assert.equal(coverageOutcomes.find((file) => file.path === "empty.csv").state, "read");
assert.equal(coverageOutcomes.find((file) => file.path === "duplicate.csv").state, "read");

const unreadableInputModel = buildReportModel([
  {
    filename: "broken.csv",
    records: [{ source: { filename: "broken.csv" }, valid: false, error: { code: "file-unreadable", message: "file could not be read" } }],
    issues: [{ severity: "error", code: "file-unreadable", message: "file could not be read", source: { filename: "broken.csv" } }],
    totalRows: 1,
  },
]);
assert.equal(unreadableInputModel.sources.length, 0, "a file-level read failure is not a cited source row");
assert.equal(unreadableInputModel.coverage[0].rejectedRows, 1, "a file-level read failure remains in coverage");
assert.equal(outcomesFor([{ path: "broken.csv" }], unreadableInputModel)[0].state, "failed");

const partialSource = await readFile(new URL("./src/reports/ReportPanel.tsx", import.meta.url), "utf8");
assert.match(partialSource, /data-testid="report-partial"/u);
assert.match(partialSource, /failedPaths\.join\(", "\)/u);

/* ------------------------------------------------- chinese headers parity */

const zh = buildReportModel([importCsv(await fixture('ledger-zh.csv'), 'ledger-zh.csv')], {
  title: 'Daily ledger',
  createdAt: '2026-01-15T00:00:00.000Z',
});
assert.equal(zh.totals[0].amountCents, 800);
assert.deepEqual(zh.included.map((entry) => entry.id), ['000123', '000456']);
assert.equal(zh.issues.filter((issue) => issue.code === 'duplicate-identical').length, 1);
assert.equal(zh.sources.length, 3);

/* ------------------------------------------------------ hostile edge rows */

const edge = buildReportModel([importCsv(await fixture('ledger-edge.csv'), 'ledger-edge.csv')], {
  title: 'Edge ledger',
  createdAt: '2026-01-15T00:00:00.000Z',
});
const edgeCodes = edge.issues.map((issue) => issue.code);
assert.ok(edgeCodes.includes('missing-id'));
assert.ok(edgeCodes.includes('amount-not-numeric'));
assert.ok(edgeCodes.includes('amount-precision'));
assert.ok(edgeCodes.includes('date-ambiguous'));
assert.ok(edgeCodes.includes('unrecognized-kind'));
assert.ok(edgeCodes.includes('incompatible-currencies'));
assert.equal(edge.coverage[0].rejectedRows, 3);
assert.equal(edge.coverage[0].includedRows, 5);
assert.equal(edge.totals.length, 2);
assert.equal(edge.totals.find((total) => total.currency === 'USD').amountCents, 400);
assert.equal(edge.totals.find((total) => total.currency === 'EUR').amountCents, 750);

const refunded = buildReportModel([importCsv(
  'ID,Type,Amount\nX1,refund,2.00\nX2,refund,-2.00\n',
  'refund.csv',
)]);
assert.equal(refunded.totals[0].amountCents, -400);
assert.equal(refunded.included.length, 2);

const conflicted = buildReportModel([importCsv(
  'ID,Type,Amount\nX1,charge,10.00\nX1,charge,25.00\n',
  'conflict.csv',
)]);
assert.equal(conflicted.included.length, 0);
assert.equal(conflicted.totals.length, 0);
assert.equal(conflicted.issues.filter((issue) => issue.code === 'duplicate-conflict').length, 1);
assert.equal(conflicted.issues.find((issue) => issue.code === 'duplicate-conflict').severity, 'error');

/* ------------------------------------------- report completeness limits */

function reportRows(filename, start, count) {
  const records = Array.from({ length: count }, (_, index) => ({
    source: { filename, row: index + 2 },
    id: `LIMIT-${start + index}`,
    amountCents: 100,
    currency: 'USD',
    kind: 'charge',
    valid: true,
  }));
  return { filename, records, issues: [], totalRows: count };
}

const firstLimitFile = reportRows('limit-a.csv', 0, 33334);
const secondLimitFile = reportRows('limit-b.csv', 33334, 33333);
const thirdLimitFile = reportRows('limit-c.csv', 66667, 33333);
const atEntryLimit = buildReportModel([firstLimitFile, secondLimitFile, thirdLimitFile]);
assert.equal(atEntryLimit.complete, true, 'exactly 100,000 records remain complete');
assert.equal(atEntryLimit.included.length, 100000);
assert.equal(atEntryLimit.sources.length, 100000);

const overLimitFile = {
  ...thirdLimitFile,
  totalRows: thirdLimitFile.totalRows + 1,
  records: [...thirdLimitFile.records, {
    source: { filename: thirdLimitFile.filename, row: thirdLimitFile.records.length + 2 },
    id: 'LIMIT-100000',
    amountCents: 100,
    currency: 'USD',
    kind: 'charge',
    valid: true,
  }],
};
const overEntryLimit = buildReportModel([firstLimitFile, secondLimitFile, overLimitFile]);
assert.equal(overEntryLimit.complete, false);
assert.deepEqual(overEntryLimit.entries, []);
assert.deepEqual(overEntryLimit.included, []);
assert.deepEqual(overEntryLimit.sources, []);
assert.deepEqual(overEntryLimit.coverage, []);
assert.deepEqual(overEntryLimit.totals, []);
assert.match(overEntryLimit.issues.find((issue) => issue.code === 'report-incomplete').message, /100001.*100000/u);
assert.throws(() => assertReportComplete(overEntryLimit), /No partial report was produced/u);
await assert.rejects(generateReportWorkbook(overEntryLimit), /No partial report was produced/u);
await assert.rejects(verifyReportWorkbook(new Uint8Array(), overEntryLimit), /No partial report was produced/u);

const overRowLimitCsv = `ID,Amount\n${Array.from({ length: 50001 }, (_, index) => `ROW-${index},1.00`).join('\n')}`;
const truncatedInput = importCsv(overRowLimitCsv, 'over-row-limit.csv');
assert.ok(truncatedInput.issues.some((issue) => issue.code === 'too-many-rows'));
const truncatedModel = buildReportModel([truncatedInput]);
assert.equal(truncatedModel.complete, false);
assert.deepEqual(truncatedModel.included, []);
await assert.rejects(createCsvReport(overRowLimitCsv, 'over-row-limit.csv'), /50001 rows, above the 50000 row limit/i);

const panelSource = await readFile(new URL('./src/reports/ReportPanel.tsx', import.meta.url), 'utf8');
const prepareSaveSource = panelSource.slice(
  panelSource.indexOf('const prepareSave = async'),
  panelSource.indexOf('const confirmSave = async'),
);
assert.ok(prepareSaveSource.indexOf('reportCompletenessError(model)') < prepareSaveSource.indexOf('if (kind === "xlsx")'));
assert.match(panelSource, /data-testid="report-save-xlsx"\s+disabled=\{saving \|\| reportBlocked\}/u);
assert.match(panelSource, /data-testid="report-save-docx"\s+disabled=\{saving \|\| reportBlocked\}/u);
const runScanSource = panelSource.slice(
  panelSource.indexOf('const runScan = useCallback'),
  panelSource.indexOf('const prepareSave = async'),
);
const scanRequestIndex = runScanSource.indexOf('reportApi.scan(');
assert.ok(scanRequestIndex >= 0, 'rescan must call the local scan API');
for (const reset of ['setPending(null)', 'setScan(null)', 'setModel(null)', 'setFileStatus([])']) {
  assert.ok(runScanSource.indexOf(reset) >= 0 && runScanSource.indexOf(reset) < scanRequestIndex,
    `${reset} must clear stale review state before a rescan can fail`);
}

/* ------------------------------------------------------- workbook output */

const report = await createCsvReport(ledgerText, 'ledger.csv', {
  title: 'Daily ledger',
  createdAt: '2026-01-15T00:00:00.000Z',
});
assert.ok(report.bytes instanceof Uint8Array);

const verification = await verifyReportWorkbook(report.bytes, report.model);
const failures = verification.checks.filter((check) => !check.ok);
assert.equal(verification.ok, true, failures.map((check) => `${check.name}: ${check.detail}`).join('; '));
assert.deepEqual(verification.sheetNames, ['Summary', 'Detail', 'Issues', 'Sources']);

const summaryRows = verification.sheets.Summary.rows;
const totalsHeader = summaryRows.findIndex((row) => row[0] === 'Currency' && row[1] === 'Total');
assert.ok(totalsHeader >= 0, 'Summary must carry a totals table');
const totalRow = summaryRows.slice(totalsHeader + 1).find((row) => row[0] === 'USD');
assert.equal(totalRow[1], 8);
assert.equal(typeof totalRow[1], 'number');

const detailRows = verification.sheets.Detail.rows;
const detailHeader = detailRows.findIndex((row) => row[0] === 'ID');
assert.ok(detailHeader >= 0, 'Detail must carry a header');
const detailData = tableRows(detailRows, detailHeader);
assert.equal(detailData.length, 2);
assert.equal(detailData[0][0], '000123');
assert.equal(detailData[0][5], 10);
assert.equal(detailData[1][0], '000456');
assert.equal(detailData[1][5], -2);
assert.equal(detailData[0][8], 'S1');
assert.equal(detailData[1][8], 'S3');

const sourceRows = verification.sheets.Sources.rows;
const sourceHeader = sourceRows.findIndex((row) => row[0] === 'Source ID');
const sourceData = tableRows(sourceRows, sourceHeader);
assert.equal(sourceData.length, 3);
assert.deepEqual(sourceData.map((row) => row[0]), ['S1', 'S2', 'S3']);
assert.deepEqual(sourceData.map((row) => row[3]), [2, 3, 4]);

const issueRows = verification.sheets.Issues.rows;
const issueHeader = issueRows.findIndex((row) => row[0] === 'Severity');
const issueData = tableRows(issueRows, issueHeader);
assert.equal(issueData.length, 1);
assert.equal(issueData[0][1], 'duplicate-identical');

/* ------------------------------------------------- no formula injection */

const edgeReport = await createCsvReport(await fixture('ledger-edge.csv'), 'ledger-edge.csv', {
  title: 'Edge ledger',
  createdAt: '2026-01-15T00:00:00.000Z',
});
const edgeZip = await JSZip.loadAsync(edgeReport.bytes);
for (const name of ['xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml', 'xl/worksheets/sheet3.xml', 'xl/worksheets/sheet4.xml']) {
  const xml = await edgeZip.file(name).async('string');
  assert.equal(/<f[\s>]/u.test(xml), false, `${name} must not contain formula cells`);
}
const edgeDetail = edgeReport.model.included.find((entry) => entry.id === '000900');
assert.ok(edgeDetail.description.includes('=SUM(1,2)'));
assert.ok(edgeDetail.description.includes('&'));

/* ------------------------------------------- exclusive save + openpyxl */

const workDir = join(tmpdir(), 'lite-report-test');
await mkdir(workDir, { recursive: true });
const preferred = join(workDir, 'lite-report.xlsx');
await writeFile(preferred, 'SENTINEL-DO-NOT-OVERWRITE', 'utf8');

let exclusiveError = null;
try {
  await writeFile(preferred, report.bytes, { flag: 'wx' });
} catch (error) {
  exclusiveError = error;
}
assert.ok(exclusiveError, 'an exclusive save must refuse an existing path');
assert.equal(exclusiveError.code, 'EEXIST');
assert.equal(await readFile(preferred, 'utf8'), 'SENTINEL-DO-NOT-OVERWRITE');

const freshName = `lite-report-${Date.now().toString(36)}.xlsx`;
const fresh = join(workDir, freshName);
await writeFile(fresh, report.bytes, { flag: 'wx' });
assert.ok((await readdir(workDir)).includes(freshName));

const saved = await readFile(fresh);
const savedZip = await JSZip.loadAsync(saved);
assert.ok(savedZip.file('xl/workbook.xml'));
assert.equal((await savedZip.file('xl/workbook.xml').async('string')).includes('name="Summary"'), true);

const pythonScript = join(workDir, 'read_ledger.py');
await writeFile(pythonScript, [
  'import json, sys',
  'import openpyxl',
  'wb = openpyxl.load_workbook(sys.argv[1], data_only=False)',
  'out = {"sheets": wb.sheetnames}',
  'for name in wb.sheetnames:',
  '    out[name] = [[c.value for c in row] for row in wb[name].iter_rows()]',
  'detail = wb["Detail"]',
  'out["amount_formats"] = [detail.cell(row=r, column=6).number_format for r in range(5, 7)]',
  'out["formula_cells"] = [c.coordinate for sheet in wb.worksheets for row in sheet.iter_rows() for c in row if isinstance(c.value, str) and c.value.startswith("=")]',
  'print(json.dumps(out, ensure_ascii=False, default=str))',
  '',
].join('\n'), 'utf8');

let reopened = null;
try {
  const { stdout } = await run('python', [pythonScript, fresh], { windowsHide: true });
  reopened = JSON.parse(stdout);
} catch (error) {
  if (error.code === 'ENOENT') {
    console.log('SKIP: python is unavailable, the independent openpyxl check did not run');
  } else {
    throw error;
  }
}

if (reopened) {
  assert.deepEqual(reopened.sheets, ['Summary', 'Detail', 'Issues', 'Sources']);
  assert.deepEqual(reopened.formula_cells, []);
  assert.ok(reopened.amount_formats.every((format) => format.includes('0.00')));

  const openSummary = reopened.Summary;
  const openTotals = openSummary.findIndex((row) => row[0] === 'Currency' && row[1] === 'Total');
  const openUsd = tableRows(openSummary, openTotals).find((row) => row[0] === 'USD');
  assert.equal(Number(openUsd[1]), 8);

  const openDetail = reopened.Detail;
  const openDetailHeader = openDetail.findIndex((row) => row[0] === 'ID');
  const openRows = tableRows(openDetail, openDetailHeader);
  assert.equal(openRows.length, 2);
  assert.equal(openRows[0][0], '000123');
  assert.equal(Number(openRows[0][5]), 10);
  assert.equal(openRows[1][0], '000456');
  assert.equal(Number(openRows[1][5]), -2);

  const openSources = reopened.Sources;
  const openSourceHeader = openSources.findIndex((row) => row[0] === 'Source ID');
  assert.equal(tableRows(openSources, openSourceHeader).length, 3);

  const openIssues = reopened.Issues;
  const openIssueHeader = openIssues.findIndex((row) => row[0] === 'Severity');
  assert.equal(tableRows(openIssues, openIssueHeader).length, 1);

  console.log(`OPENPYXL_LEDGER=${JSON.stringify({
    sheets: reopened.sheets,
    summaryTotal: Number(openUsd[1]),
    summaryTotalFormatted: `${Number(openUsd[1]).toFixed(2)} ${openUsd[0]}`,
    detail: openRows.map((row) => ({ id: row[0], amount: Number(row[5]), currency: row[4], source: row[7], sourceId: row[8] })),
    sources: tableRows(reopened.Sources, openSourceHeader).map((row) => row[0]),
    issues: tableRows(reopened.Issues, openIssueHeader).map((row) => ({ severity: row[0], code: row[1] })),
  })}`);
}

console.log(`REPORT_FIXTURE=${fresh}`);
console.log(`PASS: ledger (USD 8.00, 2 figures, 1 duplicate issue, 3 sources), zh headers, edge rows, workbook ${report.bytes.byteLength} bytes, exclusive save kept ${preferred} unchanged`);
