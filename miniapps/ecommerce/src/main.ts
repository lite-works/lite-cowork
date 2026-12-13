import { defineApp, definePage, getLanguage, lile, mountApp } from "../../sdk/index";
import sample from "../sample.json";
import { audit, evidence, supportsNumbers } from "./audit";
import { buildPrompt, parseSuggestions } from "./ai";
import { Catalog, create, type Head, type Status } from "./catalog";
import { approvable, citations, claims, copy, invalidate, report, status } from "./review";
import { factKeys, fields, type RecordData, type Field, type Locale, type Suggestion } from "./types";
import "./styles.css";

const view = document.createElement("div");
view.className = "app";
const catalog = new Catalog(lile.storage);
const t = (en: string, zh: string) => (getLanguage() === "zh-CN" ? zh : en);
const esc = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const $ = (id: string) => view.querySelector<HTMLElement>("#" + id);
type Tab = "facts" | "listing" | "history";
let tab: Tab = "facts",
  filter: Status | "all" = "all",
  query = "",
  collapsed = false;
let current: RecordData | undefined;
let historic: Awaited<ReturnType<Catalog["read"]>> | undefined;
let ready = false,
  loadFailed = false,
  failed = false,
  dirty = false,
  consent = false,
  busy = false;
let timer = 0,
  toastTimer = 0,
  pending: Promise<boolean> | undefined;
