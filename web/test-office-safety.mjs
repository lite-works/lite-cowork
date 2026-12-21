import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { inspectOffice } from './src/viewers/officeSafety.ts';

async function packageBytes(extra = {}, kind = 'docx') {
  const zip = new JSZip();
  const main = kind === 'docx' ? 'word/document.xml' : kind === 'pptx' ? 'ppt/presentation.xml' : 'xl/workbook.xml';
  zip.file(main, '<root/>');
  zip.file('[Content_Types].xml', '<Types/>');
  for (const [name, value] of Object.entries(extra)) zip.file(name, value);
  // A normal embedded image and embedded document remain acceptable.
  zip.file('word/media/photo.png', new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
  zip.file('word/embeddings/attachment.docx', new Uint8Array([1, 2, 3]));
  return new Uint8Array(await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }));
}

const good = await packageBytes();
for (const [protection, expected] of [['<workbookProtection/>', 'editable'], ['<workbookProtection lockStructure="1"/>', 'protected']]) {
  const workbook = await packageBytes({ 'xl/workbook.xml': '<workbook>' + protection + '</workbook>' }, 'xlsx');
  assert.equal(await inspectOffice(workbook, 'xlsx'), expected);
}
assert.equal(await inspectOffice(good, 'docx'), 'editable');
assert.equal(await inspectOffice(await packageBytes({}, 'pptx'), 'pptx'), 'editable');
assert.equal(await inspectOffice(await packageBytes({}, 'xlsx'), 'xlsx'), 'editable');

assert.equal(await inspectOffice(new Uint8Array([1, 2, 3]), 'docx'), 'invalid');
assert.equal(await inspectOffice(new Uint8Array(32 * 1024 * 1024 + 1), 'docx'), 'oversized');
assert.equal(await inspectOffice(await packageBytes({ 'word/vbaProject.bin': 'macro' }), 'docx'), 'protected');
assert.equal(await inspectOffice(await packageBytes({ '_xmlsignatures/sig1.xml': '<Signature/>' }), 'docx'), 'protected');
assert.equal(await inspectOffice(await packageBytes({ 'word/settings.xml': '<w:settings><w:documentProtection/></w:settings>' }), 'docx'), 'protected');
assert.equal(await inspectOffice(await packageBytes({ 'word/_rels/document.xml.rels': '<Relationships><Relationship TargetMode="External" Target="https://example.test/"/></Relationships>' }), 'docx'), 'unsupported');
assert.equal(await inspectOffice(await packageBytes({ '../outside.xml': '<x/>' }), 'docx'), 'unsupported');
assert.equal(await inspectOffice(await packageBytes({ 'word/evil.xml': '<!DOCTYPE x [<!ENTITY a "b">]><x>&a;</x>' }), 'docx'), 'unsupported');

// A false uncompressed-size field must be rejected before callers hand bytes to JSZip.
const forged = good.slice();
const view = new DataView(forged.buffer, forged.byteOffset, forged.byteLength);
let central = -1;
for (let p = 0; p < forged.length - 46; p++) {
  if (view.getUint32(p, true) === 0x02014b50 && new TextDecoder().decode(forged.subarray(p + 46, p + 46 + view.getUint16(p + 28, true))) === 'word/document.xml') { central = p; break; }
}
assert.notEqual(central, -1);
view.setUint32(central + 24, view.getUint32(central + 24, true) + 1, true);
assert.equal(await inspectOffice(forged, 'docx'), 'invalid');

console.log('PASS: Office ZIP safety preflight editable, protected, external, malformed and size-bound cases');
