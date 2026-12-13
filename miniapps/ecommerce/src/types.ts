export type Locale = "en" | "zh-CN";
export const fields = ["title", "bullets", "description"] as const;
export type Field = (typeof fields)[number];
export type Listing = Record<Field, string>;
export const factKeys = [
  "sku",
  "name",
  "brand",
  "category",
  "specs",
  "material",
  "packaging",
  "price",
  "source",
] as const;
export type Facts = Record<(typeof factKeys)[number], string>;
export type Evidence = { id: string; label: string; text: string };
export type Issue = {
  id: string;
  field: Field | "facts";
  kind: "conflict" | "missing" | "unknown";
  blocking: boolean;
  message: string;
  quote: string;
  evidenceId?: string;
  replacement?: string;
};
export type Suggestion = {
  field: Field;
  before: string;
  after: string;
  edited?: string;
  reason: string;
  evidenceId: string;
  quote: string;
};
export type Product = { facts: Facts; listing: Listing; language: Locale };
export type Decision = {
  at: string;
  action: "apply" | "reject" | "edit" | "correct";
  suggestion: Suggestion;
  result: string;
};
export type Review = {
  links: Record<string, string>;
  decisions: Decision[];
  suggestions: Suggestion[];
  approvedAt?: string;
};
export type RecordData = Product & { id: string; revision: number; updatedAt: string; review: Review };
