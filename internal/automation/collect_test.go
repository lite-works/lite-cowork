package automation

import (
	"context"
	"fmt"
	"strings"
	"testing"
)

// A hexadecimal numeric entity carries its code point.
func TestDecodeEntitiesReadsHexadecimalNumbers(t *testing.T) {
	got := decodeEntities("caf&#xE9; &#x4e2d;&#x6587; &#65; &#x1F600; &#xD800; &#xZZ;")
	want := "café 中文 A \U0001F600 &#xD800; &#xZZ;"
	if got != want {
		t.Fatalf("the decoded text is %q, the text should be %q", got, want)
	}
}

// The stories of an index page carry no date of their own, so the
// publication date of their page orders them.
func TestIndexStoriesAreOrderedByPublicationDate(t *testing.T) {
	desc := testDescriptor()
	source := desc.Sources[1]
	body := strings.Repeat("The city reported a change on Monday. ", 6)
	pages := map[string]string{
		"https://calgary.example/index": `<html><body>
			<a href="https://calgary.example/news/canada/calgary/old-story-1.1">Old story</a>
			<a href="https://calgary.example/news/canada/calgary/new-story-2.1">New story</a>
		</body></html>`,
		"https://calgary.example/news/canada/calgary/old-story-1.1": `<html><head><meta property="article:published_time" content="2026-12-01T12:00:00Z"></head><body><article><p>` + body + `</p></article></body></html>`,
		"https://calgary.example/news/canada/calgary/new-story-2.1": `<html><head><meta property="article:published_time" content="2026-12-19T12:00:00Z"></head><body><article><p>` + body + `</p></article></body></html>`,
	}
	fetcher := &fakeFetcher{pages: pages}
	stories, err := collectSource(context.Background(), desc, source, fetcher)
	if err != nil {
		t.Fatalf("the collection failed: %v", err)
	}
	if len(stories) != 2 {
		t.Fatalf("the source returned %d stories: %+v", len(stories), stories)
	}
	for _, story := range stories {
		if story.PublishedAt == nil || *story.PublishedAt == "" {
			t.Fatalf("the story %q carries no publication date: %+v", story.Title, story)
		}
	}
	selected := selectStories(stories, "calgary", 2)
	if len(selected) != 2 || selected[0].Title != "New story" {
		t.Fatalf("the stories are not ordered by their publication date: %+v", selected)
	}
}

// A source with more listed stories than workers must still return every
// story. The detail requests run in parallel, so the run has to wait for them.
func TestCollectSourceReturnsEveryListedStory(t *testing.T) {
	body := strings.Repeat("The city reported a change on Monday. ", 6)
	desc := testDescriptor()
	source := desc.Sources[1]
	pages := map[string]string{
		"https://calgary.example/index": "",
	}
	for index := 1; index <= 7; index++ {
		url := fmt.Sprintf("https://calgary.example/news/canada/calgary/story-%d.1", index)
		pages[url] = articlePage(fmt.Sprintf("Story %d", index), body)
	}
	index := `<html><body>`
	for number := 1; number <= 7; number++ {
		index += fmt.Sprintf(`<a href="https://calgary.example/news/canada/calgary/story-%d.1">Story %d</a>`, number, number)
	}
	index += `</body></html>`
	pages["https://calgary.example/index"] = index

	fetcher := &fakeFetcher{pages: pages}
	stories, err := collectSource(context.Background(), desc, source, fetcher)
	if err != nil {
		t.Fatalf("collection failed: %v", err)
	}
	if len(stories) != 7 {
		t.Fatalf("the source returned %d stories, the page listed 7", len(stories))
	}
	for _, story := range stories {
		if story.Title == "" || story.URL == "" {
			t.Fatalf("an incomplete story was returned: %+v", story)
		}
	}
}

// The index of a source only offers the paths the app accepts.
func TestParseIndexKeepsOnlyAcceptedPaths(t *testing.T) {
	desc := testDescriptor()
	source := desc.Sources[1]
	page := `<html><body>
		<a href="https://calgary.example/news/canada/calgary/bridge-closure-1.234">Bridge closure</a>
		<a href="https://calgary.example/marketing">Marketing</a>
		<a href="https://calgary.example/news/canada/calgary/bridge-programs-2.345">Programs</a>
	</body></html>`
	entries := parseIndex(page, source, desc)
	if len(entries) != 1 {
		t.Fatalf("the index offered %d entries: %+v", len(entries), entries)
	}
	if entries[0].url != "https://calgary.example/news/canada/calgary/bridge-closure-1.234" {
		t.Fatalf("the wrong entry was kept: %+v", entries[0])
	}
}

// The index of a source may carry the publication date next to a link.
func TestParseIndexReadsTheDateOfALink(t *testing.T) {
	desc := testDescriptor()
	source := desc.Sources[1]
	page := `<html><body>
		<a href="https://calgary.example/news/canada/calgary/bridge-closure-1.234"><time datetime="2026-12-19T12:00:00Z">Dec 19</time>Bridge closure</a>
	</body></html>`
	entries := parseIndex(page, source, desc)
	if len(entries) != 1 {
		t.Fatalf("the index offered %d entries: %+v", len(entries), entries)
	}
	if entries[0].date != "2026-12-19" {
		t.Fatalf("the entry carries the date %q", entries[0].date)
	}
}

// The selection respects the region, the count and the order of the stories.
func TestSelectStoriesLimitsAndOrders(t *testing.T) {
	stories := []Article{
		{ID: "a", Region: "calgary", PublishedAt: strPtr("2026-12-10"), Body: strings.Repeat("x", 120)},
		{ID: "b", Region: "calgary", PublishedAt: strPtr("2026-12-12"), Body: strings.Repeat("x", 120)},
		{ID: "c", Region: "calgary", PublishedAt: strPtr("2026-12-11"), Body: strings.Repeat("x", 120)},
		{ID: "d", Region: "canada", PublishedAt: strPtr("2026-12-13"), Body: strings.Repeat("x", 120)},
		{ID: "e", Region: "calgary", PublishedAt: strPtr("2026-12-09"), Body: "too short"},
	}
	selected := selectStories(stories, "calgary", 2)
	if len(selected) != 2 {
		t.Fatalf("the selection returned %d stories", len(selected))
	}
	if selected[0].ID != "b" || selected[1].ID != "c" {
		t.Fatalf("the selection is out of order: %+v", selected)
	}
	if all := selectStories(stories, "", 10); len(all) != 4 {
		t.Fatalf("every region selected %d stories", len(all))
	}
}

func strPtr(value string) *string { return &value }
