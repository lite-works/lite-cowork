import { audit, evidence, supportsNumbers } from "./audit";
import { fields, type Field, type Locale, type RecordData, type Listing } from "./types";
import type { Status } from "./catalog";

export function claims(listing: Listing) {
  return fields.flatMap((field) =>
    listing[field]
      .split(/\n+|(?<=[。！？])|(?<=[.!?])\s+/u)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((text, index) => ({ id: field + "-" + index, field, text })),
  );
}
export function verified(data: RecordData) {
  const sources = evidence(data.facts, data.language);
  return claims(data.listing).every((c) =>
    sources.some((s) => s.id === data.review.links[c.id] && supportsNumbers(c.text, s.text)),
  );
}
export function approvable(data: RecordData) {
  return (
    !audit(data.facts, data.listing, data.language).some((i) => i.blocking) &&
    data.review.suggestions.length === 0 &&
    verified(data)
  );
}
export function status(data: RecordData): Status {
  if (audit(data.facts, data.listing, data.language).some((i) => i.blocking)) return "incomplete";
  return data.review.approvedAt && approvable(data) ? "approved" : "pending";
}
export function invalidate(data: RecordData, field?: Field) {
  delete data.review.approvedAt;
  if (!field) {
    data.review.links = {};
    data.review.suggestions = [];
    return;
  }
  for (const id of Object.keys(data.review.links))
    if (id.startsWith(field + "-")) delete data.review.links[id];
  data.review.suggestions = data.review.suggestions.filter((s) => s.field !== field);
}
export function copy(data: RecordData, field?: Field) {
  if (status(data) !== "approved") throw new Error("Approval required");
  return field ? data.listing[field] : fields.map((f) => data.listing[f]).join("\n\n");
}
export function citations(data: RecordData, lang: Locale) {
  const sources = evidence(data.facts, lang);
  return claims(data.listing).map((claim) => {
    const s = sources.find((s) => s.id === data.review.links[claim.id]);
    return claim.text + "\n" + (s ? s.label + " · " + s.text : "—");
  });
}
export function report(data: RecordData, lang: Locale) {
  const zh = lang === "zh-CN";
  const actions = zh
    ? { apply: "已采用", reject: "已拒绝", edit: "编辑后采用", correct: "更正规格" }
    : { apply: "Applied", reject: "Rejected", edit: "Edited", correct: "Corrected" };
  const decisions = data.review.decisions.map((d) =>
    [
      actions[d.action] + " · " + d.at,
      d.suggestion.before + " → " + d.suggestion.after,
      d.suggestion.quote,
      d.action === "edit" ? d.result : "",
    ]
      .filter(Boolean)
      .join("\n"),
  );
  return {
    title: (zh ? "上架审核 · " : "Listing review · ") + data.facts.name,
    body: [
      copy(data),
      "SKU " + data.facts.sku + " · v" + data.revision + " · " + data.review.approvedAt,
      ...(decisions.length ? [zh ? "处理记录" : "Decisions", ...decisions] : []),
      zh ? "人工审核通过" : "Approved by reviewer",
    ].join("\n\n"),
    sources: citations(data, lang),
  };
}
