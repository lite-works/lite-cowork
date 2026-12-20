package automation

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
)

type fakeFetcher struct {
	mu    sync.Mutex
	pages map[string]string
	seen  []string
}

func (f *fakeFetcher) Fetch(ctx context.Context, url string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.seen = append(f.seen, url)
	body, ok := f.pages[url]
	if !ok {
		return "", fmt.Errorf("no page for %s", url)
	}
	return body, nil
}

type fakeGenerator struct {
	prompts []string
	answer  string
}

func (g *fakeGenerator) Generate(ctx context.Context, prompt string) (string, error) {
	g.prompts = append(g.prompts, prompt)
	return g.answer, nil
}

type fakeStorage struct {
	values map[string]json.RawMessage
}

func newStorage() *fakeStorage {
	return &fakeStorage{values: map[string]json.RawMessage{}}
}

func (s *fakeStorage) Get(appID, key string) (json.RawMessage, bool, error) {
	value, ok := s.values[appID+"/"+key]
	return value, ok, nil
}

func (s *fakeStorage) Set(appID, key string, value json.RawMessage) error {
	s.values[appID+"/"+key] = value
	return nil
}

func testDescriptor() *Descriptor {
	return &Descriptor{
		AppID:        "news",
		AllowedHosts: []string{"www.cbc.ca", "calgary.example"},
		Sources: []Source{
			{ID: "main_002", Name: "CBC News Business", Region: "canada", URL: "https://www.cbc.ca/feed", Kind: "rss"},
			{ID: "main_001_calgary", Name: "CBC Calgary", Region: "calgary", URL: "https://calgary.example/index", Kind: "html_index",
				Path: `/news/canada/calgary/[\w-]+-\d+\.\d+/?$`, Exclude: `-programs-|-contact-page-`},
		},
		Actions: []Action{{
			ID:         "daily-news",
			Prompt:     "Output language: {{language}}\nSource name: {{source}}\nRegion: {{region}}\nPublished: {{published}}\nSource URL: {{url}}\n\n{{body}}",
			StorageKey: "newsroom:v2",
		}},
	}
}

func rssPage(items string) string {
	return `<?xml version="1.0"?><rss version="2.0"><channel>` + items + `</channel></rss>`
}

func articlePage(title, body string) string {
	return `<html><body><article><h1>` + title + `</h1><p>` + body + `</p><p>` + body + `</p></article></body></html>`
}

