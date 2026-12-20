package automation

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"
)

// The News Editor keeps its stories in one cache and one draft index. The
// automation writes the same keys, so a scheduled draft opens in the app on
// the pending review tab.
const (
	sourceLimit       = 12
	articleLimit      = 20
	detailConcurrency = 3
)

// Article is one collected story.
type Article struct {
	ID          string  `json:"id"`
	Title       string  `json:"title"`
	URL         string  `json:"url"`
	Source      string  `json:"source"`
	SourceID    string  `json:"sourceId"`
	Region      string  `json:"region"`
	PublishedAt *string `json:"publishedAt"`
	CapturedAt  string  `json:"capturedAt"`
	Summary     string  `json:"summary"`
	Body        string  `json:"body"`
}

// Snapshot is the frozen copy of a story that a draft is bound to.
type Snapshot struct {
	Title       string  `json:"title"`
	URL         string  `json:"url"`
	Source      string  `json:"source"`
	SourceID    string  `json:"sourceId"`
	Region      string  `json:"region"`
	PublishedAt *string `json:"publishedAt"`
	Summary     string  `json:"summary"`
	Body        string  `json:"body"`
	CapturedAt  string  `json:"capturedAt"`
}

// Draft is one manuscript of the app.
type Draft struct {
	ArticleID      string   `json:"articleId"`
	Title          string   `json:"title"`
	Body           string   `json:"body"`
	Language       string   `json:"language"`
	SourceSnapshot Snapshot `json:"sourceSnapshot"`
	SourceVersion  int      `json:"sourceVersion"`
	UpdatedAt      string   `json:"updatedAt"`
}

// cachePayload is the stored story cache of the app.
type cachePayload struct {
	Articles []Article         `json:"articles"`
	Statuses map[string]status `json:"statuses"`
}

type status struct {
	State   string `json:"state"`
	Count   int    `json:"count,omitempty"`
	At      string `json:"at,omitempty"`
	Message string `json:"message,omitempty"`
}

// Config is the requested configuration of an action run.
type Config struct {
	Region   string
	Count    int
	Language string
}

// ParseConfig reads the configuration of a schedule request.
func ParseConfig(action Action, values map[string]any) Config {
	config := Config{Count: 5, Language: "zh-CN"}
	if action.Config != nil {
		if value, ok := action.Config["count"].(float64); ok {
			config.Count = int(value)
		}
		if value, ok := action.Config["language"].(string); ok {
			config.Language = Language(value)
		}
	}
	if value, ok := values["count"].(float64); ok {
		config.Count = int(value)
	}
	if value, ok := values["language"].(string); ok {
		config.Language = Language(value)
	}
	if value, ok := values["region"].(string); ok {
		config.Region = value
	}
	config.Count = Limits(config.Count)
	return config
}

