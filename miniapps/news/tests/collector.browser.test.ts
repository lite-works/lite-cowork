import { collect, sources } from "../src/collector";

const fixtures: Record<string, string> = {
  "https://www.cbc.ca/webfeed/rss/rss-business": `<?xml version="1.0"?><rss><channel>
    <item><title>Alberta budget update</title><link>https://www.cbc.ca/news/canada/calgary/budget-update-123.456</link><pubDate>Sun, 13 Dec 2026 09:00:00 GMT</pubDate><description>Public spending changes.</description></item>
    <item><title>Summary survives a detail outage</title><link>https://www.cbc.ca/news/canada/calgary/summary-reported-987.654</link><description><![CDATA[<p>Useful <b>verified</b> summary.<script>unsafe()</script></p>]]></description></item>
    <item><title>duplicate entry</title><link>https://www.cbc.ca/news/canada/calgary/budget-update-123.456</link></item>
    <item><title>external injection</title><link>https://example.test/story</link></item>
  </channel></rss>`,
  "https://www.cbc.ca/news/canada/calgary/budget-update-123.456": `<html><head><meta property="article:published_time" content="2026-12-13T09:00:00Z"></head><body><nav>Unrelated nav</nav><article><h1>Alberta budget update</h1><p>Detailed verified reporting text.</p><script>secret()</script></article></body></html>`,
  "https://www.ctvnews.ca/calgary/": `<html><body><a href="/calgary/article/a-city-story/"><img alt="City service expands"></a><script>window.__DATA__={"headlines":{"basic":"Second city story"},"website_url":"/calgary/article/b-city-story/"};</script></body></html>`,
  "https://www.ctvnews.ca/calgary/article/a-city-story/": `<article><meta property="article:published_time" content="2026-12-12T23:30:00-07:00"><p>Expansion details.</p></article>`,
  "https://www.ctvnews.ca/calgary/article/b-city-story/": `<article><p>Another confirmed story.</p></article>`,
  "https://www.calgary.ca/roads/conditions/traffic.html": `<main><h1>Road conditions</h1><p>Bridge construction closes one lane on 12 Street this week.</p></main>`,
  "https://www.calgarytransit.com/content/transit/en/home/service-updates.html": `<main><h2>Route 1 detour begins Monday</h2><p>Service follows a temporary route while the bridge is closed.</p><h2>Train service resumes downtown</h2><p>Normal service resumes after overnight track repairs.</p></main>`,
  "https://www.weather.gc.ca/": `<main><p>Yellow Warning - Calgary. Red Warning - Toronto.</p></main>`,
};

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function run(): Promise<void> {
  const calls: string[] = [];
  const fetcher = async (url: string) => {
    calls.push(url);
    if (!(url in fixtures)) throw new Error(`unexpected fetch ${url}`);
    return fixtures[url];
  };
  const rss = sources.find(s => s.id === "main_002")!;
  const rssItems = await collect(rss, fetcher);
  assert(rssItems.length === 2, "RSS rejects external links and deduplicates");
  const budgetArticle = rssItems.find(a => a.title === "Alberta budget update")!;
  const summaryFallback = rssItems.find(a => a.title === "Summary survives a detail outage")!;
  assert(budgetArticle.publishedAt === "2026-12-13", "RSS published date is Edmonton calendar date");
  assert(budgetArticle.body.includes("Detailed verified reporting text") && !budgetArticle.body.includes("secret"), `article text excludes scripts and navigation: ${budgetArticle.body}`);
  assert(budgetArticle.capturedAt.includes("T") && budgetArticle.sourceId === rss.id, "article has capture timestamp and source id");
  assert(summaryFallback.summary === "Useful verified summary." && summaryFallback.body === summaryFallback.summary, "RSS summary HTML is cleaned and retained when detail fetch fails");

  const ctv = sources.find(s => s.id === "main_005_ctv_calgary")!;
  const ctvItems = await collect(ctv, fetcher);
  assert(ctvItems.length === 2, "CTV combines rendered list and inert SPA records without duplicates");
  assert(ctvItems.some(a => a.title === "City service expands"), "CTV uses image alt title evidence");
  assert(ctvItems.find(a => a.url.endsWith("a-city-story/"))?.publishedAt === "2026-12-13", "detail date converts to Edmonton date");

  const roads = sources.find(s => s.id === "off_007_calgary_roads")!;
  const liveItems = await collect(roads, fetcher);
  assert(liveItems.length === 1 && liveItems[0].publishedAt === null, "live road event is evidence-based and has no invented publish date");

  const transit = sources.find(s => s.id === "local_003_transit")!;
  const transitItems = await collect(transit, fetcher);
  assert(transitItems.length === 2 && new Set(transitItems.map(a => a.id)).size === 2, "distinct live entries retain unique ids on their shared source link");

  const weather = sources.find(s => s.id === "off_005_envcanada_warnings")!;
  const weatherItems = await collect(weather, fetcher);
  assert(weatherItems.length === 1 && weatherItems[0].title.includes("Calgary") && !weatherItems[0].title.includes("Toronto"), "weather parser excludes warnings without Alberta location evidence");

  let rejected = false;
  try { await collect(rss, async () => { throw new Error("offline"); }); } catch { rejected = true; }
  assert(rejected, "failed source fetch rejects collect");

  const output = document.querySelector("#result");
  if (output) output.textContent = `PASS: ${calls.length} fixture fetches, RSS/CTV/live/date/privacy/failure checks`;
}

run().catch(error => {
  const output = document.querySelector("#result");
  if (output) output.textContent = `FAIL: ${error instanceof Error ? error.message : String(error)}`;
  throw error;
});
