/**
 * Companion brief for a report.
 *
 * `makeBrief` turns the reviewed model into a short DOCX summary: the
 * headline totals per currency, how much of every file was usable, the
 * figures that were included with their provenance, and every exception the
 * review raised. It uses the app's existing JSZip dependency and the same
 * document styling the Word writer in `word.ts` uses.
 */
import JSZip from 'jszip';
import { formatMoney, type ReportModel } from './core.ts';
import { makeArticleWord } from '../word.ts';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

/** Rows shown per table before the brief says the table was shortened. */
export const BRIEF_MAX_ROWS = 300;

export type BriefLanguage = 'en' | 'zh';

function xml(value: unknown): string {
  const source = String(value ?? '');
  let valid = '';
  for (const char of source) {
    const point = char.codePointAt(0) ?? 0;
    if (point === 0x9 || point === 0xa || point === 0xd ||
      (point >= 0x20 && point <= 0xd7ff) ||
      (point >= 0xe000 && point <= 0xfffd) ||
      (point >= 0x10000 && point <= 0x10ffff)) valid += char;
  }
  return valid.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function run(text: unknown, options: { bold?: boolean; color?: string; size?: number; italic?: boolean } = {}): string {
  const properties = [
    options.bold ? '<w:b/>' : '',
    options.italic ? '<w:i/>' : '',
    options.color ? `<w:color w:val="${options.color}"/>` : '',
    options.size ? `<w:sz w:val="${options.size}"/><w:szCs w:val="${options.size}"/>` : '',
  ].join('');
  const content = xml(text).replace(/\r\n|\r|\n/g, '</w:t><w:br/><w:t>');
  return `<w:r>${properties ? `<w:rPr>${properties}</w:rPr>` : ''}<w:t xml:space="preserve">${content}</w:t></w:r>`;
}

function paragraph(text: unknown, style = '', options: Parameters<typeof run>[1] = {}): string {
  return `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}${run(text, options)}</w:p>`;
}

function cell(text: unknown, width: number, options: Parameters<typeof run>[1] = {}): string {
  return `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/></w:tcPr><w:p><w:pPr><w:spacing w:after="0"/></w:pPr>${run(text, options)}</w:p></w:tc>`;
}

function table(header: readonly string[], rows: ReadonlyArray<readonly string[]>, widths: readonly number[]): string {
  const borders = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
    .map((edge) => `<w:${edge} w:val="single" w:sz="4" w:space="0" w:color="D9DED9"/>`)
    .join('');
  const grid = widths.map((width) => `<w:gridCol w:w="${width}"/>`).join('');
  const head = `<w:tr><w:trPr><w:tblHeader/></w:trPr>${header.map((title, index) => cell(title, widths[index] ?? 1000, { bold: true, color: '43564F' })).join('')}</w:tr>`;
  const body = rows
    .map((row) => `<w:tr>${row.map((value, index) => cell(value, widths[index] ?? 1000)).join('')}</w:tr>`)
    .join('');
  return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>${borders}</w:tblBorders></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${head}${body}</w:tbl>`;
}



const DOC_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function documentXml(body: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W}" xmlns:r="${DOC_REL}"><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080" w:header="540" w:footer="540" w:gutter="0"/><w:cols w:space="720"/><w:docGrid w:linePitch="360"/></w:sectPr></w:body></w:document>`;
}

function detectLanguage(): BriefLanguage {
  try {
    const saved = globalThis.localStorage?.getItem('lile-lang');
    if (saved === 'zh' || saved === 'zh-CN') return 'zh';
    if (saved === 'en') return 'en';
    const navigatorLanguage = globalThis.navigator?.language ?? '';
    return /^zh(?:-|$)/iu.test(navigatorLanguage) ? 'zh' : 'en';
  } catch {
    return 'en';
  }
}

function percent(value: number): string {
  return `${Math.round(value * 1000) / 10}%`;
}

/**
 * Build the companion DOCX summary of a reviewed report.
 *
 * The language follows the workspace locale unless one is given.
 */
export async function makeBrief(report: ReportModel, language?: BriefLanguage): Promise<Uint8Array> {
  const lang = language ?? detectLanguage();
  const zh = lang === 'zh';
  const parts: string[] = [];

  parts.push(paragraph(report.title, 'Title'));
  parts.push(paragraph(
    zh
      ? `生成于 ${report.createdAt} · ${report.included.length} 条已计入记录 · ${report.issues.length} 条异常`
      : `Prepared ${report.createdAt} · ${report.included.length} included figures · ${report.issues.length} exceptions`,
    '',
    { color: '59665F' },
  ));

  parts.push(paragraph(zh ? '合计' : 'Totals', 'Heading1'));
  const totalRows = report.totals.map((total) => [
    total.label,
    formatMoney(total.amountCents),
    String(total.entryCount),
  ]);
  parts.push(table(
    [zh ? '币种' : 'Currency', zh ? '合计金额' : 'Total', zh ? '记录数' : 'Figures'],
    totalRows.length ? totalRows : [[zh ? '(无)' : '(none)', '0.00', '0']],
    [2400, 2400, 1600],
  ));

  parts.push(paragraph(zh ? '文件覆盖率' : 'Coverage by file', 'Heading1'));
  const coverageRows = report.coverage.map((entry) => [
    entry.filename,
    String(entry.totalRows),
    String(entry.includedRows),
    String(entry.duplicateRows),
    String(entry.conflictRows),
    String(entry.rejectedRows),
    percent(entry.coverage),
  ]);
  parts.push(table(
    [
      zh ? '文件' : 'File',
      zh ? '行数' : 'Rows',
      zh ? '计入' : 'Included',
      zh ? '重复' : 'Duplicates',
      zh ? '冲突' : 'Conflicts',
      zh ? '已排除' : 'Rejected',
      zh ? '覆盖率' : 'Coverage',
    ],
    coverageRows.length ? coverageRows : [[zh ? '(无)' : '(none)', '0', '0', '0', '0', '0', '0%']],
    [2600, 900, 1100, 1200, 1000, 1100, 1200],
  ));

  parts.push(paragraph(zh ? '已计入记录' : 'Included figures', 'Heading1'));
  const shownEntries = report.included.slice(0, BRIEF_MAX_ROWS);
  const entryRows = shownEntries.map((entry) => [
    entry.id,
    entry.date ?? '',
    entry.kind,
    formatMoney(entry.amountCents),
    entry.currency || (zh ? '(未注明)' : '(unspecified)'),
    entry.description,
    entry.reference,
  ]);
  parts.push(table(
    [
      zh ? '编号' : 'ID',
      zh ? '日期' : 'Date',
      zh ? '类型' : 'Type',
      zh ? '金额' : 'Amount',
      zh ? '币种' : 'Currency',
      zh ? '摘要' : 'Description',
      zh ? '来源' : 'Source',
    ],
    entryRows.length ? entryRows : [[zh ? '(无)' : '(none)', '', '', '0.00', '', '', '']],
    [1200, 1100, 900, 1100, 1000, 2200, 2600],
  ));
  if (report.included.length > shownEntries.length) {
    parts.push(paragraph(
      zh
        ? `仅显示前 ${shownEntries.length} 条，其余 ${report.included.length - shownEntries.length} 条见工作簿。`
        : `Only the first ${shownEntries.length} of ${report.included.length} figures are shown; the workbook holds the rest.`,
      '',
      { italic: true, color: '59665F' },
    ));
  }

  parts.push(paragraph(zh ? '来源' : 'Sources', 'Heading1'));
  const shownSources = report.sources.slice(0, BRIEF_MAX_ROWS);
  const sourceRows = shownSources.map((source) => [
    source.id,
    source.source.filename,
    source.reference,
    source.note ?? '',
  ]);
  parts.push(table(
    [zh ? '来源编号' : 'Source', zh ? '文件' : 'File', zh ? '位置' : 'Location', zh ? '备注' : 'Note'],
    sourceRows.length ? sourceRows : [[zh ? '(无)' : '(none)', '', '', '']],
    [1200, 2400, 3400, 3100],
  ));
  if (report.sources.length > shownSources.length) {
    parts.push(paragraph(
      zh
        ? `仅显示前 ${shownSources.length} 条来源，其余 ${report.sources.length - shownSources.length} 条见工作簿。`
        : `Only the first ${shownSources.length} of ${report.sources.length} sources are shown; the workbook holds the rest.`,
      '',
      { italic: true, color: '59665F' },
    ));
  }

  parts.push(paragraph(zh ? '异常' : 'Exceptions', 'Heading1'));
  const shownIssues = report.issues.slice(0, BRIEF_MAX_ROWS);
  const issueRows = shownIssues.map((issue) => [
    issue.severity,
    issue.code,
    issue.message,
    issue.source ? describeIssueSource(issue.source) : '',
  ]);
  parts.push(table(
    [zh ? '级别' : 'Severity', zh ? '代码' : 'Code', zh ? '说明' : 'Message', zh ? '位置' : 'Location'],
    issueRows.length ? issueRows : [[zh ? '(无)' : '(none)', '', '', '']],
    [1100, 2200, 4600, 2200],
  ));
  if (report.issues.length > shownIssues.length) {
    parts.push(paragraph(
      zh
        ? `仅显示前 ${shownIssues.length} 条异常，其余 ${report.issues.length - shownIssues.length} 条见工作簿。`
        : `Only the first ${shownIssues.length} of ${report.issues.length} exceptions are shown; the workbook holds the rest.`,
      '',
      { italic: true, color: '59665F' },
    ));
  }

  const title = zh ? `${report.title} 摘要` : `${report.title} summary`;
  const baseDocument = await makeArticleWord({ title, body: '', sources: [] }, lang);
  const zip = await JSZip.loadAsync(baseDocument);
  zip.file('word/document.xml', documentXml(parts.join('')));
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

function describeIssueSource(source: { filename: string; sheet?: string; row?: number; page?: number; paragraph?: number }): string {
  const parts: string[] = [source.filename];
  if (source.sheet) parts.push(`sheet ${source.sheet}`);
  if (source.row !== undefined) parts.push(`row ${source.row}`);
  if (source.page !== undefined) parts.push(`page ${source.page}`);
  if (source.paragraph !== undefined) parts.push(`paragraph ${source.paragraph}`);
  return parts.join(' · ');
}