// RunDailyNews refreshes the sources of the News Editor, selects the stories
// of the requested region and writes one draft per story for manual review.
func RunDailyNews(ctx context.Context, desc *Descriptor, action Action, deps Deps, config Config) (Outcome, error) {
	region := desc.Region(config.Region)
	if strings.TrimSpace(config.Region) != "" && region == "" {
		return Outcome{}, fail("no source covers the region %q", config.Region)
	}
	sources := []Source{}
	for _, source := range desc.Sources {
		if region != "" && !strings.EqualFold(source.Region, region) {
			continue
		}
		switch source.Kind {
		case "rss", "html_index":
			sources = append(sources, source)
		}
	}
	if len(sources) == 0 {
		return Outcome{}, fail("no collectable source for the requested region")
	}
	flow := []FlowStep{}
	collected := []Article{}
	statuses := map[string]status{}
	for _, source := range sources {
		stories, err := collectSource(ctx, desc, source, deps.Fetcher)
		at := time.Now().UTC().Format(time.RFC3339)
		if err != nil {
			statuses[source.ID] = status{State: "error", At: at, Message: err.Error()}
			flow = append(flow, FlowStep{Label: "Source " + source.Name + " failed", Status: "error"})
			continue
		}
		statuses[source.ID] = status{State: "success", Count: len(stories), At: at}
		collected = append(collected, stories...)
	}
	if len(collected) == 0 {
		flow = append(flow, FlowStep{Label: "No story collected", Status: "error"})
		return Outcome{Flow: flow}, fail("no source returned a story")
	}
	flow = append(flow, FlowStep{Label: fmt.Sprintf("%d stories collected", len(collected)), Status: "done"})

	cache, err := readCache(deps.Storage, desc.AppID, action.StorageKey)
	if err != nil {
		return Outcome{Flow: flow}, err
	}
	cache.Articles = mergeArticles(cache.Articles, collected)
	cache.Statuses = statuses
	if err = writeCache(deps.Storage, desc.AppID, action.StorageKey, cache); err != nil {
		return Outcome{Flow: flow}, err
	}

	candidates := selectStories(collected, region, len(collected))
	selected := []Article{}
	seen := map[string]bool{}
	for _, story := range candidates {
		if seen[story.ID] {
			continue
		}
		seen[story.ID] = true
		_, found, err := deps.Storage.Get(desc.AppID, action.StorageKey+":draft:"+story.ID)
		if err != nil {
			return Outcome{Flow: flow}, err
		}
		if found {
			continue
		}
		selected = append(selected, story)
		if len(selected) >= Limits(config.Count) {
			break
		}
	}
	if len(candidates) > 0 && len(selected) == 0 {
		return Outcome{Flow: append(flow, FlowStep{Label: "No new stories", Status: "done"}), Result: "All matching stories already have drafts."}, nil
	}
	if len(selected) == 0 {
		flow = append(flow, FlowStep{Label: "No story selected", Status: "error"})
		return Outcome{Flow: flow}, fail("no story matched the requested region")
	}
	flow = append(flow, FlowStep{Label: fmt.Sprintf("%d stories selected", len(selected)), Status: "done"})

	drafts := []string{}
	concurrent := 0
	for _, article := range selected {
		prompt := fill(action.Prompt, map[string]string{
			"language":  languageName(config.Language),
			"source":    article.Source,
			"region":    article.Region,
			"published": publishedLabel(article.PublishedAt),
			"url":       article.URL,
			"body":      articleBody(article),
		})
		answer, err := deps.Generator.Generate(ctx, prompt)
		if err != nil {
			flow = append(flow, FlowStep{Label: "Draft failed", Status: "error"})
			return Outcome{Flow: flow}, fail("the draft could not be written (%d already saved): %v", len(drafts), err)
		}
		draft, ok := buildDraft(article, answer, config.Language)
		if !ok {
			continue
		}
		encoded, err := json.Marshal(map[string]any{"draft": draft, "approval": nil})
		if err != nil {
			return Outcome{Flow: flow}, err
		}
		created, err := deps.Storage.CreateDraft(desc.AppID, action.StorageKey, draft.ArticleID, encoded)
		if err == nil && !created {
			concurrent++
			continue
		}
		if err != nil {
			return Outcome{Flow: flow}, err
		}
		drafts = append(drafts, draft.ArticleID)
	}
	if concurrent == len(selected) {
		return Outcome{Flow: append(flow, FlowStep{Label: "Drafts already saved", Status: "done"}), Result: "Another session saved these drafts."}, nil
	}
	if len(drafts) == 0 {
		flow = append(flow, FlowStep{Label: "No draft written", Status: "error"})
		return Outcome{Flow: flow}, fail("the provider returned no usable draft")
	}
	flow = append(flow, FlowStep{Label: fmt.Sprintf("%d drafts written", len(drafts)), Status: "done"})
	flow = append(flow, FlowStep{Label: "Waiting for manual review", Status: "done"})
	label := region
	if label == "" {
		label = "every region"
	}
	return Outcome{
		Result: fmt.Sprintf("Wrote %d drafts for %s. They wait for review in News Editor.", len(drafts), label),
		Flow:   flow,
	}, nil
}

