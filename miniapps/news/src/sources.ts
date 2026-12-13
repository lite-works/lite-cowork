import type { Source } from "./collector";

// Mirrors the 23 connected entries at ai-editorial-flow@6981d60. The three
// unconnected sources (SuperLife, WestCanada, and deferred CTV Calgary RSS)
// are intentionally not exposed as collectable sources.
export const sources: Source[] = [
  { id: "main_002", name: "CBC News Business", region: "canada", kind: "rss", url: "https://www.cbc.ca/webfeed/rss/rss-business" },
  { id: "main_001_calgary", name: "CBC Calgary", region: "calgary", kind: "html_index", url: "https://www.cbc.ca/news/canada/calgary" },
  { id: "main_004_ctv_business", name: "CTV News Business", region: "canada", kind: "html_index", url: "https://www.ctvnews.ca/business/" },
  { id: "main_010_calgaryherald_local", name: "Calgary Herald — Local News", region: "calgary", kind: "rss", url: "https://calgaryherald.com/category/news/local-news/feed/" },
  { id: "main_011_globalnews_main", name: "Global News — Main", region: "canada", kind: "rss", url: "https://globalnews.ca/feed/" },
  { id: "main_012_globalnews_calgary", name: "Global News — Calgary", region: "calgary", kind: "rss", url: "https://globalnews.ca/calgary/feed/" },
  { id: "main_005_ctv_calgary", name: "CTV Calgary", region: "calgary", kind: "html_index", url: "https://www.ctvnews.ca/calgary/" },
  { id: "main_006_citynews_calgary", name: "CityNews Calgary", region: "calgary", kind: "html_index", url: "https://calgary.citynews.ca/" },
  { id: "main_007_dailyhive_calgary", name: "Daily Hive Calgary", region: "calgary", kind: "html_index", url: "https://dailyhive.com/calgary" },
  { id: "off_001_enforcement", name: "CRA Criminal Investigations and Enforcement", region: "canada", kind: "html_index", url: "https://www.canada.ca/en/revenue-agency/news/newsroom/criminal-investigations-actions-charges-convictions.html" },
  { id: "cn_media_008", name: "温哥华天空 Vansky", region: "vancouver", kind: "html_index", url: "https://www.vansky.com" },
  { id: "main_013_nationalpost_main", name: "National Post", region: "canada", kind: "rss", url: "https://nationalpost.com/feed/" },
  { id: "local_001_livewire", name: "LiveWire Calgary", region: "calgary", kind: "rss", url: "https://livewirecalgary.com/feed/" },
  { id: "local_002_calgaryjournal", name: "Calgary Journal", region: "calgary", kind: "rss", url: "https://calgaryjournal.ca/feed/" },
  { id: "off_002_alberta_gov", name: "Alberta Provincial News", region: "alberta", kind: "html_index", url: "https://www.alberta.ca/news" },
  { id: "off_003_cra_taxtips_2026", name: "CRA Tax Tips 2026", region: "canada", kind: "html_index", url: "https://www.canada.ca/en/revenue-agency/news/newsroom/tax-tips/tax-tips-2026.html" },
  { id: "local_003_transit", name: "Calgary Transit Service Updates", region: "calgary", kind: "live", url: "https://www.calgarytransit.com/content/transit/en/home/service-updates.html" },
  { id: "off_005_envcanada_warnings", name: "Environment Canada Alberta Weather Warnings", region: "alberta", kind: "live", url: "https://www.weather.gc.ca/" },
  { id: "off_006_511alberta", name: "511 Alberta Road Reports", region: "alberta", kind: "live", url: "https://511.alberta.ca/" },
  { id: "off_007_calgary_roads", name: "City of Calgary Roads and Traffic", region: "calgary", kind: "live", url: "https://www.calgary.ca/roads/conditions/traffic.html" },
  { id: "local_004_calgary_newsroom", name: "City of Calgary Newsroom", region: "calgary", kind: "rss", url: "https://newsroom.calgary.ca/feed/" },
  { id: "main_015_calgaryherald_calgary", name: "Calgary Herald — Calgary", region: "calgary", kind: "rss", url: "https://calgaryherald.com/category/news/calgary/feed/" },
  { id: "main_016_calgaryherald_cityhall", name: "Calgary Herald — City Hall", region: "calgary", kind: "rss", url: "https://calgaryherald.com/category/news/city-hall/feed/" },
];

export default sources;
