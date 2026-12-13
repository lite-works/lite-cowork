import JSZip from 'jszip';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const DOC_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function xml(value: unknown): string {
  const source = String(value ?? '');
  let valid = '';
  for (const char of source) {
    const point = char.codePointAt(0)!;
    if (point === 0x9 || point === 0xa || point === 0xd ||
      (point >= 0x20 && point <= 0xd7ff) ||
      (point >= 0xe000 && point <= 0xfffd) ||
      (point >= 0x10000 && point <= 0x10ffff)) valid += char;
  }
  return valid.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function run(text: unknown, options: { bold?: boolean; color?: string; size?: number; italic?: boolean } = {}) {
  const properties = [
    options.bold ? '<w:b/>' : '',
    options.italic ? '<w:i/>' : '',
    options.color ? `<w:color w:val="${options.color}"/>` : '',
    options.size ? `<w:sz w:val="${options.size}"/><w:szCs w:val="${options.size}"/>` : '',
  ].join('');
  const content = xml(text).replace(/\r\n|\r|\n/g, '</w:t><w:br/><w:t>');
  return `<w:r>${properties ? `<w:rPr>${properties}</w:rPr>` : ''}<w:t xml:space="preserve">${content}</w:t></w:r>`;
}

function paragraph(text: unknown, style = '', options: Parameters<typeof run>[1] = {}) {
  return `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}${run(text, options)}</w:p>`;
}

function labelValue(label: string, value: unknown) {
  return `<w:p>${run(label, { bold: true, color: '43564F' })}${run(` ${value ?? ''}`)}</w:p>`;
}

function blank() {
  // Empty runs keep the document blank while giving the editor editable fields.
  return paragraph('', 'Title') + paragraph('') + paragraph('');
}

function memo(lang: 'zh' | 'en') {
  const zh = lang === 'zh';
  return [
    paragraph(zh ? '备忘录' : 'Memorandum', 'Title'),
    labelValue(zh ? '致：' : 'To:', zh ? '[收件人]' : '[Recipient]'),
    labelValue(zh ? '发件人：' : 'From:', zh ? '[姓名 / 团队]' : '[Name / team]'),
    labelValue(zh ? '日期：' : 'Date:', zh ? '[日期]' : '[Date]'),
    labelValue(zh ? '主题：' : 'Subject:', zh ? '[简明主题]' : '[Concise subject]'),
    paragraph(zh ? '目的' : 'Purpose', 'Heading1'),
    paragraph(zh ? '[说明撰写本备忘录的原因。]' : '[Explain why you are writing this memo.]'),
    paragraph(zh ? '背景' : 'Background', 'Heading1'),
    paragraph(zh ? '[补充读者需要了解的情况。]' : '[Provide the context readers need.]'),
    paragraph(zh ? '建议 / 决定' : 'Recommendation / decision', 'Heading1'),
    paragraph(zh ? '[清楚写出建议、决定及其依据。]' : '[State the recommendation or decision and its rationale.]'),
    paragraph(zh ? '后续行动' : 'Next steps', 'Heading1'),
    paragraph(zh ? '[行动 · 负责人 · 截止日期]' : '[Action · owner · due date]'),
  ].join('');
}

function article(input: { title: string; body: string; sources?: string[] }, lang: 'zh' | 'en') {
  const zh = lang === 'zh';
  // Blank lines delimit Word paragraphs; single line breaks remain visible line breaks.
  const bodyParagraphs = input.body.split(/(?:\r\n|\r|\n){2}/).map((text) => paragraph(text));
  const sourceParagraphs = (input.sources ?? []).map((source, index) => paragraph(`${index + 1}. ${source}`));
  return [
    paragraph(input.title, 'Title'),
    ...bodyParagraphs,
    paragraph(zh ? '来源' : 'Sources', 'Heading1'),
    ...(sourceParagraphs.length ? sourceParagraphs : [paragraph(zh ? '未提供' : 'None provided')]),
  ].join('');
}

function stylesXml() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Aptos" w:hAnsi="Aptos" w:eastAsia="Microsoft YaHei"/><w:sz w:val="21"/><w:szCs w:val="21"/><w:color w:val="252C28"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="300" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="120" w:after="100"/></w:pPr><w:rPr><w:b/><w:sz w:val="36"/><w:szCs w:val="36"/><w:color w:val="253C33"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Subtitle"><w:name w:val="Subtitle"/><w:basedOn w:val="Normal"/><w:rPr><w:color w:val="59665F"/><w:sz w:val="21"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="260" w:after="90"/></w:pPr><w:rPr><w:b/><w:sz w:val="25"/><w:szCs w:val="25"/><w:color w:val="43564F"/></w:rPr></w:style></w:styles>`;
}

function documentXml(body: string) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W}" xmlns:r="${DOC_REL}"><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1080" w:right="1440" w:bottom="1080" w:left="1440" w:header="540" w:footer="540" w:gutter="0"/><w:cols w:space="720"/><w:docGrid w:linePitch="360"/></w:sectPr></w:body></w:document>`;
}

async function makePackage(body: string, title: string): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`);
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${DOC_REL}/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`);
  zip.file('word/document.xml', documentXml(body));
  zip.file('word/styles.xml', stylesXml());
  zip.file('word/settings.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:settings xmlns:w="${W}"><w:defaultTabStop w:val="720"/><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`);
  zip.file('word/_rels/document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${DOC_REL}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${DOC_REL}/settings" Target="settings.xml"/></Relationships>`);
  zip.file('docProps/core.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xml(title)}</dc:title><dc:creator>Lite Cowork</dc:creator><cp:lastModifiedBy>Lite Cowork</cp:lastModifiedBy></cp:coreProperties>`);
  zip.file('docProps/app.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Lite Cowork</Application></Properties>`);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

/** Create an editable DOCX using the browser app's existing JSZip dependency. */
export async function makeWord(kind: 'blank' | 'memo', lang: 'zh' | 'en'): Promise<Uint8Array> {
  const body = kind === 'blank' ? blank() : memo(lang);
  const title = kind === 'memo' ? 'Memorandum Template' : 'New Document';
  return makePackage(body, title);
}

/** Create a generic article DOCX containing the reviewed article and source references. */
export async function makeArticleWord(
  input: { title: string; body: string; sources?: string[] },
  lang: 'zh' | 'en',
): Promise<Uint8Array> {
  return makePackage(article(input, lang), input.title);
}
