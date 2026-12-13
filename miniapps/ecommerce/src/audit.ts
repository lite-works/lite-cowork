import type { Evidence, Facts, Field, Issue, Listing, Locale } from "./types";

const factFields = [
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
type FactField = (typeof factFields)[number];

/** Turn supplied facts into stable, inert evidence records. Source notes are split by line. */
export function evidence(facts: Facts, _lang: Locale): Evidence[] {
  const result: Evidence[] = [];
  const names: Record<Locale, Record<FactField | "sourceLine", string>> = {
    en: {
      sku: "SKU",
      name: "Product name",
      brand: "Brand",
      category: "Category",
      specs: "Specifications",
      material: "Material",
      packaging: "Packaging",
      price: "Price",
      source: "Source",
      sourceLine: "Source",
    },
    "zh-CN": {
      sku: "SKU",
      name: "商品名称",
      brand: "品牌",
      category: "类别",
      specs: "规格",
      material: "材质",
      packaging: "包装",
      price: "价格",
      source: "来源",
      sourceLine: "来源",
    },
  };
  for (const field of factFields) {
    const value = String(facts[field] ?? "").trim();
    if (!value) continue;
    if (field === "source") {
      value
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .forEach((line, index) => {
          result.push({
            id: `source-${index + 1}`,
            label: `${names[_lang].sourceLine} ${index + 1}`,
            text: line,
          });
        });
    } else {
      result.push({ id: field, label: names[_lang][field], text: value });
    }
  }
  return result;
}

type MeasureKind = "volume" | "mass" | "length" | "count" | "price";
type Measure = { kind: MeasureKind; value: number; unit: string; raw: string };

function parseNumber(value: string): number {
  if (value.includes(".")) return Number(value.replace(/,/g, ""));
  return /,\d{3}$/.test(value) ? Number(value.replace(",", "")) : Number(value.replace(",", "."));
}

const unitPattern =
  "(?:millilit(?:er|re)s?|ml|毫升|升|lit(?:er|re)s?|l|毫克|mg|克|g|公斤|千克|kg|毫米|mm|厘米|cm|米|m|个|件|片|只|套|pcs?|pieces?|count)";
// Do not use \b here: JavaScript's word boundary is ASCII-centric and misses CJK unit names.
const measurePattern = new RegExp(`(\\d+(?:[,.]\\d+)?)\\s*(${unitPattern})(?![a-z])`, "giu");
const pricePattern =
  /(?:\$|￥|¥|\b(?:CAD|USD|CNY|RMB)\s*)(\d+(?:[,.]\d{1,2})?)(?:\s*(?:CAD|USD|CNY|RMB))?/giu;
const packPattern =
  /(?:\bpack\s+of\s+|\bset\s+of\s+|\b)(\d+)\s*[- ]?pack\b|\b(?:pack|set)\s+of\s+(\d+)\b|(\d+)\s*(?:件装|个装)/giu;

function normalized(kind: MeasureKind, value: number, unit: string): number {
  const u = unit.toLowerCase();
  if (kind === "volume") return /^(?:l|升|lit)/i.test(u) ? value * 1000 : value;
  if (kind === "mass")
    return /^(?:mg|毫克)$/i.test(u) ? value / 1000 : /^(?:kg|公斤|千克)/i.test(u) ? value * 1000 : value;
  if (kind === "length")
    return /^(?:m|米)$/i.test(u) ? value * 100 : /^(?:mm|毫米)$/i.test(u) ? value / 10 : value;
  return value;
}

function extract(text: string): Measure[] {
  const measures: Measure[] = [];
  for (const match of text.matchAll(measurePattern)) {
    const raw = match[0];
    const unit = match[2];
    const u = unit.toLowerCase();
    const kind: MeasureKind | undefined = /^(?:ml|毫升|millilit|l|升|lit)/i.test(u)
      ? "volume"
      : /^(?:mg|毫克|g|克|kg|公斤|千克)$/i.test(u)
        ? "mass"
        : /^(?:mm|毫米|cm|厘米|m|米)$/i.test(u)
          ? "length"
          : /^(?:个|件|片|只|套|pcs?|pieces?|count)$/i.test(u)
            ? "count"
            : undefined;
    if (!kind) continue;
    const value = parseNumber(match[1]);
    measures.push({ kind, value: normalized(kind, value, unit), unit, raw });
  }
  for (const match of text.matchAll(pricePattern)) {
    const value = parseNumber(match[1]);
    const unit = match[0].toUpperCase().match(/CAD|USD|CNY|RMB|￥|¥/)?.[0] ?? "$";
    measures.push({ kind: "price", value, unit: /^(RMB|￥|¥)$/.test(unit) ? "CNY" : unit, raw: match[0] });
  }
  for (const match of text.matchAll(packPattern)) {
    const value = Number(match[1] ?? match[2] ?? match[3]);
    measures.push({ kind: "count", value, unit: "pack", raw: match[0] });
  }
  return measures;
}

function matches(a: Measure, b: Measure) {
  return a.kind === b.kind && (a.kind !== "price" || a.unit === b.unit) && Math.abs(a.value - b.value) < 1e-8;
}

export function supportsNumbers(text: string, source: string) {
  const provided = extract(source);
  return extract(text).every((claim) => provided.some((value) => matches(value, claim)));
}

const texts = {
  en: {
    missing: (name: string) => `Add ${name} before approval.`,
    unknown: (measure: string) => `The number “${measure}” has no matching support in the supplied facts.`,
    conflict: (measure: string) => `The number “${measure}” conflicts with the supplied facts.`,
  },
  "zh-CN": {
    missing: (name: string) => `审批前请补充${name}。`,
    unknown: (measure: string) => `数字“${measure}”在已提供的事实中没有对应依据。`,
    conflict: (measure: string) => `数字“${measure}”与已提供的事实冲突。`,
  },
} as const;

const fieldNames: Record<Locale, Record<Field | "facts", string>> = {
  en: { title: "title", bullets: "bullets", description: "description", facts: "required product facts" },
  "zh-CN": { title: "标题", bullets: "要点", description: "描述", facts: "必填商品事实" },
};

/** Deterministic local checks only. All user supplied strings are treated as plain data. */
export function audit(facts: Facts, listing: Listing, lang: Locale): Issue[] {
  const issues: Issue[] = [];
  const langText = texts[lang];
  const addMissing = (id: string, name: string) =>
    issues.push({
      id,
      field: "facts",
      kind: "missing",
      blocking: true,
      message: langText.missing(name),
      quote: "",
    });

  if (!facts.sku.trim()) addMissing("missing-sku", "SKU");
  if (!facts.name.trim()) addMissing("missing-name", lang === "en" ? "product name" : "商品名称");
  if (!facts.source.trim() && !facts.specs.trim())
    addMissing("missing-source-or-specs", fieldNames[lang].facts);
  for (const field of ["title", "bullets", "description"] as const) {
    if (!listing[field].trim())
      issues.push({
        id: `missing-${field}`,
        field,
        kind: "missing",
        blocking: true,
        message: langText.missing(fieldNames[lang][field]),
        quote: "",
      });
  }

  const factText = factFields.map((field) => String(facts[field] ?? "")).join("\n");
  const supported = extract(factText);
  const structured = extract([facts.specs, facts.price, facts.packaging].join("\n"));
  const evidenceItems = evidence(facts, lang);
  const evidenceFor = (raw: string) => {
    const normalizedRaw = raw.toLocaleLowerCase();
    return evidenceItems.find((item) => item.text.toLocaleLowerCase().includes(normalizedRaw))?.id;
  };
  for (const field of ["title", "bullets", "description"] as const) {
    const value = listing[field];
    for (const [quote] of value.matchAll(
      /\b(?:guaranteed|waterproof|FDA approved|best in the world|lifetime warranty)\b|#1\b|100\s*%|防水|全球第一|终身保修|绝对保证/giu,
    )) {
      if (!factText.toLowerCase().includes(quote.toLowerCase()))
        issues.push({
          id: field + "-unsupported-" + quote,
          field,
          kind: "unknown",
          blocking: true,
          quote,
          message:
            lang === "en"
              ? `“${quote}” needs supporting evidence or removal.`
              : `“${quote}”缺少依据，请补充资料或删去该说法。`,
        });
    }
    for (const claim of extract(value)) {
      const primary = structured.filter((item) => item.kind === claim.kind);
      const comparable = primary.length ? primary : supported.filter((item) => item.kind === claim.kind);
      const match = comparable.find((item) => matches(item, claim));
      if (match) continue;
      const alternatives = [
        ...new Map(
          comparable.map((item) => [item.kind === "price" ? item.unit + item.value : item.value, item]),
        ).values(),
      ];
      const conflict = alternatives.length > 0;
      const replacement = conflict && alternatives.length === 1 ? alternatives[0].raw : undefined;
      const evId = replacement ? evidenceFor(replacement) : undefined;
      issues.push({
        id: `${field}-${claim.kind}-${claim.raw.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-")}`,
        field,
        kind: conflict ? "conflict" : "unknown",
        blocking: true,
        message: (conflict ? langText.conflict : langText.unknown)(claim.raw),
        quote: claim.raw,
        ...(evId ? { evidenceId: evId } : {}),
        ...(replacement ? { replacement } : {}),
      });
    }
  }
  if (!supported.some((item) => item.kind === "length")) {
    issues.push({
      id: "missing-dimensions",
      field: "facts",
      kind: "missing",
      blocking: false,
      message: lang === "en" ? "Product dimensions are not provided." : "尚未提供商品尺寸。",
      quote: "",
    });
  }
  return issues;
}
