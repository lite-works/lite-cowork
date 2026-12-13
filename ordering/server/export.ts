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
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const report of reviewedReportRows("", rows, decisions)) {
    const original = byId.get(report.evidenceId)!;
    data.push([report.store, original.list, report.sku, report.name, report.action, report.cases, report.donor, report.note, report.suggestedCases, report.evidenceId, "Human-reviewed draft; no supplier submission"]);
  }
  return "\uFEFF" + data.map((row) => row.map(csvCell).join(",")).join("\r\n");
}

export interface ReviewedReportRow {
  store: string;
  sku: string;
  name: string;
  action: string;
  cases: number;
  donor: string;
  note: string;
  suggestedAction: string;
  suggestedCases: number | null;
  evidenceId: string;
}

export function reviewedReportRows(
  store: string,
  rows: Evidence[],
  decisions: Record<string, Decision>,
): ReviewedReportRow[] {
  return rows.filter((row) => (!store || row.store === store) && decisions[row.id]).map((row) => {
    const decision = decisions[row.id];
    return {
      store: row.store, sku: row.sku, name: row.name,
      action: decision.action, cases: decision.cases,
      donor: decision.donor, note: decision.note,
      suggestedAction: row.action, suggestedCases: row.cases,
      evidenceId: row.id,
    };
  });
}
