package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"lile/internal/provider"
	"lile/internal/sandbox"
)

// storeProvider saves the configuration in the store of the app, so a test can
// use the saved destination and its credential.
func storeProvider(t *testing.T, a *App, config provider.Config) {
	t.Helper()
	if err := a.provider.Save(config); err != nil {
		t.Fatal(err)
	}
}

// headerHoldsKey reports whether the request carries the API key in one of its
// headers. The header name depends on the configured authentication style.
func headerHoldsKey(r *http.Request, key string) bool {
	if key == "" {
		return false
	}
	for _, values := range r.Header {
		for _, value := range values {
			if strings.Contains(value, key) {
				return true
			}
		}
	}
	return false
}

type providerCase struct {
	name     string
	provider string
	protocol string
	base     string
	reply    string
	marker   string
}

func providerCases() []providerCase {
	return []providerCase{
		{
			name: "chat", provider: "openai", protocol: "chat", base: "https://provider.test/v1",
			reply:  `{"choices":[{"finish_reason":"stop","message":{"content":"ok"}}]}`,
			marker: "chat/completions",
		},
		{
			name: "responses", provider: "openai", protocol: "responses", base: "https://provider.test/v1",
			reply:  `{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"ok"}]}]}`,
			marker: "responses",
		},
		{
			name: "messages", provider: "anthropic", protocol: "messages", base: "https://provider.test/v1",
			reply:  `{"stop_reason":"end_turn","content":[{"type":"text","text":"ok"}]}`,
			marker: "messages",
		},
	}
}

func (c providerCase) config() provider.Config {
	return provider.Config{
		Provider: c.provider,
		BaseURL:  c.base,
		Protocol: c.protocol,
		Model:    "test-model",
		Auth:     "bearer",
		Key:      "synthetic-secret",
	}
}

// openRouterConfig returns the canonical standard native OpenRouter
// destination, so a test addresses the official public endpoint.
func openRouterConfig(t *testing.T, key string) provider.Config {
	t.Helper()
	config, err := provider.Normalize(provider.Config{Provider: "openrouter", Model: Model, Key: key})
	if err != nil {
		t.Fatal(err)
	}
	return config
}

func TestProviderCheckUsesConfiguredProtocol(t *testing.T) {
	for _, tc := range providerCases() {
		t.Run(tc.name, func(t *testing.T) {
			old := checkHTTPClient
			t.Cleanup(func() { checkHTTPClient = old })
			calls := 0
			checkHTTPClient = &http.Client{Transport: suggestionRoundTripper(func(r *http.Request) (*http.Response, error) {
				calls++
				if r.Method != http.MethodPost {
					t.Fatalf("method = %s", r.Method)
				}
				if !strings.HasPrefix(r.URL.String(), tc.base) || !strings.Contains(r.URL.String(), tc.marker) {
					t.Fatalf("endpoint = %s", r.URL)
				}
				if r.Header.Get("Content-Type") != "application/json" || !headerHoldsKey(r, tc.config().Key) {
					t.Fatalf("headers = %v", r.Header)
				}
				body, err := io.ReadAll(r.Body)
				if err != nil {
					t.Fatal(err)
				}
				var sent map[string]any
				if err := json.Unmarshal(body, &sent); err != nil {
					t.Fatal(err)
				}
				if sent["model"] != "test-model" {
					t.Fatalf("model request = %v", sent)
				}
				switch tc.protocol {
				case "chat":
					if _, ok := sent["messages"]; !ok || sent["max_tokens"] == nil {
						t.Fatalf("chat request = %v", sent)
					}
				case "responses":
					if _, ok := sent["input"]; !ok || sent["max_output_tokens"] == nil {
						t.Fatalf("responses request = %v", sent)
					}
				case "messages":
					if _, ok := sent["messages"]; !ok || sent["max_tokens"] == nil || sent["system"] == nil {
						t.Fatalf("messages request = %v", sent)
					}
				}
				return jsonResponse(http.StatusOK, tc.reply), nil
			})}
			if err := checkProvider(tc.config()); err != nil {
				t.Fatalf("check failed: %v", err)
			}
			if calls != 1 {
				t.Fatalf("upstream calls = %d", calls)
			}
		})
	}
}

