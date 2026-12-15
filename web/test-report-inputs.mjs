/**
 * Local test for the report input adapters and the companion brief.
 *
 * The fixtures are built here on purpose: every supported layout is shown
 * exactly as the adapters expect it, so the same file can be reproduced by
 * hand.
 */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { readInputs, detectInputFormat, decodeBase64 } from './src/reports/inputs.ts';
import { readEntryBytes, PACKAGE_LIMITS } from './src/reports/input-office.ts';
import { makeBrief } from './src/reports/brief.ts';

const FIXTURES = new URL('./test-fixtures/', import.meta.url);
const b64 = (bytes) => Buffer.from(bytes).toString('base64');

/* --------------------------------------------------------------- xlsx */

/** Minimal workbook with two sheets, shared strings, a date format and a formula. */
async function buildXlsx() {
  const zip = new JSZip();
  const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
  const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`);
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${OFFICE}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  zip.file('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${OFFICE}"><sheets><sheet name="Ledger" sheetId="1" r:id="rId1"/><sheet name="明细" sheetId="2" r:id="rId2"/></sheets></workbook>`);
  zip.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${OFFICE}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${OFFICE}/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="${OFFICE}/styles" Target="styles.xml"/><Relationship Id="rId4" Type="${OFFICE}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`);
  zip.file('xl/sharedStrings.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="9" uniqueCount="9"><si><t>ID</t></si><si><t>Date</t></si><si><t>Description</t></si><si><t>Type</t></si><si><t>Amount</t></si><si><t>Currency</t></si><si><t>编号</t></si><si><t>金额</t></si><si><t>币种</t></si></sst>`);
  zip.file('xl/styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/></numFmts><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>`);
  zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>`
    + `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>4</v></c><c r="F1" t="s"><v>5</v></c></row>`
    + `<row r="2"><c r="A2" t="inlineStr"><is><t>A-002</t></is></c><c r="B2" s="1"><v>46037</v></c><c r="C2" t="inlineStr"><is><t>Hosting</t></is></c><c r="D2" t="inlineStr"><is><t>charge</t></is></c><c r="E2"><v>20</v></c><c r="F2" t="inlineStr"><is><t>USD</t></is></c></row>`
    + `<row r="3"><c r="A3" t="inlineStr"><is><t>A-003</t></is></c><c r="B3" s="1"><v>46038</v></c><c r="C3" t="inlineStr"><is><t>Consulting</t></is></c><c r="D3" t="inlineStr"><is><t>charge</t></is></c><c r="E3"><f>SUM(E2:E2)</f><v>25</v></c><c r="F3" t="inlineStr"><is><t>USD</t></is></c></row>`
    + `<row r="4"><c r="A4" t="inlineStr"><is><t>A-004</t></is></c><c r="B4" s="1"><v>46039</v></c><c r="C4" t="inlineStr"><is><t>Uncached formula</t></is></c><c r="D4" t="inlineStr"><is><t>charge</t></is></c><c r="E4"><f>SUM(E2:E3)</f></c><c r="F4" t="inlineStr"><is><t>USD</t></is></c></row>`
    + `</sheetData></worksheet>`);
  zip.file('xl/worksheets/sheet2.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>`
    + `<row r="1"><c r="A1" t="s"><v>6</v></c><c r="B1" t="s"><v>7</v></c><c r="C1" t="s"><v>8</v></c></row>`
    + `<row r="2"><c r="A2" t="inlineStr"><is><t>B-001</t></is></c><c r="B2"><v>30</v></c><c r="C2" t="inlineStr"><is><t>CNY</t></is></c></row>`
    + `</sheetData></worksheet>`);
  return zip.generateAsync({ type: 'uint8array' });
}

/**
 * Openpyxl-style workbook relationships: namespace prefixes, varied attribute
 * order, an absolute first sheet target and a relative second sheet target.
 */
