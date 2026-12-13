import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { makeWord } from './src/word.ts';

const blank = await makeWord('blank', 'en');
const memo = await makeWord('memo', 'zh');
assert.ok(blank instanceof Uint8Array);

const zip = await JSZip.loadAsync(blank);
assert.ok(zip.file('word/document.xml'));
assert.ok(zip.file('word/styles.xml'));
const blankXml = await zip.file('word/document.xml').async('string');
assert.equal(blankXml.replace(/<[^>]*>/g, '').trim(), '');
assert.match(blankXml, /<w:pStyle w:val="Title"\/>/);

const memoZip = await JSZip.loadAsync(memo);
const memoXml = await memoZip.file('word/document.xml').async('string');
assert.match(memoXml, /备忘录/);
assert.ok(memoXml.includes('建议 / 决定'));

const report = {
  store: 'North & Main <Store>',
  date: '2026-12-12',
  rows: Array.from({ length: 1500 }, (_, i) => ({
    sku: `SKU-${i}`, name: `Item ${i} & <special>`, action: 'Review', cases: i + 1,
    donor: 'Community', note: `Editable note ${i}`, suggestedAction: 'Check stock',
    suggestedCases: i ? i : null, evidenceId: `proof-${i}`,
  })),
};
const orderBytes = await makeWord('order', 'en', report);
const orderZip = await JSZip.loadAsync(orderBytes);
const orderXml = await orderZip.file('word/document.xml').async('string');
assert.match(orderXml, /North &amp; Main &lt;Store&gt;/);
assert.match(orderXml, /DRAFT · For internal review only\. Do not submit to a supplier\./);
assert.match(orderXml, /Editable note 1499/);
assert.match(orderXml, /proof-1499/);
assert.equal((orderXml.match(/<w:tr>/g) || []).length, 1501);
assert.ok(orderBytes.byteLength > 0);
console.log(`PASS: blank (${blank.byteLength} bytes), bilingual memo (${memo.byteLength} bytes), order with ${report.rows.length} rows (${orderBytes.byteLength} bytes)`);
