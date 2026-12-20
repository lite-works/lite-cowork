package automation

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"testing"
)

// The contract of the app is built from its own source, so the host and the
// app cannot drift apart. This test reads the built contract when it is there
// and checks that the host understands it.
func TestBuiltNewsContractIsUsable(t *testing.T) {
	path := filepath.Join("..", "..", "build", "news", "dist", "automation.json")
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		t.Skip("the news app was not built in this worktree")
	}
	if err != nil {
		t.Fatal(err)
	}
	var desc Descriptor
	if err := json.Unmarshal(raw, &desc); err != nil {
		t.Fatal(err)
	}
	if desc.AppID != "news" {
		t.Fatalf("the contract belongs to %q", desc.AppID)
	}
	action, ok := desc.Action("daily-news")
	if !ok {
		t.Fatal("the contract does not declare the daily news action")
	}
	if action.StorageKey != "newsroom:v2" {
		t.Fatalf("the action writes to %q", action.StorageKey)
	}
	for _, source := range desc.Sources {
		if source.Path == "" {
			continue
		}
		if _, err := regexp.Compile(source.Path); err != nil {
			t.Fatalf("the host cannot read the path rule of %s: %v", source.ID, err)
		}
	}
	feed := `<?xml version="1.0"?><rss><channel>
		<item><title>Alberta budget update</title><link>https://www.cbc.ca/news/canada/biz-1.234</link><pubDate>Sun, 13 Dec 2026 09:00:00 GMT</pubDate><description>Public spending changes.</description></item>
	</channel></rss>`
	source := desc.Sources[0]
	for _, candidate := range desc.Sources {
		if candidate.Kind == "rss" && candidate.ID == "main_002" {
			source = candidate
		}
	}
	entries := parseFeed(feed, source, &desc)
	if len(entries) != 1 {
		t.Fatalf("the host read %d entries of the built contract", len(entries))
	}
	if entries[0].title != "Alberta budget update" {
		t.Fatalf("the host read %q", entries[0].title)
	}
}
