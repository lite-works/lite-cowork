import manifest from "../manifest.json";
import { sources as configuredSources } from "./sources";

export interface Article {
  id: string;
  title: string;
  url: string;
  source: string;
  sourceId: string;
  region: string;
  publishedAt: string | null;
  capturedAt: string;
  summary: string;
  body: string;
}

export interface Source {
  id: string;
  name: string;
  region: string;
  url: string;
  kind: string;
  [key: string]: unknown;
}

export const sources: Source[] = configuredSources;

// Exact hosts in the source manifest, plus known www/city hosts used by its
// article URLs and ordinary same-publisher redirects. No wildcard matching.
export const allowedHosts: string[] = manifest.allowedHosts;

type Entry = { title: string; url: string; date?: string | null; summary?: string };
type Fetcher = (url: string) => Promise<string>;
// Limit per-refresh detail requests while keeping older items in the local cache.
const SOURCE_LIMIT = 12;
const ARTICLE_CONCURRENCY = 3;
const skippedPaths = [
  "/wp-content/",
  "/wp-json/",
  "/login",
  "/register",
  "/about",
  "/contact",
  "/privacy",
  "/terms",
  "/tag/",
  "/author/",
  "/page/",
  "/feed",
  "/cart",
  "/checkout",
  "/account",
];

function documentOf(html: string): Document {
  if (typeof DOMParser === "undefined") throw new Error("DOMParser is required to collect news");
  return new DOMParser().parseFromString(html, "text/html");
}

function feedDocument(xml: string): Document {
  if (typeof DOMParser === "undefined") throw new Error("DOMParser is required to collect news");
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.querySelector("parsererror")) throw new Error("Invalid RSS or Atom XML");
  return doc;
}

function text(el: Element | null | undefined): string {
  return (el?.textContent ?? "").replace(/\s+/g, " ").trim();
}

function plainTextFragment(fragment: string): string {
  const doc = documentOf(fragment);
  for (const el of doc.querySelectorAll("script,style,noscript,nav,header,footer,aside,form,button"))
    el.remove();
  return text(doc.body);
}