func TestProviderCheckFailsClosedWithoutLeaking(t *testing.T) {
	cfg := provider.Config{Provider: "openai", BaseURL: "https://provider.test/v1", Protocol: "chat", Model: "test-model", Auth: "bearer", Key: "synthetic-secret"}
	for _, tc := range []struct {
		name   string
		code   int
		body   string
		expect string
	}{
		{"unauthorized", http.StatusUnauthorized, "private provider details", "401"},
		{"payment", http.StatusPaymentRequired, "private provider details", "402"},
		{"redirect", http.StatusFound, "private provider details", "302"},
		{"server", http.StatusServiceUnavailable, "private provider details", "503"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			old := checkHTTPClient
			t.Cleanup(func() { checkHTTPClient = old })
			calls := 0
			checkHTTPClient = &http.Client{Transport: suggestionRoundTripper(func(r *http.Request) (*http.Response, error) {
				calls++
				return jsonResponse(tc.code, tc.body), nil
			})}
			err := checkProvider(cfg)
			if err == nil {
				t.Fatal("failed check reported success")
			}
			message := err.Error()
			if !strings.Contains(message, tc.expect) {
				t.Fatalf("message = %q, want status %s", message, tc.expect)
			}
			if strings.Contains(message, "private provider details") || strings.Contains(message, cfg.Key) {
				t.Fatalf("upstream body or key leaked: %q", message)
			}
			if calls != 1 {
				t.Fatalf("upstream calls = %d", calls)
			}
		})
	}
}

func TestProviderSuggestionsUseConfiguredProtocol(t *testing.T) {
	for _, tc := range providerCases() {
		t.Run(tc.name, func(t *testing.T) {
			a, _, _ := testApp(t)
			file := filepath.Join(t.TempDir(), "native.txt")
			if err := os.WriteFile(file, []byte("private surrounding document text"), 0600); err != nil {
				t.Fatal(err)
			}
			rec, err := a.rememberDocument(file, time.Time{})
			if err != nil {
				t.Fatal(err)
			}
			storeProvider(t, a, tc.config())
			old := suggestionHTTPClient
			t.Cleanup(func() { suggestionHTTPClient = old })
			calls := 0
			suggestionHTTPClient = &http.Client{Transport: suggestionRoundTripper(func(r *http.Request) (*http.Response, error) {
				calls++
				if !strings.HasPrefix(r.URL.String(), tc.base) || !strings.Contains(r.URL.String(), tc.marker) {
					t.Fatalf("endpoint = %s", r.URL)
				}
				if r.Header.Get("Content-Type") != "application/json" || !headerHoldsKey(r, tc.config().Key) {
					t.Fatalf("headers = %v", r.Header)
				}
				body, err := io.ReadAll(r.Body)
				if err != nil {
					t.Fatal(err)
				}
				payload := string(body)
				if !strings.Contains(payload, "selected words") || !strings.Contains(payload, "make concise") {
					t.Fatalf("request lost the selection: %s", payload)
				}
				if strings.Contains(payload, "private surrounding document text") || strings.Contains(payload, rec.ID) || strings.Contains(payload, tc.config().Key) {
					t.Fatalf("request leaked unselected data: %s", payload)
				}
				return jsonResponse(http.StatusOK, tc.reply), nil
			})}
			request := map[string]any{"documentId": rec.ID, "revision": "35ed2980-e294-4e44-b7d0-052a477117e0", "selection": "selected words", "instruction": "make concise", "kind": "text", "consent": true}
			w := invokeSuggestion(t, a, request)
			if w.Code != http.StatusOK {
				t.Fatalf("suggestion = %d %s", w.Code, w.Body.String())
			}
			var result map[string]string
			if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			if result["replacement"] != "ok" {
				t.Fatalf("replacement = %q", result["replacement"])
			}
			if calls != 1 {
				t.Fatalf("upstream calls = %d", calls)
			}
		})
	}
}

func TestProviderSettingsRoundTripKeepsKeyForSameDestination(t *testing.T) {
	a, _, h := testApp(t)
	body := map[string]any{
		"provider": "openrouter", "model": Model, "auth": "bearer", "remember": true, "key": "synthetic-secret",
	}
	if w := request(t, h, http.MethodPost, "/api/settings", body); w.Code != http.StatusOK {
		t.Fatalf("settings = %d %s", w.Code, w.Body)
	}
	state := request(t, h, http.MethodGet, "/api/state", nil)
	if state.Code != http.StatusOK {
		t.Fatalf("state = %d %s", state.Code, state.Body)
	}
	text := state.Body.String()
	if !strings.Contains(text, `"provider":"openrouter"`) || !strings.Contains(text, `"ready":true`) {
		t.Fatalf("state = %s", text)
	}
	if strings.Contains(text, "synthetic-secret") {
		t.Fatalf("state published the key: %s", text)
	}
	// A blank key keeps the stored key while the destination is unchanged.
	blank := map[string]any{"provider": "openrouter", "model": Model, "auth": "bearer", "remember": true}
	if w := request(t, h, http.MethodPost, "/api/settings", blank); w.Code != http.StatusOK {
		t.Fatalf("settings without key = %d %s", w.Code, w.Body)
	}
	if active, err := a.provider.Active(); err != nil || active.Key != "synthetic-secret" {
		t.Fatalf("stored key = %q, err %v", active.Key, err)
	}
	// A new destination needs its own key.
	other := map[string]any{"provider": "openai", "baseUrl": "https://provider.test/v1", "protocol": "chat", "auth": "bearer"}
	if w := request(t, h, http.MethodPost, "/api/settings", other); w.Code != http.StatusBadRequest {
		t.Fatalf("settings without key for a new destination = %d %s", w.Code, w.Body)
	}
	if w := request(t, h, http.MethodDelete, "/api/settings", nil); w.Code != http.StatusOK {
		t.Fatalf("DELETE settings = %d %s", w.Code, w.Body)
	}
	cleared := request(t, h, http.MethodGet, "/api/state", nil)
	if !strings.Contains(cleared.Body.String(), `"ready":false`) {
		t.Fatalf("state after DELETE = %s", cleared.Body.String())
	}
}

