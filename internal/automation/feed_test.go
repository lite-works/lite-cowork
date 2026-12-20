package automation

import (
	"strings"
	"testing"
)

// A feed keeps its items inside the channel, so the host has to look for
// them in the whole document.
func TestParseFeedReadsNestedItems(t *testing.T) {
	desc := testDescriptor()
	source := desc.Sources[0]
	feed := `<?xml version="1.0"?><rss version="2.0"><channel>
        <item><title>Canada story</title><link>https://www.cbc.ca/news/canada/biz-1.234</link><pubDate>Mon, 16 Dec 2026 10:00:00 -0700</pubDate><description>Public spending changes.</description></item>
        <item><title>duplicate</title><link>https://www.cbc.ca/news/canada/biz-1.234</link></item>
        <item><title>external</title><link>https://example.test/story</link></item>
    </channel></rss>`
	entries := parseFeed(feed, source, desc)
	// The repeated entry is dropped later, with the rest of the collection.
	if len(entries) != 2 {
		t.Fatalf("the feed offered %d entries: %+v", len(entries), entries)
	}
	if entries[0].title != "Canada story" {
		t.Fatalf("the wrong entry was kept: %+v", entries[0])
	}
	if entries[0].date == "" {
		t.Fatal("the publication date was lost")
	}
}

// A schedule of a region with a feed source collects its stories and writes
// the drafts of that region.
func TestDailyNewsCollectsFeedSources(t *testing.T) {
	body := "The finance minister announced a change to the budget on Monday, and the details follow in the report."
	desc := testDescriptor()
	action, _ := desc.Action("daily-news")
	fetcher := &fakeFetcher{pages: map[string]string{
		"https://www.cbc.ca/feed":                  rssPage(`<item><title>Canada story</title><link>https://www.cbc.ca/news/canada/biz-1.234</link><pubDate>Mon, 16 Dec 2026 10:00:00 -0700</pubDate><description>Public spending changes.</description></item>`),
		"https://www.cbc.ca/news/canada/biz-1.234": articlePage("Canada story", body),
	}}
	generator := &fakeGenerator{answer: "Canada budget change\n\nThe minister announced a change."}
	storage := newStorage()
	outcome, err := RunDailyNews(t.Context(), desc, action, Deps{
		Fetcher: fetcher, Generator: generator, Storage: storage,
	}, Config{Region: "canada", Count: 3, Language: "en"})
	if err != nil {
		t.Fatalf("daily news run failed: %v", err)
	}
	if len(generator.prompts) != 1 {
		t.Fatalf("the run wrote %d drafts", len(generator.prompts))
	}
	if !strings.Contains(generator.prompts[0], "Source name: CBC News Business") {
		t.Fatalf("the draft prompt does not name the source: %q", generator.prompts[0])
	}
	if !strings.Contains(outcome.Result, "canada") {
		t.Fatalf("the result does not name the region: %q", outcome.Result)
	}
}