function canonicalUrl(raw: string, base: string): string | null {
  if (!raw.trim()) return null;
  try {
    const url = new URL(raw, base);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      !allowedHosts.includes(url.hostname.toLowerCase())
    )
      return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

function allowedArticleUrl(source: Source, raw: string, base: string): string | null {
  const result = canonicalUrl(raw, base);
  if (!result) return null;
  const host = new URL(result).hostname;
  const sourceHost = new URL(source.url).hostname;
  // For list entries, require the configured host or an explicitly listed
  // publisher alias; avoid turning arbitrary links from a page into sources.
  const publisherAliases: Record<string, string[]> = {
    "www.ctvnews.ca": ["ctvnews.ca", "www.ctvnews.ca", "calgary.ctvnews.ca"],
    "calgary.ctvnews.ca": ["ctvnews.ca", "www.ctvnews.ca", "calgary.ctvnews.ca"],
    "calgary.citynews.ca": ["calgary.citynews.ca", "citynews.ca"],
    "www.cbc.ca": ["www.cbc.ca", "cbc.ca"],
    "www.vansky.com": ["www.vansky.com", "vansky.com"],
    "dailyhive.com": ["dailyhive.com", "www.dailyhive.com"],
    "www.dailyhive.com": ["dailyhive.com", "www.dailyhive.com"],
    "www.canada.ca": ["www.canada.ca", "canada.ca"],
    "www.alberta.ca": ["www.alberta.ca", "alberta.ca"],
    "calgary.ca": ["calgary.ca", "www.calgary.ca"],
    "www.calgary.ca": ["calgary.ca", "www.calgary.ca"],
  };
  return (publisherAliases[sourceHost] ?? [sourceHost]).includes(host) ? result : null;
}

function parseDate(raw?: string | null): string | null {
  if (!raw) return null;
  const s = raw.trim();
  // An explicitly date-only value already represents the editorial date.
  const dateOnly = s.match(/^(\d{4})-(\d\d)-(\d\d)$/);
  if (dateOnly) return `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}`;
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return null;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Edmonton",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(ms));
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function extractDate(doc: Document): string | null {
  const selectors = [
    'meta[property="article:published_time"]',
    'meta[name="pubdate"]',
    'meta[property="og:published_time"]',
    'meta[name="date"]',
    'meta[name="dc.date"]',
    "time[datetime]",
  ];
  for (const selector of selectors) {
    const value =
      doc.querySelector(selector)?.getAttribute("content") ??
      doc.querySelector(selector)?.getAttribute("datetime");
    const parsed = parseDate(value);
    if (parsed) return parsed;
  }
  // Dates mentioned in the story itself are not evidence of publication.
  return null;
}

function parseRss(source: Source, html: string): Entry[] {
  const doc = feedDocument(html);
  return [...doc.querySelectorAll("item, entry")].slice(0, SOURCE_LIMIT).flatMap((item) => {
    const title = text(item.querySelector("title"));
    const linkEl = item.querySelector("link");
    const rawUrl = linkEl?.getAttribute("href") || text(linkEl) || text(item.querySelector("guid"));
    const url = allowedArticleUrl(source, rawUrl, source.url);
    const summary = plainTextFragment(text(item.querySelector("description, summary, content\\:encoded")));
    const date = text(item.querySelector("pubDate, published, updated, dc\\:date")) || null;
    return title && url ? [{ title: title.slice(0, 300), url, date: parseDate(date), summary }] : [];
  });
}

function linkMatches(source: Source, url: string): boolean {
  const path = new URL(url).pathname;
  switch (source.id) {
    case "main_001_calgary":
      return (
        /\/news\/canada\/calgary\/[\w-]+-\d+\.\d+\/?$/.test(path) && !/-programs-|-contact-page-/.test(path)
      );
    case "main_004_ctv_business":
      return (
        /\/business\/article\/[\w-]+(?:\/\d+)?\/?$/.test(path) &&
        !/\/autos\/|\/inflation\/|\/real-estate\//.test(path)
      );
    case "main_005_ctv_calgary":
      return /\/calgary\/article\/[\w-]+(?:\/\d+)?\/?$/.test(path);
    case "main_006_citynews_calgary":
      return /\/\d{4}\/\d{2}\/\d{2}\/[-\w]+\/?$/.test(path);
    case "main_007_dailyhive_calgary":
      return /\/calgary\/[-\w]+\/?$/.test(path);
    case "off_001_enforcement":
      return /\/criminal-investigations-actions-charges-convictions\/[^/?#]+\.html$/.test(path);
    case "cn_media_008":
      return /\/news\/[a-z]{2,8}\/\d+\.html$/.test(path);
    case "off_002_alberta_gov":
      return /\/announcements\.cfm$/.test(path) && new URL(url).searchParams.has("xID");
    case "off_003_cra_taxtips_2026":
      return /\/tax-tips-2026\/[^/?#]+\.html$/.test(path);
    default:
      return false;
  }
}

function titleFromAnchor(a: Element): string {
  const image = a.querySelector("img")?.getAttribute("alt")?.trim();
  const label = a.getAttribute("aria-label")?.trim() || a.getAttribute("title")?.trim();
  const visible = text(a);
  const candidate = image || label || visible;
  return /^(video|watch|photo|gallery|live)$/i.test(candidate) ? "" : candidate;
}

function parseHtmlIndex(source: Source, html: string): Entry[] {
  const doc = documentOf(html);
  const seen = new Set<string>();
  const entries: Entry[] = [];
  for (const a of doc.querySelectorAll("a[href]")) {
    const url = allowedArticleUrl(source, a.getAttribute("href") ?? "", source.url);
    if (!url || !linkMatches(source, url)) continue;
    const path = new URL(url).pathname.toLowerCase();
    if (skippedPaths.some((part) => path.includes(part))) continue;
    const title = titleFromAnchor(a).slice(0, 300);
    if (!title || title.length < 3 || seen.has(url)) continue;
    seen.add(url);
    entries.push({ title, url });
    if (entries.length === SOURCE_LIMIT) break;
  }
  // CTV's known SPA fallback: inspect script text as inert text only. Never
  // execute it, create script nodes, or resolve remote DOM resources.
  if (source.id === "main_005_ctv_calgary") {
    const raw = [...doc.querySelectorAll("script")].map((s) => s.textContent ?? "").join("\n");
    const rx =
      /"headlines"\s*:\s*\{\s*"basic"\s*:\s*"((?:\\.|[^"\\])*)"\s*\}[\s\S]{0,5000}?"website_url"\s*:\s*"(\/calgary\/article\/[A-Za-z0-9-]+\/)"/g;
    for (const match of raw.matchAll(rx)) {
      const url = allowedArticleUrl(source, match[2], source.url);
      let title = "";
      try {
        title = JSON.parse(`"${match[1]}"`);
      } catch {
        title = match[1];
      }
      if (url && title.trim() && !seen.has(url)) {
        seen.add(url);
        entries.push({ title: title.trim().slice(0, 300), url });
        if (entries.length === SOURCE_LIMIT) break;
      }
    }
  }
  return entries;
}

function liveEntry(source: Source, html: string): Entry[] {
  const doc = documentOf(html);
  const out: Entry[] = [];
  const add = (title: string, summary: string) => {
    title = title.replace(/\s+/g, " ").trim();
    summary = summary.replace(/\s+/g, " ").trim();
    if (
      title.length >= 8 &&
      summary.length >= 12 &&
      !/^(search|service updates|organization|follow us|map)$/i.test(title)
    ) {
      out.push({ title: title.slice(0, 200), url: source.url, summary: summary.slice(0, 1000) });
    }
  };
  if (source.id === "local_003_transit") {
    const main = doc.querySelector("main") ?? doc.body;
    for (const hdr of main.querySelectorAll("h2,h3,h4")) {
      const title = text(hdr);
      const chunks: string[] = [];
      let sib = hdr.nextElementSibling;
      for (
        let i = 0;
        sib && i < 6 && !/^(H1|H2|H3|H4)$/.test(sib.tagName);
        i++, sib = sib.nextElementSibling
      ) {
        const chunk = text(sib);
        if (chunk.length > 12 && chunk.length < 800) chunks.push(chunk);
      }
      if (chunks.length) add(title, `${title} — ${chunks.slice(0, 3).join(" ")}`);
    }
  } else if (source.id === "off_005_envcanada_warnings") {
    // The root weather.gc.ca page can list warnings for the whole country.
    // Only keep a warning whose extracted location explicitly names Alberta
    // or a recognized Alberta community; never label an unknown warning as AB.
    const albertaPlaces = [
      "Alberta",
      "Calgary",
      "Edmonton",
      "Red Deer",
      "Lethbridge",
      "Medicine Hat",
      "Grande Prairie",
      "Fort McMurray",
      "Wood Buffalo",
      "Banff",
      "Jasper",
      "Canmore",
      "Airdrie",
      "Cochrane",
      "Okotoks",
      "St. Albert",
      "Spruce Grove",
      "Wetaskiwin",
      "Rocky Mountain House",
      "Cold Lake",
      "Lloydminster",
      "High Level",
      "Peace River",
      "Brooks",
      "Camrose",
      "Athabasca",
      "Drayton Valley",
      "Hinton",
    ];
    const seen = new Set<string>();
    const bodyText = text(doc.body);
    for (const m of bodyText.matchAll(
      /\b(Yellow|Red|Orange)\s+(Warning|Advisory|Watch|Statement)\s*[-:]?\s*([A-Za-z][A-Za-z .-]{2,40}?)(?=\s*(?:[.;|]|$|\b(?:Yellow|Red|Orange)\s+(?:Warning|Advisory|Watch|Statement)\b))/gi,
    )) {
      const title = m[0].replace(/\s+/g, " ").trim();
      const location = m[3].trim().replace(/[-\s]+$/, "");
      const isAlberta = albertaPlaces.some((place) =>
        new RegExp(`\\b${place.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}\\b`, "i").test(location),
      );
      if (isAlberta && !seen.has(title.toLowerCase())) {
        seen.add(title.toLowerCase());
        add(title, `Environment Canada lists this weather alert for ${location}.`);
      }
      if (out.length >= 12) break;
    }
  } else if (source.id === "off_006_511alberta") {
    for (const div of doc.querySelectorAll("div")) {
      const cls = (div.getAttribute("class") ?? "").toLowerCase();
      const summary = text(div);
      if ((cls.includes("whatsnew") || cls.includes("newscontent")) && summary.length >= 12) {
        add(`511 Alberta: ${summary.slice(0, 160)}`, summary);
        break;
      }
    }
  } else if (source.id === "off_007_calgary_roads") {
    const full = text(doc.body);
    const snippets = [...full.matchAll(/\b(closure|detour|roadwork|construction)[^.]{1,200}/gi)]
      .map((m) => m[0].trim())
      .filter((v, i, a) => v.length > 12 && !a.slice(0, i).some((x) => x.toLowerCase() === v.toLowerCase()))
      .slice(0, 4);
    if (snippets.length)
      add(
        text(doc.querySelector("h1")) || "City of Calgary road conditions and traffic",
        snippets.join("; "),
      );
  }
  return out;
}

function cleanBody(doc: Document): string {
  for (const el of doc.querySelectorAll("script,style,noscript,nav,header,footer,aside,form,button"))
    el.remove();
  const root =
    doc.querySelector("article") ?? doc.querySelector("main") ?? doc.querySelector("[role=main]") ?? doc.body;
  const paragraphs = [...root.querySelectorAll("p, h2, h3, blockquote:not(:has(p))")]
    .map(text)
    .filter(Boolean);
  if (paragraphs.length) return paragraphs.join("\n\n").slice(0, 12000);
  return text(root).slice(0, 12000);
}

async function boundedMap<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const result: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (true) {
        const i = next++;
        if (i >= items.length) return;
        result[i] = await fn(items[i]);
      }
    }),
  );
  return result;
}

