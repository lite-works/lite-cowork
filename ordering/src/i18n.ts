import translations from "./translations.json";
export type Language = "en" | "zh-CN";
export const languageKey = "cellar.language";
export const locales: Record<Language, string> = {
  en: "en-CA",
  "zh-CN": "zh-CN",
};
const dictionary: Record<string, string> = translations;
Object.assign(dictionary, {
  "Store assortment snapshot": "门店商品目录快照",
  "snapshotDate": "目录快照日期",
  "coverageComplete": "覆盖完整",
  "brand": "品牌",
  "packageSize": "包装规格",
  "Assortment snapshots are point-in-time catalogs. Mark coverage complete only when every active SKU for that store and date is included; missing SKUs in incomplete snapshots remain unknown. These records support future launch analytics and do not change order quantities.": "商品目录快照记录某一时点的门店目录。只有当该门店该日期的全部在售商品都已包含时，才标记为完整覆盖；不完整快照中缺少的商品仍视为未知。这些记录用于后续新品分析，不会改变订货数量。",
  "Loaded assortment snapshot rows": "已加载商品目录快照行数",
  "Missing SKUs in incomplete snapshots remain unknown.": "不完整快照中缺少的商品仍视为未知。",
  "I verified this assortment snapshot's store, date, coverage and product identifiers.": "我已核对该商品目录快照的门店、日期、覆盖状态和商品编号。",
  "Assortment-aided cold-start transfer (diagnostic only)": "目录信息辅助的冷启动迁移预测（仅诊断）",
  "Assortment feature support": "目录特征覆盖量",
  "category metadata rows": "含品类元数据的记录数",
  "brand metadata rows": "含品牌元数据的记录数",
  "The assortment-aided model uses only the latest explicitly observed category and brand on or before each historical origin. Missing SKUs in incomplete snapshots remain unknown; absence is never used to choose training or scoring rows. Metadata-assisted results are diagnostic and do not establish launch accuracy or change orders.": "目录辅助模型仅使用各历史预测起点当日或之前最近一次明确记录的品类和品牌。不完整快照中缺少的商品仍视为未知；不会根据缺席情况筛选训练或评分行。元数据辅助结果仅用于诊断，不能证明新品预测准确度，也不会改变订货量。",
  "Assortment profiles describe point-in-time store catalogs and explicit completeness.": "目录配置文件描述某一时点的门店商品目录及明确的完整性声明。",
  "Every assortment row must explicitly declare complete coverage true/false.": "每条商品目录记录都必须明确声明覆盖是否完整（true/false）。",
  "Assortment coverageComplete must match across every row in a store snapshot.": "同一门店快照中的每条记录都必须使用相同的 coverageComplete 值。",
});
const englishForecastLabels: Record<string, string> = {
  "ETS-damped-a10-b05-g05-p80":
    "Damped seasonal ETS (fixed α=0.1, β=0.05, γ=0.05, φ=0.8)",
  "ETS-damped-a20-b10-g10-p90":
    "Damped seasonal ETS (fixed α=0.2, β=0.1, γ=0.1, φ=0.9)",
  "ETS-damped-a40-b20-g20-p95":
    "Damped seasonal ETS (fixed α=0.4, β=0.2, γ=0.2, φ=0.95)",
};
const fields: Record<string, string> = {
  onHand: "现货库存",
  inTransit: "在途库存",
  sales14: "两周销量",
  sales90: "三个月销量",
  casePack: "每箱单位数",
  moq: "最小订货箱数",
  increment: "箱数增量",
  sku: "商品编号",
  store: "门店",
  asOf: "报表日期",
  "units sold": "销量",
  price: "价格",
  promo: "优惠价格",
  coverage: "覆盖天数",
  lead: "交货天数",
  safety: "安全库存天数",
  recentWeight: "两周销量权重",
  uplift: "需求提升系数",
  maxAge: "报表时效",
  "on hand": "现货库存",
  "in transit": "在途库存",
  "two-week sales": "两周销量",
  "three-month sales": "三个月销量",
  "units per case": "每箱单位数",
  MOQ: "最小订货箱数",
  "case increment": "箱数增量",
};
export function readLanguage(storage?: Pick<Storage, "getItem">): Language {
  try {
    const preferenceStorage =
      storage ??
      (typeof window === "undefined" ? undefined : window.localStorage);
    const selected = preferenceStorage?.getItem(languageKey);
    if (selected === "en" || selected === "zh-CN") return selected;
    return preferenceStorage?.getItem("lile-lang") === "zh" ? "zh-CN" : "en";
  } catch {
    return "en";
  }
}
/** Return the same-origin parent when Ordering is embedded by the Lile shell. */
export function embeddedParentWindow(): Window | null {
  if (typeof window === "undefined" || window.parent === window) return null;
  try {
    return window.parent.location.origin === window.location.origin
      ? window.parent
      : null;
  } catch {
    return null;
  }
}
export function readInitialLanguage(): Language {
  const parent = embeddedParentWindow();
  if (parent) {
    try {
      const parentLanguage = parent.document.documentElement.lang;
      if (parentLanguage === "en" || parentLanguage === "zh-CN")
        return parentLanguage;
    } catch {
      // Fall back to the existing persisted preference when parent access fails.
    }
  }
  return readLanguage();
}
type Rule = [RegExp, (...parts: string[]) => string];
const rules: Rule[] = [
  [
    /^Could not load sample report (.+)\.$/,
    (name) => `无法加载示例报表 ${name}。`,
  ],
  [
    /^Invalid history date: (.+)$/,
    (value) => `历史记录日期无效：${value}。`,
  ],
  [
    /^Duplicate history date for (.+) \/ (.+)\.$/,
    (store, sku) => `门店 ${store} / SKU ${sku} 的历史记录日期重复。`,
  ],
  [
    /^Historical units sold must be a non-negative number\.$/,
    () => "历史销量必须是非负数。",
  ],
  [
    /^Draft saved for (.+)\. Nothing has been sent to a supplier\.$/,
    (sku) => `已保存 ${sku} 的决策草稿，未向供应商发送任何订单。`,
  ],
  [
    /^(\d+) calculation rows need a data check\.$/,
    (n) => `${n} 条计算记录需要检查数据。`,
  ],
  [
    /^Upload (reorder|reference|current|future|history) report$/,
    (kind) =>
      `上传${{ reorder: "补货", reference: "参考", current: "当前价格", future: "未来价格", history: "历史销量" }[kind]}报表`,
  ],
  [/^(\d+) cases$/, (n) => `${n} 箱`],
  [
    /^Missing (\w+); precise quantity withheld\.$/,
    (field) => `缺少${fields[field] ?? field}，暂不提供精确数量。`,
  ],
  [
    /^Invalid date '(.+)'; use YYYY-MM-DD\.$/,
    (v) => `日期“${v}”无效，请使用 YYYY-MM-DD。`,
  ],
  [
    /^Invalid (.+); use a non-negative (integer|number)\.$/,
    (field, type) =>
      `${fields[field] ?? field}无效，请使用非负${type === "integer" ? "整数" : "数值"}。`,
  ],
  [
    /^Required column missing: (.+)\.$/,
    (field) => `缺少必需列：${fields[field] ?? field}。`,
  ],
  [
    /^Header not found(?: on worksheet '(.+)')? in the first 21 rows\. Required: Product ID \/ SKU and Report Date\.$/,
    (sheet) => `${sheet ? `工作表“${sheet}”` : "报表"}前 21 行中未找到表头。必需列：商品编号 / SKU 和报表日期。`,
  ],
  [
    /^(?:Worksheet '(.+)' )?has ambiguous duplicate columns in header\.$/,
    (sheet) => `${sheet ? `工作表“${sheet}”` : "报表"}的表头中有重复的已识别列，请检查列名。`,
  ],
  [
    /^Units sold is required; blank values are not zero sales\.$/,
    () => "销量为必填项；空白值不能当作零销量。",
  ],
  [
    /^Invalid (stockout flag|promotion flag); use true or false\.$/,
    (field) =>
      (field === "stockout flag" ? "缺货标记" : "促销标记") +
      "无效，请填写 true 或 false。",
  ],
  [/^Row (\d+): invalid Product ID\.$/, (n) => `第 ${n} 行：商品编号无效。`],
  [
    /^Duplicate record (.+); resolve duplicates before importing\.$/,
    (id) => `记录重复：${id}。请先解决重复记录再导入。`,
  ],
  [
    /^Duplicate across reports: (.+)\.$/,
    (id) => `不同报表之间记录重复：${id}。`,
  ],
  [
    /^Invalid store name; use 1 to 80 printable characters\.$/,
    () => "门店名称无效，请使用 1 至 80 个可打印字符。",
  ],
  [
    /^(.+): (casePack|moq|increment) must be positive\.$/,
    (sku, field) => `${sku}：${fields[field]}必须大于零。`,
  ],
  [
    /^(.+): (regular|promo) price must be positive\.$/,
    (sku, kind) =>
      `${sku}：${kind === "regular" ? "常规" : "优惠"}价格必须大于零。`,
  ],
  [
    /^(.+): promotion end precedes start\.$/,
    (sku) => `${sku}：促销结束日期早于开始日期。`,
  ],
  [
    /^(.+) \/ (.+): missing critical fields; quantities will be withheld\.$/,
    (sku, store) => `${sku} / ${store}：缺少关键字段，暂不提供数量。`,
  ],
  [
    /^([\d.]+) units short; (\d+) suggested cases\. (.+)$/,
    (units, cases, tail) =>
      `缺口 ${units} 单位，建议 ${cases} 箱。${tail === "A donor has enough stock after reserve; confirm logistics." ? "调出门店扣除预留量后库存充足，请确认运输安排。" : "保存草稿前请检查覆盖天数和取整规则。"}`,
  ],
  [
    /^(.+) = ([\d.]+) units\/day\.$/,
    (formula, daily) => `${formula} = ${daily} 单位/天。`,
  ],
  [
    /^Target = ceil\((.+) [x×] (.+) days\) = (\d+) units\.$/,
    (daily, days, target) =>
      `目标库存 = 向上取整(${daily} × ${days} 天) = ${target} 单位。`,
  ],
  [
    /^Target = ceil\((.+) [x×] \((.+) promotion days [x×] (.+) proposed uplift \+ lead, safety and pre-offer days\)\) = (\d+) units\. Future-price quantities are planning only until the report start date\.$/,
    (daily, window, uplift, target) =>
      `目标库存 = 向上取整(${daily} × (${window} 天促销期 × ${uplift} 拟定提升系数 + 交货、安全库存及优惠开始前天数)) = ${target} 单位。报表开始日期前，未来优惠数量仅供规划。`,
  ],
  [
    /^Shortage = max\(0, (.+) [-−] (.+) on hand [-−] (.+) in transit\) = (.+) units\.$/,
    (target, hand, transit, shortage) =>
      `缺口 = max(0, ${target} - ${hand} 现货 - ${transit} 在途) = ${shortage} 单位。`,
  ],
  [
    /^(.+) units ÷ (.+) units\/case; minimum (.+), increment (.+); round up = (.+) cases\.$/,
    (units, pack, moq, increment, cases) =>
      `${units} 单位 ÷ ${pack} 单位/箱；最少 ${moq} 箱，增量 ${increment} 箱；向上取整 = ${cases} 箱。`,
  ],
  [
    /^AGENT_RUNTIME: Badlands analysis could not complete \((.+)\)\. No offline fallback was run\.$/,
    (detail) =>
      `AGENT_RUNTIME：OpenRouter @preset/auto 未能完成（技术信息：${detail}）。未自动切换到离线模式。`,
  ],
  [
    /^Forecast requirement: at least (\d+) untouched outer windows; scored: (\d+)\.$/,
    (minimum, actual) =>
      `该预测至少需要 ${minimum} 个未参与选择的外层窗口；已评分：${actual} 个。`,
  ],
];
export function translate(language: Language, text: string): string {
  const trimmed = text.trim();
  if (language === "en") return englishForecastLabels[trimmed] ?? text;
  let translated = dictionary[trimmed];
  if (!translated)
    for (const [pattern, render] of rules) {
      const match = pattern.exec(trimmed);
      if (match) {
        translated = render(...match.slice(1));
        break;
      }
    }
  // Keep user data and unrecognized technical identifiers verbatim.
  if (!translated) {
    const sentences = trimmed.split(/(?<=\.) /);
    if (sentences.length > 1)
      return sentences.map((s) => translate(language, s)).join(" ");
    return text;
  }
  return (
    text.slice(0, text.length - text.trimStart().length) +
    translated +
    text.slice(text.trimEnd().length)
  );
}
export function translateError(language: Language, text: string): string {
  if (language === "zh-CN") {
    const badlands =
      /^BADLANDS_CONFIG: model discovery returned HTTP (\d+)\. Check the key and account access\.$/.exec(
        text,
      );
    if (badlands)
      return `BADLANDS_CONFIG：模型验证返回 HTTP ${badlands[1]}，请检查 OpenRouter 连接及账户权限。`;
  }
  const translated = translate(language, text);
  if (language === "en" || translated !== text) return translated;
  if (text.startsWith("Invalid input:")) {
    const fieldsUsed = [...text.matchAll(/(?:^|; )([\w.]+) /g)].map(
      (m) => fields[m[1]] ?? m[1],
    );
    return `输入无效：请检查字段类型、范围和格式${fieldsUsed.length ? `（${fieldsUsed.join("、")}）` : ""}。`;
  }
  return "请求失败。请检查输入文件或服务器状态后重试；技术详情可在原始 API 响应中查看。";
}
export const translator = (language: Language) => (text: string) =>
  translate(language, text);
export function formatNumber(language: Language, n: number | null, digits = 0) {
  return n === null
    ? "-"
    : new Intl.NumberFormat(locales[language], {
        maximumFractionDigits: digits,
      }).format(n);
}
export function formatMoney(language: Language, n: number | null) {
  return n === null
    ? "-"
    : new Intl.NumberFormat(locales[language], {
        style: "currency",
        currency: "CAD",
        maximumFractionDigits: 0,
      }).format(n);
}
export function formatDate(language: Language, value: string) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf())
    ? value
    : new Intl.DateTimeFormat(locales[language], {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        timeZone: "UTC",
      }).format(date);
}
export function languageInstruction(language: Language) {
  return language === "zh-CN"
    ? "Write summary, explanations and caveats in Simplified Chinese (简体中文). Keep JSON keys, action enums, SKU/product identities, evidence IDs and all numeric evidence unchanged."
    : "Write summary, explanations and caveats in English. Keep JSON keys, action enums, SKU/product identities, evidence IDs and all numeric evidence unchanged.";
}