async function buildOpenpyxlRelationshipXlsx() {
  const zip = await JSZip.loadAsync(await buildXlsx());
  const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  zip.file('xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><x:workbook xmlns:x="' + MAIN + '" xmlns:r="' + OFFICE + '"><x:sheets><x:sheet name="Ledger" sheetId="1" r:id="rId1"/><x:sheet name="明细" sheetId="2" r:id="rId2"/></x:sheets></x:workbook>');
  zip.file('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><pkg:Relationships xmlns:pkg="' + REL + '"><pkg:Relationship Type="' + OFFICE + '/worksheet" Target="/xl/worksheets/sheet1.xml" Id="rId1"/><pkg:Relationship Target="worksheets/sheet2.xml" Id="rId2" Type="' + OFFICE + '/worksheet"/><pkg:Relationship Type="' + OFFICE + '/styles" Target="styles.xml" Id="rId3"/><pkg:Relationship Target="sharedStrings.xml" Id="rId4" Type="' + OFFICE + '/sharedStrings"/></pkg:Relationships>');
  return zip.generateAsync({ type: 'uint8array' });
}
/** The same workbook plus a macro part, which must be refused. */
async function buildMacroXlsx() {
  const zip = await JSZip.loadAsync(await buildXlsx());
  zip.file('xl/vbaProject.bin', new Uint8Array([0x00, 0x01, 0x02]));
  return zip.generateAsync({ type: 'uint8array' });
}

/* --------------------------------------------------------------- docx */

async function buildDocx() {
  const zip = new JSZip();
  const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
  const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${OFFICE}/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W}"><w:body>`
    + `<w:p><w:r><w:t>INV-D1 coffee 12.00 USD 2026-03-01</w:t></w:r></w:p>`
    + `<w:p><w:r><w:t>INV-D2,9.00,USD</w:t></w:r></w:p>`
    + `<w:p><w:r><w:t>Notes about the quarter</w:t></w:r></w:p>`
    + `<w:tbl>`
    + `<w:tr><w:tc><w:p><w:r><w:t>ID</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Amount</w:t></w:r></w:p></w:tc></w:tr>`
    + `<w:tr><w:tc><w:p><w:r><w:t>D-001</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>7.00</w:t></w:r></w:p></w:tc></w:tr>`
    + `<w:tr><w:tc><w:p><w:r><w:t>D-002</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>3.00</w:t></w:r></w:p></w:tc></w:tr>`
    + `</w:tbl>`
    + `<w:p><w:r><w:t>End of note</w:t></w:r></w:p>`
    + `</w:body></w:document>`);
  return zip.generateAsync({ type: 'uint8array' });
}

/* ---------------------------------------------------------------- pdf */

async function buildPdf(withText) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595, 842]);
  if (withText) {
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    page.drawText('INV-P1 8.00 USD', { x: 50, y: 780, size: 12, font });
    page.drawText('INV-P2 2.00', { x: 50, y: 760, size: 12, font });
    page.drawText('INV-P3,4.00,USD', { x: 50, y: 740, size: 12, font });
  }
  return pdf.save();
}

/* -------------------------------------------------------------- inputs */

const csvText = await readFile(new URL('ledger.csv', FIXTURES), 'utf8');
const csvBytes = new Uint8Array(Buffer.from(csvText, 'utf8'));

const txtText = ['Ledger notes', 'INV-T1 4.50 USD', 'INV-T2 5.50'].join('\n');
const mdText = ['# Notes', '', '| ID | Amount |', '| --- | --- |', '| M-1 | 1.25 |'].join('\n');

const files = [
  { path: 'ledger.csv', data: b64(csvBytes) },
  { path: 'book.xlsx', data: b64(await buildXlsx()) },
  { path: 'note.docx', data: b64(await buildDocx()) },
  { path: 'notes.txt', data: b64(new Uint8Array(Buffer.from(txtText, 'utf8'))) },
  { path: 'notes.md', data: b64(new Uint8Array(Buffer.from(mdText, 'utf8'))) },
  { path: 'scan.pdf', data: b64(await buildPdf(true)) },
];

const model = await readInputs(files);