// Deps are the host services an action run uses.
type Deps struct {
	Fetcher   Fetcher
	Generator Generator
	Storage   Storage
}

// collectSource reads the stories of one source.
func collectSource(ctx context.Context, desc *Descriptor, source Source, fetcher Fetcher) ([]Article, error) {
	document, err := fetcher.Fetch(ctx, source.URL)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(document) == "" {
		return nil, fail("the source returned an empty page")
	}
	var entries []entry
	if source.Kind == "rss" {
		entries = parseFeed(document, source, desc)
	} else {
		entries = parseIndex(document, source, desc)
	}
	seen := map[string]bool{}
	unique := []entry{}
	for _, item := range entries {
		key := strings.TrimSuffix(item.url, "/")
		if item.title == "" || seen[key] {
			continue
		}
		seen[key] = true
		unique = append(unique, item)
		if len(unique) == sourceLimit {
			break
		}
	}
	captured := time.Now().UTC().Format(time.RFC3339)
	results := make([]Article, len(unique))
	work := make(chan int)
	var workers sync.WaitGroup
	for worker := 0; worker < detailConcurrency; worker++ {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for index := range work {
				results[index] = buildArticle(source, unique[index], captured, fetcher, ctx)
			}
		}()
	}
	for index := range unique {
		work <- index
	}
	close(work)
	workers.Wait()
	stories := results
	kept := []Article{}
	for _, story := range stories {
		if story.Title != "" && story.URL != "" {
			kept = append(kept, story)
		}
	}
	return kept, nil
}

// buildArticle reads the body of one listed story.
func buildArticle(source Source, item entry, captured string, fetcher Fetcher, ctx context.Context) Article {
	body := item.summary
	published := parseDate(item.date)
	if item.url != "" {
		if document, err := fetcher.Fetch(ctx, item.url); err == nil {
			body = extractBody(document)
			if published == "" {
				// A story of an index page carries no date of its own, so
				// the publication date of the page orders the stories.
				published = extractDate(document)
			}
		}
	}
	summary := item.summary
	if summary == "" && body != "" {
		summary = body
	}
	if len(summary) > 360 {
		summary = summary[:360]
	}
	article := Article{
		ID:         fmt.Sprintf("%s-%s", source.ID, hashID(item.url)),
		Title:      item.title,
		URL:        item.url,
		Source:     source.Name,
		SourceID:   source.ID,
		Region:     source.Region,
		CapturedAt: captured,
		Summary:    summary,
		Body:       body,
	}
	if published != "" {
		value := published
		article.PublishedAt = &value
	}
	return article
}

// selectStories picks the newest stories of the requested region.
func selectStories(stories []Article, region string, count int) []Article {
	candidates := []Article{}
	for _, story := range stories {
		if region != "" && !strings.EqualFold(story.Region, region) {
			continue
		}
		if len([]rune(story.Body)) < 100 {
			continue
		}
		candidates = append(candidates, story)
	}
	sort.SliceStable(candidates, func(i, j int) bool {
		return storyTime(candidates[i]) > storyTime(candidates[j])
	})
	if len(candidates) > count {
		candidates = candidates[:count]
	}
	return candidates
}

func storyTime(story Article) string {
	if story.PublishedAt != nil {
		return *story.PublishedAt
	}
	return story.CapturedAt
}

// mergeArticles keeps the cache fresh without losing older stories.
func mergeArticles(existing, fresh []Article) []Article {
	byID := map[string]Article{}
	for _, story := range existing {
		byID[story.ID] = story
	}
	for _, story := range fresh {
		byID[story.ID] = story
	}
	grouped := map[string][]Article{}
	for _, story := range byID {
		grouped[story.SourceID] = append(grouped[story.SourceID], story)
	}
	kept := map[string]Article{}
	for _, group := range grouped {
		sort.SliceStable(group, func(i, j int) bool {
			return storyTime(group[i]) > storyTime(group[j])
		})
		for index, story := range group {
			if index < articleLimit {
				kept[story.ID] = story
			}
		}
	}
	list := []Article{}
	for _, story := range kept {
		list = append(list, story)
	}
	sort.SliceStable(list, func(i, j int) bool {
		return storyTime(list[i]) > storyTime(list[j])
	})
	return list
}