let changeId = 0;
const labels = () => ({
  sku: "SKU",
  name: t("Product name", "商品名称"),
  brand: t("Brand", "品牌"),
  category: t("Category", "类别"),
  specs: t("Specifications", "规格"),
  material: t("Material", "材质"),
  packaging: t("Packaging", "包装"),
  price: t("Price", "价格"),
  source: t("Supplier information", "供货资料"),
  title: t("Title", "标题"),
  bullets: t("Selling points", "卖点"),
  description: t("Description", "商品描述"),
  facts: t("Product details", "商品资料"),
  listing: t("Listing", "上架文案"),
  history: t("Review history", "审核记录"),
  all: t("All products", "全部商品"),
  incomplete: t("Needs work", "待完善"),
  pending: t("Pending review", "待审核"),
  approved: t("Approved", "已通过"),
  apply: t("Applied", "已采用"),
  reject: t("Rejected", "已拒绝"),
  edit: t("Edited", "编辑后采用"),
  correct: t("Corrected", "已更正"),
});
const icons = {
  add: "M12 5v14M5 12h14",
  search: "M10 18a8 8 0 1 1 0-16 8 8 0 1 1 0 16m6-2 6 6",
  box: "M3 7l9-5 9 5v10l-9 5-9-5ZM3 7l9 5 9-5m-9 5v10M8 4l9 5",
  spark: "M10 3q0 9 8 9-8 0-8 9 0-9-8-9 8 0 8-9Zm9-2v7M16 4h6",
  check: "M4 12l5 5L20 6",
  copy: "M8 8h13v13H8zM4 16H3V3h13v1",
  menu: "M3 4h18v16H3zm6 0v16",
  arrow: "M4 12h16m-6-6 6 6-6 6",
  doc: "M5 2h10l5 5v15H5zm9 0v6h6M9 12h7m-7 4h7",
};
function icon(id: keyof typeof icons) {
  return `<svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[id]}"/></svg>`;
}
function button(id: string, title: string, cls = "", disabled = false) {
  return `<button id="${id}" class="${cls}" ${disabled ? "disabled" : ""}>${title}</button>`;
}
function badge(s: Status) {
  return `<span class="badge ${s}">${labels()[s]}</span>`;
}
function toast(message: string) {
  const node = $("toast");
  if (!node) return;
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (node.hidden = true), 4000);
}
function savedState() {
  const node = $("saved");
  if (node)
    node.textContent = failed
      ? t("Not saved", "未保存")
      : dirty
        ? t("Saving…", "正在保存…")
        : t("Saved locally", "已保存到本机");
  const error = $("save-error");
  if (error) error.hidden = !failed;
}
function mark() {
  dirty = true;
  changeId++;
  savedState();
  clearTimeout(timer);
  timer = window.setTimeout(() => void flush(), 650);
}
async function flush(): Promise<boolean> {
  clearTimeout(timer);
  if (pending) return pending;
  if (!dirty || !current) return true;
  pending = (async () => {
    try {
      while (dirty && current) {
        const seq = changeId;
        const snapshot = structuredClone(current);
        const head = await catalog.save(snapshot, status(snapshot));
        current.revision = head.revision;
        current.updatedAt = head.updatedAt;
        dirty = seq !== changeId;
      }
      failed = false;
      return true;
    } catch {
      failed = true;
      return false;
    } finally {
      pending = undefined;
      savedState();
      refreshList();
    }
  })();
  return pending;
}
const compact = window.matchMedia("(max-width: 879px)");
function adapt() {
  collapsed = compact.matches && (!!current || !catalog.heads.length);
  view.querySelector(".layout")?.classList.toggle("collapsed", collapsed);
}
compact.addEventListener("change", adapt);
async function load() {
  try {
    await catalog.open();
    adapt();
    ready = true;
    loadFailed = false;
  } catch {
    loadFailed = true;
  }
  draw();
}
async function openProduct(id?: string, example = false) {
  if (!(await flush())) return;
  if (id) {
    const head = catalog.heads.find((h) => h.id === id);
    if (!head) return;
    current = (await catalog.read(head)).record;
  } else {
    current = create(example ? { ...sample, language: "en" } : undefined);
    query = "";
    filter = "all";
    mark();
  }
  tab = example ? "listing" : "facts";
  historic = undefined;
  adapt();
  draw();
  $("detail")?.scrollTo(0, 0);
}
function refreshList() {
  const list = $("products");
  if (!list) return;
  let heads = catalog.heads;
  if (current) {
    const d = current;
    heads = [
      {
        id: d.id,
        name: d.facts.name,
        sku: d.facts.sku,
        status: status(d),
        revision: d.revision,
        updatedAt: d.updatedAt,
        token: "",
      },
      ...heads.filter((h) => h.id !== d.id),
    ];
  }
  const matches = heads.filter(
    (h) =>
      (filter === "all" || filter === h.status) &&
      (h.name + " " + h.sku).toLowerCase().includes(query.toLowerCase().trim()),
  );
  list.innerHTML =
    matches
      .map(
        (h) =>
          `<button class="product ${h.id === current?.id ? "active" : ""}" data-id="${esc(h.id)}"><strong>${esc(h.name || t("Untitled product", "未命名商品"))}</strong><span>${esc(h.sku || "—")}${badge(h.status)}</span></button>`,
      )
      .join("") ||
    `<p class="empty">${heads.length ? t("No matching products", "没有符合条件的商品") : t("No products yet", "还没有商品")}</p>`;
}
function input(key: (typeof factKeys)[number] | Field, value: string, rows = 0) {
  const name = labels()[key],
    id = (fields.includes(key as Field) ? "listing-" : "facts-") + key;
  return `<label class="control ${rows ? "wide" : ""}">${name}${rows ? `<textarea id="${id}" rows="${rows}" maxlength="${key === "source" ? 20000 : 12000}" placeholder="${key === "bullets" ? t("One point per line", "每行一条卖点") : key === "source" ? t("Paste the supplier sheet here. Use one line per fact.", "粘贴供货资料，每条事实单独一行。") : ""}">${esc(value)}</textarea>` : `<input id="${id}" value="${esc(value)}" maxlength="220">`}</label>`;
}
function factsPage(d: RecordData) {
  return `<div class="columns"><section class="panel"><h3>${t("Product information", "基本信息")}</h3><div class="grid">${factKeys
    .filter((k) => k !== "source")
    .map((k) => input(k, d.facts[k], k === "specs" || k === "packaging" ? 2 : 0))
    .join("")}</div></section>
 <section class="panel">${input("source", d.facts.source, 14)}<p>${t("Include units, materials and packaging details. Leave unknowns blank.", "请保留单位、材质和包装等信息，未知项留空。")}</p>${button("write", t("Review listing", "核对上架文案") + icon("arrow"), "primary")}</section></div>`;
}
function proposalCard(s: Suggestion, i: number) {
  return `<article class="proposal"><b>${labels()[s.field]}</b><p>${esc(s.reason)}</p><blockquote>${esc(s.quote)}</blockquote>
 <textarea aria-label="${labels()[s.field]}" rows="3" maxlength="12000" id="proposal-${i}">${esc(s.edited ?? s.after)}</textarea>
 <div class="row">${button("apply-" + i, t("Apply", "应用建议"), "primary")}${button("reject-" + i, t("Reject", "拒绝"))}</div></article>`;
}
function checks(d: RecordData) {
  const issues = audit(d.facts, d.listing, getLanguage());
  const sources = evidence(d.facts, getLanguage());
  const blocked = issues.filter((i) => i.blocking);
  const notes = issues.filter((i) => !i.blocking);
  return `<div class="bar"><h3>${t("Local checks", "本地检查")}</h3>${badge(status(d))}</div>${
    blocked.length
      ? blocked
          .map((issue, i) => {
            const src = sources.find((s) => s.id === issue.evidenceId);
            return `<article class="problem"><b>${labels()[issue.field]}</b> · ${esc(issue.message)}
 ${src ? `<blockquote>${esc(src.label)} · ${esc(src.text)}</blockquote>` : ""}
 <div class="row">${issue.replacement ? button("fix-" + i, t("Use ", "改为 ") + esc(issue.replacement), "small") : ""}
 ${button("locate-" + i, t("View field", "定位问题"), "link small")}</div></article>`;
          })
          .join("")
      : `<p class="green">${t("No blocking conflicts detected. Verify the wording against your sources.", "未发现阻止审核的冲突，请逐条核对文案。")}</p>`
  }
 ${notes.map((n) => `<p>${esc(n.message)} ${t("Leave it unknown.", "请保留为未知。")}</p>`).join("")}
 ${d.review.suggestions.length ? `<h3>${t("AI suggestions", "AI 建议")}</h3>${d.review.suggestions.map(proposalCard).join("")}` : ""}
 `;
}
function verify(d: RecordData) {
  const sources = evidence(d.facts, getLanguage()),
    parts = claims(d.listing);
  const done = parts.filter((c) => d.review.links[c.id]).length;
  const approved = status(d) === "approved";
  return `<div class="bar"><h3>${t("Verify each claim", "逐条核验")}</h3><span class="count">${done} / ${parts.length}</span></div>
 <p>${t("Select evidence for each statement. If a number is missing from the source, split or revise the statement.", "为每条文案选择原始依据。若一条依据无法涵盖所有数值，请拆分或修改文案。")}</p>
 ${parts
   .map(
     (
       c,
     ) => `<label class="claim"><small>${labels()[c.field]}</small>${esc(c.text)}<select data-claim="${c.id}" ${approved ? "disabled" : ""}>
 <option value="">${t("Choose supporting evidence", "选择依据")}</option>${sources.map((s) => `<option ${supportsNumbers(c.text, s.text) ? "" : "disabled"} value="${esc(s.id)}" ${s.id === d.review.links[c.id] ? "selected" : ""}>${esc(s.label + " · " + s.text)}</option>`).join("")}</select><small class="citation">${esc(sources.find((s) => s.id === d.review.links[c.id])?.text ?? "")}</small></label>`,
   )
   .join("")}
 ${button("approve", icon("check") + (approved ? t("Approved", "已通过") : t("Approve listing", "审核通过")), "primary full", approved || !approvable(d))}
 `;
}
function listingPage(d: RecordData) {
  return `<div class="columns"><section class="panel"><div class="bar"><h3>${t("Listing copy", "商品文案")}</h3>
 ${button("ai", icon("spark") + t("AI review", "AI 审校"), "ai", !!d.review.suggestions.length)}</div>
 <label class="row target">${t("Output language", "文案语言")}<select id="output-language"><option value="en">English</option><option value="zh-CN" ${d.language === "zh-CN" ? "selected" : ""}>简体中文</option></select></label>
 ${fields.map((f, i) => input(f, d.listing[f], [2, 4, 6][i])).join("")}
 <details class="source"><summary>${t("View product evidence", "查看商品资料")}</summary>
 ${evidence(d.facts, getLanguage())
   .map((s) => `<p><b>${esc(s.label)}</b> · ${esc(s.text)}</p>`)
   .join("")}</details>
 <div id="outputs">${outputs(d)}</div></section>
 <div class="stack"><section class="panel" id="checks">${checks(d)}</section><section class="panel" id="verify">${verify(d)}</section></div></div>`;
}
function outputs(d: RecordData) {
  const lock = status(d) !== "approved";
  return `<h3>${t("Approved copy", "审核后导出")}</h3><div class="row">${fields.map((f) => button("copy-" + f, icon("copy") + labels()[f], "small", lock)).join("")}
 ${button("copy-all", icon("copy") + t("Copy all", "复制完整文案"), "", lock)}${button("word", icon("doc") + t("Word report", "Word 报告"), "", lock)}</div>`;
}
function historyPage(d: RecordData) {
  const version = historic?.record ?? d;
  const date = new Date(version.updatedAt).toLocaleString(getLanguage());
  return `<section class="panel history"><div class="bar"><h3>${t("Saved version", "历史版本")} · v${version.revision}</h3>${badge(status(version))}</div>
 <p>${date} · ${t("Read only", "只读")}</p><div class="row">
 ${historic ? button("latest", t("Latest", "最新版本")) : ""}
 ${historic?.previous ? `<button data-version="${historic.previous.revision}">${t("Previous version", "上一版本")} · v${historic.previous.revision}</button>` : ""}</div>
 ${fields.map((k) => `<h4>${labels()[k]}</h4><p class="pre">${esc(version.listing[k] || "—")}</p>`).join("")}
 <h4>${t("Evidence by claim", "逐条核验")}</h4>${citations(version, getLanguage())
   .map((text) => `<p class="pre">${esc(text)}</p>`)
   .join("")}
 <h4>${labels().facts}</h4><p class="pre">${esc(
   evidence(version.facts, getLanguage())
     .map((s) => s.label + " · " + s.text)
     .join("\n"),
 )}</p>
 <h4>${t("Decisions", "处理记录")}</h4>
 ${version.review.decisions.map((a) => `<p>${labels()[a.action]} · ${labels()[a.suggestion.field]} · ${esc(a.at)}</p><p class="pre">${esc(a.suggestion.before)} → ${esc(a.result || a.suggestion.after)}</p>`).join("")}
 ${version.review.approvedAt ? `<p>${labels().approved} · ${esc(version.review.approvedAt)}</p>` : ""}</section>`;
}
function content(d: RecordData) {
  return `<div class="bar heading"><div><small>${esc(d.facts.sku || "SKU")}</small><h2>${esc(d.facts.name || t("Untitled product", "未命名商品"))}</h2></div><span id="saved"></span></div>
 <nav>${(["facts", "listing", "history"] as Tab[]).map((k) => button("tab-" + k, labels()[k], tab === k ? "selected" : "")).join("")}</nav>
 ${tab === "facts" ? factsPage(d) : tab === "listing" ? listingPage(d) : historyPage(d)}`;
}
function dialog() {
  return `<div class="veil"><section id="ai-dialog" role="dialog" aria-modal="true" class="panel modal"><h2>${t("Review with AI", "使用 AI 审校")}</h2><p>${t("This request sends this product’s details, supplier text and current listing to the configured AI service. Charges may apply. Suggestions require manual review.", "本次请求会将当前商品资料、供货原文和文案发送给已配置的 AI 服务，可能产生费用。建议需要人工核验。")}</p>
 <label class="row"><input id="consent" type="checkbox">${t("I agree to send this product for this request.", "我同意本次发送此商品资料。")}</label>
 <div class="row end">${button("cancel-ai", t("Cancel", "取消"))}${button("run-ai", t("Get suggestions", "获取建议"), "primary", true)}</div></section></div>`;
}
function draw() {
  const scroll = $("detail")?.scrollTop ?? 0;
  const hasItems = catalog.heads.length || current;
  const shell = `<header><div class="row">${button("toggle", icon("menu"), "icon")}<h1>${t("Products", "商品")}</h1></div><div class="row">${hasItems ? button("sample", t("Load sample", "载入示例"), "link") : ""}${button("new", icon("add") + t("New product", "新建商品"), "primary")}</div></header>
 <div class="layout ${collapsed ? "collapsed" : ""}">
 <aside><div class="search">${icon("search")}<input type="search" id="search" value="${esc(query)}" placeholder="${t("Search products or SKU", "搜索商品或 SKU")}"></div>
 <select aria-label="${t("Status", "状态")}" id="filter">${(["all", "incomplete", "pending", "approved"] as const).map((s) => `<option value="${s}" ${s === filter ? "selected" : ""}>${labels()[s]}</option>`).join("")}</select><div id="products"></div></aside>
 <div id="detail"><div id="save-error" hidden role="alert">${t("Could not save. Your edits are still here.", "保存失败，编辑内容仍在。")}${button("retry-save", t("Retry", "重试"), "small")}</div>
 ${
   current
     ? content(current)
     : `<div class="welcome"><span>${icon("box")}</span>
 <h2>${hasItems ? t("Choose a product", "选择商品") : t("Review your first listing", "核对第一份商品文案")}</h2>
 <p>${hasItems ? t("Open a saved item to continue reviewing.", "打开商品列表，继续审核已保存的文案。") : t("Compare the listing with its supplier sheet, check claims and export the approved copy.", "对照供货资料检查商品文案，逐条确认后导出。")}</p>
 ${hasItems ? button("choose", t("Open catalog", "打开商品列表"), "primary") : button("sample", t("Load sample", "载入示例") + icon("arrow"), "primary")}</div>`
 }
 </div></div>`;
  view.innerHTML = `<div class="workspace" ${busy || consent ? "inert" : ""}>${ready ? shell : loadFailed ? button("reload", t("Could not read catalog. Retry", "读取失败，点击重试")) : t("Loading…", "加载中…")}</div>${consent ? dialog() : ""}
 <div id="busy" class="veil" ${busy ? "" : "hidden"}><div class="panel">${t("Working…", "处理中…")}</div></div><div id="toast" role="status" hidden></div>`;
  refreshList();
  savedState();
  $("toggle")?.setAttribute("aria-label", t("Toggle catalog", "切换商品列表"));
  if ($("detail")) $("detail")!.scrollTop = scroll;
}