/* the csv fixture keeps its own duplicate rule */
const csvTotal = model.totals.find((total) => total.currency === 'USD');
assert.ok(csvTotal, 'a USD total exists');
assert.equal(model.included.filter((entry) => entry.source.filename === 'ledger.csv').length, 2);

const byId = new Map(model.included.map((entry) => [entry.id, entry]));
assert.ok(byId.get('000123'), 'the csv identifier survives');
assert.equal(byId.get('000123').amountCents, 1000);
assert.equal(byId.get('000123').reference, 'ledger.csv · row 2');

/* the workbook is read on every sheet, with the Chinese header as well */
assert.ok(byId.get('A-002'), 'the xlsx row is included');
assert.equal(byId.get('A-002').amountCents, 2000);
assert.match(byId.get('A-002').reference, /book\.xlsx · sheet Ledger · row 2/u);
assert.ok(byId.get('B-001'), 'the Chinese sheet is read');
assert.equal(byId.get('B-001').currency, 'CNY');
assert.equal(byId.get('B-001').amountCents, 3000);

const relationshipModel = await readInputs([
  { path: 'openpyxl-rel.xlsx', data: b64(await buildOpenpyxlRelationshipXlsx()) },
]);
const relationshipRows = new Map(relationshipModel.included.map((entry) => [entry.id, entry]));
assert.ok(relationshipRows.get('A-002'), 'an absolute worksheet relationship target is resolved');
assert.ok(relationshipRows.get('B-001'), 'a relative worksheet relationship target is resolved');
assert.equal(relationshipRows.get('B-001').currency, 'CNY');
assert.ok(!relationshipModel.issues.some((issue) => issue.code === 'no-sheets'));
/* a formula keeps its stored result and is reported */
assert.ok(model.issues.some((issue) => issue.code === 'formula-cached-value'), 'the formula is reported');

/* the Word file gives a paragraph record and a table */
assert.ok(byId.get('INV-D1'), 'the docx paragraph is read');
assert.equal(byId.get('INV-D1').amountCents, 1200);
assert.equal(byId.get('INV-D1').currency, 'USD');
assert.match(byId.get('INV-D1').reference, /note\.docx · paragraph 1/u);
assert.ok(byId.get('INV-D2'), 'the docx csv line is read');
assert.equal(byId.get('INV-D2').amountCents, 900);
assert.equal(byId.get('INV-D2').currency, 'USD');
assert.ok(byId.get('D-001'), 'the docx table is read');
assert.equal(byId.get('D-001').amountCents, 700);
assert.match(byId.get('D-001').reference, /note\.docx · sheet table 1 · row 2/u);

/* plain text and markdown */
assert.ok(byId.get('INV-T1'), 'the text record is read');
assert.equal(byId.get('INV-T1').amountCents, 450);
assert.ok(byId.get('M-1'), 'the markdown table row is read');
assert.equal(byId.get('M-1').amountCents, 125);
assert.ok(!model.issues.some((issue) => issue.code === 'missing-id'), 'a markdown rule is not a record');

/* the pdf page is read line by line */
assert.ok(byId.get('INV-P1'), 'the pdf line is read');
assert.equal(byId.get('INV-P1').amountCents, 800);
assert.match(byId.get('INV-P1').reference, /scan\.pdf · row 1 · page 1/u);
assert.ok(byId.get('INV-P3'), 'the pdf csv line is read');
assert.equal(byId.get('INV-P3').amountCents, 400);
assert.equal(byId.get('INV-P3').currency, 'USD');

/* currencies are never merged */
assert.equal(model.totals.filter((total) => total.currency === 'USD' || total.currency === 'CNY').length, 2);
assert.ok(model.issues.some((issue) => issue.code === 'incompatible-currencies'), 'mixed currencies are reported');
assert.ok(model.issues.some((issue) => issue.code === 'currency-unspecified'), 'rows without a currency are reported');

/* every figure points back at its file */
for (const entry of model.included) {
  assert.match(entry.reference, /ledger\.csv|book\.xlsx|note\.docx|notes\.txt|notes\.md|scan\.pdf/u);
}

/* ------------------------------------------------------------ exceptions */