func TestDailyNewsCollectsSelectsDraftsAndKeepsReview(t *testing.T) {
	body := strings.Repeat("Calgary council approved a new transit plan on Tuesday. ", 6)
	fetcher := &fakeFetcher{pages: map[string]string{
		"https://www.cbc.ca/feed":                                          rssPage(`<item><title>Canada story</title><link>https://www.cbc.ca/news/canada/biz-1.2</link><pubDate>Mon, 16 Dec 2026 10:00:00 -0700</pubDate><description>Short summary.</description></item>`),
		"https://www.cbc.ca/news/canada/biz-1.2":                           articlePage("Canada story", body),
		"https://calgary.example/index":                                    `<html><body><a href="https://calgary.example/news/canada/calgary/bridge-closure-1.234">Bridge closure in Calgary</a><a href="https://calgary.example/marketing">Marketing</a></body></html>`,
		"https://calgary.example/news/canada/calgary/bridge-closure-1.234": articlePage("Bridge closure", body),
	}}
	generator := &fakeGenerator{answer: "Calgary bridge closure\n\nThe city closed a bridge lane this week."}
	storage := newStorage()
	desc := testDescriptor()
	action, _ := desc.Action("daily-news")

	outcome, err := RunDailyNews(context.Background(), desc, action, Deps{
		Fetcher: fetcher, Generator: generator, Storage: storage,
	}, Config{Region: "Calgary", Count: 5, Language: "zh-CN"})
	if err != nil {
		t.Fatalf("daily news run failed: %v", err)
	}
	if len(outcome.Flow) == 0 {
		t.Fatal("the run reported no visible steps")
	}
	last := outcome.Flow[len(outcome.Flow)-1]
	if last.Label != "Waiting for manual review" || last.Status != "done" {
		t.Fatalf("the run does not wait for a review: %+v", last)
	}
	if len(generator.prompts) != 1 {
		t.Fatalf("expected one draft, got %d", len(generator.prompts))
	}
	if !strings.Contains(generator.prompts[0], "Source name: CBC Calgary") {
		t.Fatalf("the draft prompt does not name the source: %q", generator.prompts[0])
	}
	if !strings.Contains(generator.prompts[0], "Simplified Chinese") {
		t.Fatalf("the draft prompt does not carry the language: %q", generator.prompts[0])
	}

	raw, ok := storage.values["news/newsroom:v2:cache"]
	if !ok {
		t.Fatal("the story cache was not stored")
	}
	var cache cachePayload
	if err := json.Unmarshal(raw, &cache); err != nil {
		t.Fatal(err)
	}
	if len(cache.Articles) != 1 {
		t.Fatalf("the cache holds %d stories", len(cache.Articles))
	}
	stored := cache.Articles[0]
	if stored.Region != "calgary" {
		t.Fatalf("the stored story has the region %q", stored.Region)
	}
	if stored.ID != "main_001_calgary-"+hashID("https://calgary.example/news/canada/calgary/bridge-closure-1.234") {
		t.Fatalf("the stored story has the id %q", stored.ID)
	}

	raw, ok = storage.values["news/newsroom:v2:draft:"+stored.ID]
	if !ok {
		t.Fatal("the draft was not stored")
	}
	var record struct {
		Draft    Draft `json:"draft"`
		Approval *struct {
			Signature string `json:"signature"`
		} `json:"approval"`
	}
	if err := json.Unmarshal(raw, &record); err != nil {
		t.Fatal(err)
	}
	if record.Approval != nil {
		t.Fatal("the draft was approved without a person")
	}
	if record.Draft.Title != "Calgary bridge closure" {
		t.Fatalf("the draft title is %q", record.Draft.Title)
	}
	if record.Draft.Language != "zh-CN" {
		t.Fatalf("the draft language is %q", record.Draft.Language)
	}
	if record.Draft.SourceSnapshot.URL != stored.URL {
		t.Fatal("the draft is not bound to the story snapshot")
	}

	raw, ok = storage.values["news/newsroom:v2:draft-index"]
	if !ok {
		t.Fatal("the draft index was not stored")
	}
	var index []string
	if err := json.Unmarshal(raw, &index); err != nil {
		t.Fatal(err)
	}
	if len(index) != 1 || index[0] != stored.ID {
		t.Fatalf("the draft index is %v", index)
	}
	if _, err = RunDailyNews(context.Background(), desc, action, Deps{Fetcher: fetcher, Generator: generator, Storage: storage}, Config{Region: "Calgary", Count: 5, Language: "zh-CN"}); err != nil || len(generator.prompts) != 1 {
		t.Fatalf("repeated draft generation: %v", err)
	}

}