function updateReview(d: RecordData) {
  if ($("checks")) $("checks")!.innerHTML = checks(d);
  if ($("verify")) $("verify")!.innerHTML = verify(d);
  if ($("outputs")) $("outputs")!.innerHTML = outputs(d);
  $("ai")?.toggleAttribute("disabled", d.review.suggestions.length > 0);
  refreshList();
}
view.addEventListener("input", (event) => {
  const el = event.target as HTMLInputElement;
  if (el.id === "search") {
    query = el.value;
    refreshList();
    return;
  }
  if (el.id === "consent") {
    $("run-ai")?.toggleAttribute("disabled", !el.checked);
    return;
  }
  const d = current;
  if (!d || busy) return;
  const fact = factKeys.find((k) => el.id === "facts-" + k);
  const field = fields.find((k) => el.id === "listing-" + k);
  if (el.id.startsWith("proposal-")) {
    const suggestion = d.review.suggestions[Number(el.id.split("-")[1])];
    if (suggestion) {
      suggestion.edited = el.value;
      mark();
    }
    return;
  }
  if (fact) {
    d.facts[fact] = el.value;
    invalidate(d);
    if (fact === "name")
      view.querySelector(".heading h2")!.textContent = el.value || t("Untitled product", "未命名商品");
    if (fact === "sku") view.querySelector(".heading small")!.textContent = el.value || "SKU";
  } else if (field) {
    d.listing[field] = el.value;
    invalidate(d, field);
  } else return;
  mark();
  updateReview(d);
});
view.addEventListener("change", (event) => {
  const el = event.target as HTMLSelectElement;
  if (el.id === "filter") {
    filter = el.value as typeof filter;
    refreshList();
    return;
  }
  const d = current;
  if (!d || busy) return;
  if (el.id === "output-language") {
    d.language = el.value as Locale;
    invalidate(d);
    mark();
    updateReview(d);
  } else if (el.dataset.claim) {
    const quote = el.parentElement?.querySelector(".citation");
    if (quote)
      quote.textContent = evidence(d.facts, getLanguage()).find((s) => s.id === el.value)?.text ?? "";
    d.review.links[el.dataset.claim] = el.value;
    delete d.review.approvedAt;
    mark();
    $("approve")?.toggleAttribute("disabled", !approvable(d));
    const count = view.querySelector(".count");
    if (count)
      count.textContent =
        claims(d.listing).filter((c) => d.review.links[c.id]).length + " / " + claims(d.listing).length;
  }
});
async function runAI(d: RecordData) {
  if (!consent || !($("consent") as HTMLInputElement)?.checked) return;
  consent = false;
  draw();
  const refs = evidence(d.facts, getLanguage());
  if (!refs.length) {
    toast(t("Add product facts first.", "请先填写商品资料。"));
    return;
  }
  let prompt: string;
  try {
    prompt = buildPrompt(d.facts, d.listing, refs, d.language, getLanguage());
  } catch {
    toast(t("Shorten the source or listing and try again.", "请缩短资料或文案后重试。"));
    return;
  }
  const result = await lile.ai.generate(prompt);
  const proposals = parseSuggestions(result, d.listing, refs);
  if (!proposals.length) {
    toast(t("No verifiable suggestions. The draft is unchanged.", "未收到可核验的建议，文案未变更。"));
    return;
  }
  d.review.suggestions = proposals;
  delete d.review.approvedAt;
  mark();
  draw();
}
function decision(
  d: RecordData,
  s: Suggestion,
  action: "apply" | "edit" | "reject" | "correct",
  result: string,
) {
  if (action === "reject") d.review.suggestions = d.review.suggestions.filter((x) => x !== s);
  else {
    d.listing[s.field] = result;
    invalidate(d, s.field);
  }
  d.review.decisions.push({ action, at: new Date().toISOString(), suggestion: s, result });
  mark();
  draw();
}
async function showHistory(head?: Head | null) {
  if (!current || !(await flush())) return;
  const selected = head ?? catalog.heads.find((h) => h.id === current!.id);
  if (!selected) return;
  historic = await catalog.read(selected);
  tab = "history";
  draw();
}
async function action(el: HTMLButtonElement) {
  const id = el.id;
  if (id === "reload") return load();
  if (id === "retry-save") {
    await flush();
    return;
  }
  if (id === "new" || id === "sample" || el.dataset.id) return openProduct(el.dataset.id, id === "sample");
  if (id === "toggle" || id === "choose") {
    collapsed = id === "toggle" ? !collapsed : false;
    draw();
    return;
  }
  const d = current;
  if (!d) return;
  if (id === "tab-history" || id === "latest") return showHistory();
  if (el.dataset.version) return showHistory(historic?.previous);
  if (id === "write" || id === "tab-listing" || id === "tab-facts") {
    tab = id === "tab-facts" ? "facts" : "listing";
    historic = undefined;
    draw();
    $("detail")?.scrollTo(0, 0);
    return;
  }
  if (id === "ai") {
    consent = true;
    draw();
    $("consent")?.focus();
    return;
  }
  if (id === "cancel-ai") {
    consent = false;
    draw();
    return;
  }
  if (id === "run-ai") return runAI(d);
  const [op, index] = id.split("-");
  if (op === "fix" || op === "locate") {
    const issue = audit(d.facts, d.listing, getLanguage()).filter((i) => i.blocking)[Number(index)];
    if (!issue) return;
    if (op === "locate") {
      tab = issue.field === "facts" ? "facts" : "listing";
      draw();
      const target =
        issue.field === "facts"
          ? !d.facts.sku.trim()
            ? "facts-sku"
            : !d.facts.name.trim()
              ? "facts-name"
              : "facts-source"
          : "listing-" + issue.field;
      const input = $(target) as HTMLInputElement;
      input?.focus();
      const at = input?.value.indexOf(issue.quote);
      if (issue.quote && at >= 0) input.setSelectionRange(at, at + issue.quote.length);
      return;
    }
    if (issue.field === "facts" || !issue.replacement || !issue.evidenceId) return;
    const before = d.listing[issue.field],
      after = before.replace(issue.quote, issue.replacement);
    decision(
      d,
      {
        field: issue.field,
        before,
        after,
        reason: issue.message,
        evidenceId: issue.evidenceId,
        quote: issue.replacement,
      },
      "correct",
      after,
    );
    return;
  }
  if (op === "apply" || op === "reject") {
    const proposal = d.review.suggestions[Number(index)];
    if (!proposal || proposal.before !== d.listing[proposal.field]) return;
    const text = ($("proposal-" + index) as HTMLTextAreaElement).value;
    decision(
      d,
      proposal,
      op === "reject" ? "reject" : text === proposal.after ? "apply" : "edit",
      op === "reject" ? "" : text,
    );
    return;
  }
  if (id === "approve") {
    if (!approvable(d) || !(await flush())) return;
    d.review.approvedAt = new Date().toISOString();
    mark();
    if (!(await flush())) {
      delete d.review.approvedAt;
      changeId++;
    }
    draw();
    return;
  }
  if (op === "copy" || id === "word") {
    if (!(await flush()) || status(d) !== "approved") return;
    const head = await catalog.latest(d.id);
    if (
      !head ||
      head.revision !== d.revision ||
      head.status !== "approved" ||
      head.token !== catalog.heads.find((h) => h.id === d.id)?.token
    ) {
      toast(
        t("A newer version exists. Reopen the app to review it.", "已有更新版本，请重新打开小程序核验。"),
      );
      return;
    }
    const { record } = await catalog.read(head);
    if (id === "word") await lile.documents.create(report(record, getLanguage()));
    else
      await lile.clipboard.writeText(
        copy(
          record,
          fields.find((f) => f === index),
        ),
      );
    toast(id === "word" ? t("Word report saved.", "Word 报告已保存。") : t("Copied.", "已复制。"));
  }
}
view.addEventListener("click", async (event) => {
  const el = (event.target as Element).closest("button");
  if (!el || busy || el.disabled) return;
  busy = true;
  const workspace = view.querySelector<HTMLElement>(".workspace");
  try {
    const result = action(el);
    if (workspace) workspace.inert = true;
    if ($("busy")) $("busy")!.hidden = false;
    await result;
  } catch {
    toast(t("Could not complete the action. Your draft is still here.", "操作未完成，文案已保留。"));
  } finally {
    busy = false;
    const shell = view.querySelector<HTMLElement>(".workspace");
    if (shell) shell.inert = consent;
    if ($("busy")) $("busy")!.hidden = true;
  }
});
function dismiss() {
  if (consent && !busy) {
    consent = false;
    draw();
    return true;
  }
  return false;
}
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") dismiss();
});
lile.onBack(() => {
  if (busy || dismiss()) return true;
  if (!current) return false;
  if (tab !== "facts") {
    tab = "facts";
    historic = undefined;
    draw();
    return true;
  }
  if (dirty || pending) {
    void flush().then((ok) => {
      if (ok && !dirty) {
        current = undefined;
        collapsed = false;
        draw();
      }
    });
  } else {
    current = undefined;
    collapsed = false;
    draw();
  }
  return true;
});
lile.onBeforeClose(async () => !busy && (await flush()));
const home = definePage({
  title: { en: "Ecommerce Assistant", "zh-CN": "电商助手" },
  onLoad() {
    void load();
  },
  render() {
    consent = false;
    draw();
    return view;
  },
});
mountApp(defineApp({ id: "ecommerce", initialPage: "home", pages: { home } }), {
  root: document.getElementById("app")!,
});