func TestProviderNoAuthDestinationNeedsNoCredential(t *testing.T) {
	cfg, err := provider.Normalize(provider.Config{
		Provider: "openai", BaseURL: "http://127.0.0.1:11435", Protocol: "chat",
		Model: "local-model", Auth: "bearer", NoAuth: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Key != "" {
		t.Fatalf("no-auth config carries a key: %q", cfg.Key)
	}
	a, _, h := testApp(t)
	storeProvider(t, a, cfg)
	active, err := a.provider.Active()
	if err != nil || active.Key != "" {
		t.Fatalf("active = %+v, err %v", active, err)
	}
	state := request(t, h, http.MethodGet, "/api/state", nil)
	if !strings.Contains(state.Body.String(), `"ready":true`) {
		t.Fatalf("state = %s", state.Body.String())
	}
	old := checkHTTPClient
	t.Cleanup(func() { checkHTTPClient = old })
	calls := 0
	checkHTTPClient = &http.Client{Transport: suggestionRoundTripper(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.Header.Get("Authorization") != "" || r.Header.Get("X-Api-Key") != "" {
			t.Fatalf("no-auth request carried a credential: %v", r.Header)
		}
		return jsonResponse(http.StatusOK, `{"choices":[{"finish_reason":"stop","message":{"content":"ok"}}]}`), nil
	})}
	if err := checkProvider(active); err != nil {
		t.Fatalf("check failed: %v", err)
	}
	if calls != 1 {
		t.Fatalf("upstream calls = %d", calls)
	}
	oldSuggestion := suggestionHTTPClient
	t.Cleanup(func() { suggestionHTTPClient = oldSuggestion })
	suggestionHTTPClient = &http.Client{Transport: suggestionRoundTripper(func(r *http.Request) (*http.Response, error) {
		if r.Header.Get("Authorization") != "" || r.Header.Get("X-Api-Key") != "" {
			t.Fatalf("no-auth suggestion carried a credential: %v", r.Header)
		}
		return jsonResponse(http.StatusOK, `{"choices":[{"finish_reason":"stop","message":{"content":"42"}}]}`), nil
	})}
	got, err := requestSuggestion(context.Background(), active, "20", "add five", "number")
	if err != nil || got != "42" {
		t.Fatalf("suggestion = %q, err %v", got, err)
	}
}

func TestTaskRunReceivesProviderConfiguration(t *testing.T) {
	a, _, h := testApp(t)
	root := t.TempDir()
	project, err := a.add(root)
	if err != nil {
		t.Fatal(err)
	}
	cfg := openRouterConfig(t, "synthetic-secret")
	storeProvider(t, a, cfg)
	done := make(chan sandbox.Task, 1)
	a.runTask = func(run sandbox.Task, ctx context.Context) error {
		done <- run
		return nil
	}
	if w := request(t, h, http.MethodPost, "/api/tasks", map[string]any{"workspace": project.ID, "engine": "codex", "prompt": "verify provider"}); w.Code != http.StatusOK {
		t.Fatalf("task = %d %s", w.Code, w.Body)
	}
	var run sandbox.Task
	select {
	case run = <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("task never reached the runtime")
	}
	if run.Key != cfg.Key || run.Model != Model {
		t.Fatalf("run key = %q model = %q", run.Key, run.Model)
	}
	want, err := provider.Normalize(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if run.Provider != want || run.Provider.Key != cfg.Key {
		t.Fatalf("captured provider = %+v", run.Provider)
	}
	// The standard native destination uses its public address only.
	if run.Provider.BaseURL != "https://openrouter.ai/api/v1" {
		t.Fatalf("captured base = %q", run.Provider.BaseURL)
	}
	if endpoint := run.Provider.Endpoint("codex"); endpoint != "https://openrouter.ai/api/v1/chat/completions" {
		t.Fatalf("captured endpoint = %q", endpoint)
	}
}