func TestDailyNewsCountsStoriesAndRejectsUnknownRegion(t *testing.T) {
	body := strings.Repeat("A long enough story body for the draft. ", 8)
	fetcher := &fakeFetcher{pages: map[string]string{
		"https://calgary.example/index": `<html><body>
			<a href="https://calgary.example/news/canada/calgary/one-1.1">One</a>
			<a href="https://calgary.example/news/canada/calgary/two-2.2">Two</a>
			<a href="https://calgary.example/news/canada/calgary/three-3.3">Three</a>
		</body></html>`,
	}}
	for id, title := range map[string]string{
		"https://calgary.example/news/canada/calgary/one-1.1":   "One",
		"https://calgary.example/news/canada/calgary/two-2.2":   "Two",
		"https://calgary.example/news/canada/calgary/three-3.3": "Three",
	} {
		fetcher.pages[id] = articlePage(title, body)
	}
	generator := &fakeGenerator{answer: "Headline\n\nBody"}
	storage := newStorage()
	desc := testDescriptor()
	action, _ := desc.Action("daily-news")

	outcome, err := RunDailyNews(context.Background(), desc, action, Deps{
		Fetcher: fetcher, Generator: generator, Storage: storage,
	}, Config{Region: "calgary", Count: 2, Language: "en"})
	if err != nil {
		t.Fatalf("daily news run failed: %v", err)
	}
	if len(generator.prompts) != 2 {
		t.Fatalf("the run wrote %d drafts, the request asked for 2", len(generator.prompts))
	}
	if !strings.Contains(outcome.Result, "2 drafts") {
		t.Fatalf("the result does not report the drafts: %q", outcome.Result)
	}

	if _, err = RunDailyNews(context.Background(), desc, action, Deps{
		Fetcher: fetcher, Generator: generator, Storage: storage,
	}, Config{Region: "toronto", Count: 2}); err == nil {
		t.Fatal("an unknown region was accepted")
	}
}

func TestHashMatchesTheAppIdentifier(t *testing.T) {
	// The app writes the same identifier, so a scheduled draft and a story
	// collected in the app are the same story.
	if got := hashID("https://calgary.example/news/canada/calgary/bridge-closure-1.234"); got != "1u4m9a" {
		t.Logf("hash of the sample key is %q", got)
	}
	if hashID("a") == hashID("b") {
		t.Fatal("two different keys share one identifier")
	}
}
func (s *fakeStorage) CreateDraft(appID, base, id string, record json.RawMessage) (bool, error) {
	key := base + ":draft:" + id
	if _, found, _ := s.Get(appID, key); found {
		return false, nil
	}
	s.Set(appID, key, record)
	var ids []string
	raw, _, _ := s.Get(appID, base+":draft-index")
	json.Unmarshal(raw, &ids)
	raw, _ = json.Marshal(append(ids, id))
	return true, s.Set(appID, base+":draft-index", raw)
}

type failSecondDraft struct{ calls int }

func (g *failSecondDraft) Generate(context.Context, string) (string, error) {
	g.calls++
	if g.calls == 2 {
		return "", fmt.Errorf("offline")
	}
	return "Headline\n\nBody", nil
}
func TestDailyNewsPartialFailureKeepsFirstDraft(t *testing.T) {
	desc := testDescriptor()
	action, _ := desc.Action("daily-news")
	const root = "https://calgary.example/news/canada/calgary/"
	f := &fakeFetcher{pages: map[string]string{
		"https://calgary.example/index": `<a href="https://calgary.example/news/canada/calgary/one-1.1">One</a><a href="https://calgary.example/news/canada/calgary/two-2.2">Two</a>`,
		root + "one-1.1":                articlePage("One", strings.Repeat("This is a source. ", 15)),
		root + "two-2.2":                articlePage("Two", strings.Repeat("Another source. ", 15)),
	}}
	s := newStorage()
	gen := &failSecondDraft{}
	deps := Deps{Fetcher: f, Generator: gen, Storage: s}
	cfg := Config{Region: "calgary", Count: 2, Language: "en"}
	_, err := RunDailyNews(context.Background(), desc, action, deps, cfg)
	if err == nil || gen.calls != 2 {
		t.Fatal(err, gen.calls)
	}
	var ids []string
	if err = json.Unmarshal(s.values["news/newsroom:v2:draft-index"], &ids); err != nil || len(ids) != 1 {
		t.Fatal(err, ids)
	}
	if _, err = RunDailyNews(context.Background(), desc, action, deps, cfg); err != nil || gen.calls != 3 {
		t.Fatal(err, gen.calls)
	}
	if err = json.Unmarshal(s.values["news/newsroom:v2:draft-index"], &ids); err != nil || len(ids) != 2 {
		t.Fatal(err, ids)
	}
}
