import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';
import { makeArticleWord, makeWord } from './src/word.ts';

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

const articleInput = {
  title: '标题 & <reviewed>',
  body: '第一段 & <正文>\ncontinued line\n\nSecond paragraph with "quotes" and > sign.',
  sources: ['https://example.test/?a=1&b=2', '来源二 <参考>'],
};
const articleBytes = await makeArticleWord(articleInput, 'zh');
const articleZip = await JSZip.loadAsync(articleBytes);
const articleXml = await articleZip.file('word/document.xml').async('string');
const coreXml = await articleZip.file('docProps/core.xml').async('string');
const appXml = await articleZip.file('docProps/app.xml').async('string');
assert.match(coreXml, /<dc:creator>Lite Cowork<\/dc:creator>/);
assert.match(coreXml, /<cp:lastModifiedBy>Lite Cowork<\/cp:lastModifiedBy>/);
assert.match(appXml, /<Application>Lite Cowork<\/Application>/);
assert.match(articleXml, /标题 &amp; &lt;reviewed&gt;/);
assert.match(articleXml, /第一段 &amp; &lt;正文&gt;/);
assert.match(articleXml, /continued line/);
assert.match(articleXml, /Second paragraph with &quot;quotes&quot; and &gt; sign\./);
assert.match(articleXml, /来源/);
assert.match(articleXml, /1\. https:\/\/example\.test\/\?a=1&amp;b=2/);
assert.match(articleXml, /2\. 来源二 &lt;参考&gt;/);
assert.match(coreXml, /<dc:title>标题 &amp; &lt;reviewed&gt;<\/dc:title>/);
const articleFixturePath = join(tmpdir(), 'lile-article-word-test.docx');
await writeFile(articleFixturePath, articleBytes);
console.log(`ARTICLE_FIXTURE=${articleFixturePath}`);
console.log(`PASS: blank (${blank.byteLength} bytes), bilingual memo (${memo.byteLength} bytes), order with ${report.rows.length} rows (${orderBytes.byteLength} bytes), article (${articleBytes.byteLength} bytes)`);