// buildDraft turns a provider answer into a manuscript.
func buildDraft(article Article, answer, language string) (Draft, bool) {
	answer = strings.TrimSpace(answer)
	if answer == "" {
		return Draft{}, false
	}
	parts := regexpSplitBlank(answer)
	title := strings.TrimSpace(strings.TrimLeft(strings.Join([]string{parts[0]}, ""), "# "))
	if title == "" {
		title = article.Title
	}
	body := strings.TrimSpace(strings.Join(parts[1:], "\n\n"))
	if body == "" {
		body = answer
	}
	snapshot := Snapshot{
		Title:       article.Title,
		URL:         article.URL,
		Source:      article.Source,
		SourceID:    article.SourceID,
		Region:      article.Region,
		PublishedAt: article.PublishedAt,
		Summary:     trimText(article.Summary, 500),
		Body:        trimText(article.Body, 3600),
		CapturedAt:  article.CapturedAt,
	}
	return Draft{
		ArticleID:      article.ID,
		Title:          trimText(title, 1000),
		Body:           trimText(body, 300000),
		Language:       language,
		SourceSnapshot: snapshot,
		SourceVersion:  1,
		UpdatedAt:      time.Now().UTC().Format(time.RFC3339),
	}, true
}

// regexpSplitBlank splits an answer into the headline and the body.
func regexpSplitBlank(answer string) []string {
	parts := []string{}
	current := []string{}
	for _, line := range strings.Split(answer, "\n") {
		if strings.TrimSpace(line) == "" {
			if len(current) > 0 {
				parts = append(parts, strings.TrimSpace(strings.Join(current, "\n")))
				current = nil
			}
			continue
		}
		current = append(current, line)
	}
	if len(current) > 0 {
		parts = append(parts, strings.TrimSpace(strings.Join(current, "\n")))
	}
	if len(parts) == 0 {
		parts = append(parts, strings.TrimSpace(answer))
	}
	return parts
}

// languageName names the output language for the prompt.
func languageName(language string) string {
	if language == "en" {
		return "English"
	}
	return "Simplified Chinese"
}

// publishedLabel names the publication date for the prompt.
func publishedLabel(value *string) string {
	if value == nil || *value == "" {
		return "unknown"
	}
	return *value
}

// articleBody is the source text of the prompt.
func articleBody(article Article) string {
	parts := []string{article.Title, article.Summary, article.Body}
	joined := strings.Join(parts, "\n\n")
	runes := []rune(joined)
	if len(runes) > 13000 {
		return string(runes[:13000])
	}
	return joined
}

// readCache reads the stored story cache of the app.
func readCache(storage Storage, appID, base string) (cachePayload, error) {
	cache := cachePayload{Articles: []Article{}, Statuses: map[string]status{}}
	raw, ok, err := storage.Get(appID, base+":cache")
	if err != nil {
		return cache, err
	}
	if !ok {
		return cache, nil
	}
	if err = json.Unmarshal(raw, &cache); err != nil {
		return cachePayload{Articles: []Article{}, Statuses: map[string]status{}}, nil
	}
	if cache.Articles == nil {
		cache.Articles = []Article{}
	}
	if cache.Statuses == nil {
		cache.Statuses = map[string]status{}
	}
	return cache, nil
}

// writeCache stores the story cache of the app.
func writeCache(storage Storage, appID, base string, cache cachePayload) error {
	encoded, err := json.Marshal(cache)
	if err != nil {
		return err
	}
	return storage.Set(appID, base+":cache", encoded)
}