const exceptionModel = await readInputs([
  { path: 'macro.xlsm', data: b64(await buildMacroXlsx()) },
  { path: 'scanned.pdf', data: b64(await buildPdf(false)) },
  { path: 'legacy.xls', data: b64(new Uint8Array([1, 2, 3])) },
  { path: 'binary.xlsb', data: b64(new Uint8Array([1, 2, 3])) },
  { path: 'locked.docx', data: b64(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) },
  { path: 'broken.csv', issue: 'the host could not read the file' },
  { path: 'invalid-encoding.csv', data: b64(new Uint8Array([0x00, 0x01, 0x02, 0xff])) },
  { path: 'missing.csv' },
]);
const codes = exceptionModel.issues.map((issue) => issue.code);
assert.ok(codes.includes('macro-blocked'), 'a macro workbook is refused');
assert.ok(codes.includes('pdf-scanned'), 'a scanned page is reported');
assert.ok(codes.includes('format-unsupported'), 'an unsupported format is reported');
assert.ok(exceptionModel.issues.some((issue) => issue.code === 'file-encrypted'), 'an encrypted document is reported');
assert.ok(codes.includes('file-unreadable'), 'a host read error is reported');
const unreadable = exceptionModel.issues.find((issue) => issue.code === 'file-unreadable');
assert.equal(unreadable?.severity, 'error', 'the host file failure is returned as an error to the UI model');
assert.ok(unreadable?.message.includes('broken.csv'), 'the file failure retains its filename');
const unreadableCoverage = exceptionModel.coverage.find((entry) => entry.filename === 'broken.csv');
assert.equal(unreadableCoverage?.rejectedRows, 1, 'an unreadable file is counted as failed in coverage');
assert.ok(exceptionModel.issues.some((issue) => issue.code === 'file-unreadable' && issue.message.includes('invalid-encoding.csv')), 'invalid text bytes are reported as a file failure');
assert.equal(exceptionModel.coverage.find((entry) => entry.filename === 'invalid-encoding.csv')?.rejectedRows, 1, 'an invalid encoding reaches UI coverage as failed');
assert.ok(codes.includes('file-missing-data'), 'a file without content is reported');
assert.equal(exceptionModel.included.length, 0, 'no figure comes from a refused file');
assert.equal(exceptionModel.coverage.find((entry) => entry.filename === 'macro.xlsm').rejectedRows, 0);
assert.equal(exceptionModel.coverage.find((entry) => entry.filename === 'macro.xlsm').totalRows, 0);

/* a bad row is reported, never dropped in silence */
const badModel = await readInputs([
  { path: 'bad.csv', data: b64(new Uint8Array(Buffer.from('ID,Amount\nA-1,10.00\n,5.00\nB-2,not-a-number\n', 'utf8'))) },
]);
assert.equal(badModel.included.length, 1);
assert.equal(badModel.coverage[0].rejectedRows, 2);
const badCodes = badModel.issues.map((issue) => issue.code);
assert.ok(badCodes.includes('missing-id'), 'a row without an identifier is reported');
assert.ok(badCodes.includes('amount-not-numeric'), 'an unusable amount is reported');

/* prose, dates and ambiguity are handled without false figures */
const proseModel = await readInputs([
  { path: 'prose.txt', data: b64(new Uint8Array(Buffer.from([
    'Notes for the quarter',
    'INV-900 2026-01-05 12.50',
    'INV-901 4.99 9.99',
    'INV-902 2026',
    '1001,15',
    'We paid 12.50 dollars on 2026-03-01',
  ].join('\n'), 'utf8'))) },
]);
const proseById = new Map(proseModel.included.map((entry) => [entry.id, entry]));
assert.ok(proseById.get('INV-900'), 'a dated record is read');
assert.ok(proseById.get('1001'), 'a numeric id followed by an integer amount is read');
assert.equal(proseById.get('1001').amountCents, 1500);
assert.equal(proseById.get('INV-900').amountCents, 1250, 'a date is never read as the amount');
assert.equal(proseById.get('INV-900').date, '2026-01-05');
assert.ok(!proseById.get('INV-901'), 'two figures on one line are not guessed');
assert.ok(!proseById.get('INV-902'), 'a year is never read as an amount');
const proseCodes = proseModel.issues.map((issue) => issue.code);
assert.ok(proseCodes.includes('amount-ambiguous'), 'two figures are reported as ambiguous');
assert.ok(proseCodes.includes('amount-not-numeric'), 'a year is reported as an unusable amount');
assert.ok(proseCodes.includes('unparsed-text'), 'prose that carries a figure is reported');
assert.equal(proseModel.coverage[0].rejectedRows, 2, 'the two unreadable records are counted');

