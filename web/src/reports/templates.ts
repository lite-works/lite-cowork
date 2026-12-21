/**
 * Named local task templates for the weekly report.
 *
 * A template stores only the settings of a report run: the folder to read,
 * the output conventions and the rules to follow. It never stores file
 * contents, scan results or an approval to write anything.
 *
 * Templates live in this browser's local storage, so they stay on this
 * machine and are never uploaded.
 */
export interface ReportTemplate {
  id: string;
  /** Name the user gave the template. */
  name: string;
  /** Registered folder the template reads from. */
  workspaceId: string;
  /** Absolute path of that folder, kept so a repeat does not depend on id order. */
  workspacePath: string;
  /** Output conventions and instructions for the run. */
  instructions: string;
  /** Rules the review must follow. */
  rules: string;
  /** ISO stamp of when the template was saved. */
  createdAt: string;
}

const STORAGE_KEY = "lite-cowork-report-templates";

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Read the saved templates, ignoring anything unreadable. */
export function loadTemplates(): ReportTemplate[] {
  const store = storage();
  if (!store) return [];
  try {
    const raw = store.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is ReportTemplate =>
        !!item && typeof item.id === "string" && typeof item.name === "string",
    );
  } catch {
    return [];
  }
}

function persist(templates: ReportTemplate[]): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(STORAGE_KEY, JSON.stringify(templates));
  } catch {
    /* A full or blocked store must not break the run. */
  }
}

/** Save a new named template and return it. */
export function saveTemplate(
  input: Omit<ReportTemplate, "id" | "createdAt">,
): ReportTemplate {
  const template: ReportTemplate = {
    ...input,
    id: `tpl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    createdAt: new Date().toISOString(),
  };
  persist([...loadTemplates().filter((item) => item.name !== template.name), template]);
  return template;
}

/** Remove a saved template by id. */
export function removeTemplate(id: string): void {
  persist(loadTemplates().filter((item) => item.id !== id));
}
