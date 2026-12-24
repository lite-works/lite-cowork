import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('.', import.meta.url));
const sourceDir = resolve(web, 'node_modules/pdfjs-dist/cmaps');
const distDir = resolve(web, 'dist/cmaps');
const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const sourceFiles = readdirSync(sourceDir).sort();
const distFiles = readdirSync(distDir).sort();

assert.deepEqual(distFiles, sourceFiles, 'the production bundle must include every PDF.js CMap resource and its license');
for (const name of sourceFiles) {
  assert.equal(hash(resolve(distDir, name)), hash(resolve(sourceDir, name)), `${name} must be copied byte-for-byte`);
}
assert(sourceFiles.includes('LICENSE'), 'the PDF.js CMap license must ship beside the copied resources');
assert(sourceFiles.includes('UniGB-UCS2-H.bcmap'), 'the Simplified Chinese horizontal CMap must be packaged');
assert(sourceFiles.includes('UniGB-UCS2-V.bcmap'), 'the Simplified Chinese vertical CMap must be packaged');

const viewer = readFileSync(resolve(web, 'src/viewers/PDFViewer.tsx'), 'utf8');
const editor = readFileSync(resolve(web, 'src/viewers/PdfEditor.tsx'), 'utf8');
const reportPreview = readFileSync(resolve(web, 'src/ReportFiles.tsx'), 'utf8');
const reportInputs = readFileSync(resolve(web, 'src/reports/inputs.ts'), 'utf8');
assert.match(viewer, /getDocument\(withLocalPdfCMaps\(/, 'PDF preview must load local CMaps');
assert.match(editor, /getDocument\(withLocalPdfCMaps\(/, 'PDF editor must load local CMaps');
assert.match(reportPreview, /getDocument\(pdfjsConfig\.withLocalPdfCMaps\(/, 'report PDF preview must load local CMaps');
assert.match(reportInputs, /cMapUrl: `\$\{import\.meta\.env\.BASE_URL\}cmaps\//, 'report input PDF parsing must load local CMaps');

const index = readFileSync(resolve(web, 'dist/index.html'), 'utf8');
assert.doesNotMatch(index, /pdfjsConfig-[\w-]+\.js/, 'CMap configuration must not be added to first-screen JavaScript');
console.log(`PASS: ${sourceFiles.length} local CMap assets match pdfjs-dist; all four PDF.js readers use them; first-screen HTML does not preload CMap code.`);