/* parts that are not read offline are reported */
async function buildXlsxWithChart() {
  const zip = await JSZip.loadAsync(await buildXlsx());
  zip.file('xl/charts/chart1.xml', '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/>');
  return zip.generateAsync({ type: 'uint8array' });
}

async function buildDocxWithComments() {
  const zip = await JSZip.loadAsync(await buildDocx());
  zip.file('word/comments.xml', '<?xml version="1.0" encoding="UTF-8"?><w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:comment w:id="1"><w:p><w:r><w:t>check this</w:t></w:r></w:p></w:comment></w:comments>');
  return zip.generateAsync({ type: 'uint8array' });
}

const extraModel = await readInputs([
  { path: 'chart.xlsx', data: b64(await buildXlsxWithChart()) },
  { path: 'commented.docx', data: b64(await buildDocxWithComments()) },
]);
assert.ok(extraModel.issues.some((issue) => issue.code === 'unsupported-content'), 'parts that are not read offline are reported');

/* a package that grows past the limit is stopped while it decompresses */
const bombZip = new JSZip();
bombZip.file('big.txt', 'x'.repeat(4096));
const bombEntry = bombZip.file('big.txt');
await assert.rejects(
  () => readEntryBytes(bombEntry, 'big.txt', 1024),
  /expands past the 1024 byte limit/u,
);
await assert.rejects(
  () => readEntryBytes(bombEntry, 'big.txt', 8192, { used: PACKAGE_LIMITS.maxTotalBytes - 1024 }),
  /package expands past the 100663296 byte limit/u,
);

/* --------------------------------------------------------------- brief */

const briefBytes = await makeBrief(model, 'en');
assert.ok(briefBytes instanceof Uint8Array);
const briefZip = await JSZip.loadAsync(briefBytes);
assert.ok(briefZip.file('word/document.xml'));
const briefXml = await briefZip.file('word/document.xml').async('string');
assert.match(briefXml, /Totals/u);
assert.match(briefXml, /Coverage by file/u);
assert.match(briefXml, /Included figures/u);
assert.match(briefXml, /Exceptions/u);
assert.match(briefXml, /USD/u);
assert.match(briefXml, /CNY/u);
assert.match(briefXml, /ledger\.csv/u);
assert.match(briefXml, /<w:tbl>/u, 'the summary uses tables');

const zhBrief = await makeBrief(model, 'zh');
const zhXml = await (await JSZip.loadAsync(zhBrief)).file('word/document.xml').async('string');
assert.match(zhXml, /合计/u);
assert.match(zhXml, /异常/u);

/* the fixtures are written out so the layouts can be reproduced */
const outDir = join(tmpdir(), 'lile-report-inputs');
await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, 'scan.pdf'), await buildPdf(true));
await writeFile(join(outDir, 'book.xlsx'), await buildXlsx());
await writeFile(join(outDir, 'note.docx'), await buildDocx());
console.log('PASS: CSV; XLSX (all sheets, openpyxl absolute/relative namespaced relationships, shared/inline strings, cached formulas, styles, English/Chinese headers); DOCX (tables and clear CSV-style paragraphs); TXT/MD (header tables and clear CSV-style records); text PDF (tables and clear CSV-style lines)');
console.log(`FIXTURES=${outDir}`);
console.log(`totals: ${model.totals.map((total) => `${total.label}=${total.amountCents}`).join(', ')}`);
