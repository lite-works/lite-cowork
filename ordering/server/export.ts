import { type Evidence, type Decision } from "../src/domain.js";
export function csvCell(value: unknown) {
  let s = String(value ?? "");
  if (/^[\s\uFEFF]*[=+@-]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}
export function exportCsv(
  rows: Evidence[],
  decisions: Record<string, Decision>,
) {
  const data: unknown[][] = [
    [
      "Store",
      "List",
      "Product ID",
      "Product",
      "Action",
      "Cases",
      "Donor store",
      "Note",
      "Suggested cases",
      "Evidence ID",
      "Review status",
    ],
  ];
  for (const r of rows) {
    const d = decisions[r.id];
    if (d)
      data.push([
        r.store,
        r.list,
        r.sku,
        r.name,
        d.action,
        d.cases,
        d.donor,
        d.note,
        r.cases,
        r.id,
        "Human-reviewed draft; no supplier submission",
      ]);
  }
  return "\uFEFF" + data.map((row) => row.map(csvCell).join(",")).join("\r\n");
}
