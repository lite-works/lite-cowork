import type { ReportScanFile } from "./api";
import type { ReportModel } from "./core";

export type FileOutcome = { path: string; state: "read" | "skipped" | "failed"; detail?: string };

export function outcomesFor(files: ReportScanFile[], model: ReportModel): FileOutcome[] {
  if (!model.complete) {
    return files.map((file) => ({
      path: file.path,
      state: file.issue !== undefined ? "failed" : "skipped",
      detail: file.issue || "not reviewed because the report is incomplete",
    }));
  }

  return files.map((file) => {
    if (file.issue !== undefined) {
      return { path: file.path, state: "failed", detail: file.issue || "The scanner could not read this file." };
    }
    const fileLevelFailure = model.issues.find((issue) =>
      issue.severity === "error" && issue.source?.filename === file.path &&
      issue.source.sheet === undefined && issue.source.row === undefined &&
      issue.source.page === undefined && issue.source.paragraph === undefined,
    );
    if (fileLevelFailure) return { path: file.path, state: "failed", detail: fileLevelFailure.message };
    const coverage = model.coverage.find((item) => item.filename === file.path);
    if (coverage) return { path: file.path, state: "read", detail: String(coverage.totalRows) + " rows" };
    const issues = model.issues.filter((issue) => issue.source?.filename === file.path);
    if (issues.some((issue) => issue.severity === "error")) {
      return { path: file.path, state: "failed", detail: issues[0]?.message ?? issues[0]?.code };
    }
    if (issues.length) return { path: file.path, state: "skipped", detail: issues[0]?.message ?? issues[0]?.code };
    return { path: file.path, state: "skipped", detail: "not reviewed" };
  });
}
