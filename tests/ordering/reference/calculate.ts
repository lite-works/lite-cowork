import { importFiles } from "../../../../liquor-ordering-poc/server/import.ts";
import { calculate } from "../../../../liquor-ordering-poc/server/rules.ts";
import { defaults } from "../../../../liquor-ordering-poc/src/domain.ts";

// Kept under tests only. This executes the pinned original importer and rules
// against the exact payload sent to the installed Cellar API.
const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
const input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
  files: { name: string; kind: "reorder" | "reference" | "current" | "future"; content: string }[];
  store: string;
  date: string;
};
const dataset = await importFiles(input.files);
const rows = calculate(dataset, input.store, defaults, input.date);
const comparable = rows
  .map((row) => ({
    id: row.id,
    sku: row.sku,
    list: row.list,
    action: row.action,
    cases: row.cases,
    donors: row.donors.map((donor) => ({ store: donor.store, cases: donor.cases, available: donor.available, reserve: donor.reserve })),
  }));
process.stdout.write(JSON.stringify({ count: comparable.length, rows: comparable }));
