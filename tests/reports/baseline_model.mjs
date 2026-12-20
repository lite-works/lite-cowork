// Dump the 35bcf7f baseline report model for one CSV file as JSON.
// Read only: the report engine is imported, never changed.
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { importCsv, buildReportModel } from '../../web/src/reports/core.ts';

const file = process.argv[2];
if (!file) {
  console.error('usage: node baseline_model.mjs <csv-file>');
  process.exit(2);
}
const text = await readFile(file, 'utf8');
const input = importCsv(text, basename(file));
const model = buildReportModel([input], { title: 'Report QA', createdAt: '2026-01-15T00:00:00.000Z' });
process.stdout.write(JSON.stringify(model, null, 2));
