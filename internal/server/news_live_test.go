package server

import (
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"lile/internal/automation"
	"lile/internal/provider"
	"lile/internal/schedule"
)

// Record only the response status, without reading provider payloads.
type newsLiveTransport struct {
	base   http.RoundTripper
	status atomic.Int32
}

func (t *newsLiveTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	resp, err := t.base.RoundTrip(req)
	if resp != nil {
		t.status.Store(int32(resp.StatusCode))
	}
	return resp, err
}

// Explicit opt-in: fetches public news and spends one live provider request.
func TestLiveNewsTimer(t *testing.T) {
	if os.Getenv("LITEAPP_LIVE_NEWS") != "1" {
		t.Skip("set LITEAPP_LIVE_NEWS=1 for live provider QA")
	}
	dir := os.Getenv("LITEAPP_TEST_DIST")
	cfg := provider.Config{Provider: provider.ProviderOpenAI, BaseURL: os.Getenv("OPENAI_BASE_URL"), Model: os.Getenv("AGENT_MODEL"), Key: os.Getenv("OPENAI_API_KEY"), Protocol: provider.ProtocolChat, Auth: provider.AuthBearer}
	if os.Getenv("LITEAPP_LIVE_OPENROUTER") == "1" {
		cfg = provider.Config{Provider: provider.ProviderOpenRouter, BaseURL: "https://openrouter.ai/api", Model: os.Getenv("LITEAPP_OPENROUTER_MODEL"), Key: os.Getenv("OPENROUTER_API_KEY"), Auth: provider.AuthBearer}
	} else if os.Getenv("LITEAPP_LIVE_OLLAMA") == "1" {
		cfg = provider.Config{Provider: provider.ProviderOpenAI, BaseURL: "http://127.0.0.1:11434/v1", Model: "qwen3.5:4b", NoAuth: true, Protocol: provider.ProtocolChat}
	}
	u, err := url.Parse(cfg.BaseURL)
	if err != nil || (!cfg.NoAuth && u.Scheme != "https") || u.Host == "" || u.User != nil || cfg.Model == "" || (!cfg.NoAuth && cfg.Key == "") || dir == "" {
		t.Fatal("live test needs HTTPS provider, key, model and signed dist")
	}
	t.Setenv("LOCALAPPDATA", t.TempDir())
	client := *appComposerClient
	tr := &newsLiveTransport{base: client.Transport}
	if tr.base == nil {
		tr.base = http.DefaultTransport
	}
	client.Transport = tr
	previous := appComposerClient
	appComposerClient = &client
	defer func() { appComposerClient = previous }()
	state := t.TempDir()
	a, err := Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if a != nil {
			a.Close()
		}
	}()
	if err = a.provider.Save(cfg); err != nil {
		t.Fatal(err)
	}
	active, err := a.provider.Active()
	ep, e := url.Parse(active.Endpoint(""))
	if err != nil || e != nil || ep.Host != u.Host || ep.Scheme != u.Scheme || active.Key != cfg.Key {
		t.Fatal("provider destination mismatch")
	}
	data, err := os.ReadFile(filepath.Join(dir, "News.liteapp"))
	if err != nil {
		t.Fatal(err)
	}
	m, err := a.installPackage(data)
	if err != nil || m.ID != "news" {
		t.Fatal("install failed", err)
	}
	due := time.Now().Add(2 * time.Second)
	sc, err := a.schedules.Create(schedule.Schedule{Name: "Live news", Kind: "app", AppID: "news", Action: "daily-news", Config: map[string]any{"region": "calgary", "count": 1, "language": "zh-CN"}, Enabled: true, Cadence: schedule.CadenceOnce, Time: due.Format("15:04"), NextRun: &due})
	if err != nil {
		t.Fatal(err)
	}
	t.Log("signed News", m.Version, "due", due.UTC())
	for deadline := time.Now().Add(11 * time.Minute); ; {
		if time.Now().After(deadline) {
			t.Fatal("timer deadline")
		}
		time.Sleep(time.Second)
		row, err := a.schedules.Get(sc.ID)
		if err != nil {
			t.Fatal(err)
		}
		if row.LastRun == nil {
			continue
		}
		t.Log("provider HTTP", tr.status.Load(), "started", row.LastRun.UTC(), "flow", row.Flow)
		if row.LastError != "" {
			t.Fatal(row.LastError)
		}
		if row.LastRun.Before(due) || row.NextRun != nil || len(row.Flow) == 0 || row.Result == "" {
			t.Fatal("invalid completion")
		}
		break
	}
	a.Close()
	a, err = Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	runs, err := a.schedules.Runs(sc.ID)
	if err != nil || len(runs) != 1 || runs[0].Status != schedule.RunDone {
		t.Fatal("expected one completed run")
	}
	var ids []string
	raw, ok, err := storedValue(a.db, "news", "newsroom:v2:draft-index")
	if err != nil || !ok || json.Unmarshal(raw, &ids) != nil || len(ids) != 1 {
		t.Fatal("draft index missing after restart")
	}
	raw, ok, err = storedValue(a.db, "news", "newsroom:v2:draft:"+ids[0])
	var record struct {
		Draft    automation.Draft
		Approval any
	}
	if err != nil || !ok || json.Unmarshal(raw, &record) != nil {
		t.Fatal("missing record")
	}
	d := record.Draft
	if d.ArticleID != ids[0] || d.Title == "" || d.Body == "" || d.SourceSnapshot.URL == "" || d.SourceSnapshot.Body == "" || record.Approval != nil {
		t.Fatal("incomplete draft or unexpected approval")
	}
	t.Log("reopened", d.ArticleID, d.SourceSnapshot.Source, "draft characters", len([]rune(d.Body)))
}

func TestLocalNewsChatBudget(t *testing.T) {
	for _, tc := range []struct {
		base, model string
		want        bool
	}{
		{"http://127.0.0.1:11434/v1", "qwen3.5:4b", true},
		{"http://[::1]:11434/v1", "qwen3.5:4b", true},
		{"http://localhost:11434/v1", "qwen3.5", true},
		{"http://localhost:11434/v1", "other", false},
		{"https://api.example.com:11434/v1", "qwen3.5:4b", false},
		{"http://localhost:8080/v1", "qwen3.5:4b", false},
	} {
		cfg := provider.Config{Model: tc.model, BaseURL: tc.base}
		check := func(data []byte, err error) {
			t.Helper()
			var body object
			if err != nil || json.Unmarshal(data, &body) != nil {
				t.Fatal("invalid chat payload")
			}
			value, present := body["reasoning_effort"]
			if present != tc.want || (present && value != "none") {
				t.Fatalf("unexpected reasoning setting for %s %s", tc.base, tc.model)
			}
		}
		check(providerPayload(cfg, provider.ProtocolChat, "system", "question", 100))
		check(appAgentPayload(cfg, provider.ProtocolChat, "prompt", "action", "description", object{}))
	}
}