function hash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

export async function collect(source: Source, fetcher: Fetcher): Promise<Article[]> {
  if (!source || !source.id || !source.url || !allowedHosts.includes(new URL(source.url).hostname))
    throw new Error("Unknown or unsupported source");
  let indexHtml: string;
  try {
    indexHtml = await fetcher(source.url);
  } catch (error) {
    throw new Error(`Failed to fetch source ${source.id}: ${String(error)}`);
  }
  if (!indexHtml?.trim()) throw new Error(`Failed to fetch source ${source.id}: empty response`);

  let entries: Entry[];
  if (source.kind === "rss") entries = parseRss(source, indexHtml);
  else if (source.kind === "html_index") entries = parseHtmlIndex(source, indexHtml);
  else if (source.kind === "live") entries = liveEntry(source, indexHtml);
  else throw new Error(`Unsupported source kind: ${source.kind}`);

  // URL de-duplication is within source and canonical. Entries need title and
  // source URL evidence; article detail failures retain the verified listing.
  const seen = new Set<string>();
  entries = entries
    .filter((e) => {
      const key =
        source.kind === "live"
          ? `${e.url.replace(/\/$/, "")}\n${e.title.trim().toLowerCase()}`
          : e.url.replace(/\/$/, "");
      if (!e.title.trim() || !key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, SOURCE_LIMIT);
  const capturedAt = new Date().toISOString();

  return boundedMap(entries, ARTICLE_CONCURRENCY, async (entry) => {
    let body = "";
    let publishedAt = parseDate(entry.date);
    if (source.kind === "live") body = entry.summary ?? "";
    else {
      try {
        const html = await fetcher(entry.url);
        const doc = documentOf(html);
        body = cleanBody(doc);
        publishedAt = publishedAt ?? extractDate(doc);
      } catch {
        // Keep the listing's verified summary when the detail page is
        // unavailable instead of returning an article with an empty body.
        body = entry.summary ?? "";
      }
    }
    if (!body && entry.summary) body = entry.summary;
    const summary = entry.summary || body.slice(0, 360);
    const stableKey =
      source.kind === "live" ? `${entry.url}\n${entry.title.trim().toLowerCase()}` : entry.url;
    return {
      id: `${source.id}-${hash(stableKey)}`,
      title: entry.title,
      url: entry.url,
      source: source.name,
      sourceId: source.id,
      region: source.region,
      publishedAt,
      capturedAt,
      summary,
      body,
    };
  });
}
