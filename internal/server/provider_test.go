package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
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
			name: "Badlands Labs Codex Chat Completions", provider: provider.ProviderBadlandsLabs, protocol: provider.ProtocolChat,
			base: "https://api.badlandslabs.com/v1", reply: `{"choices":[{"finish_reason":"stop","message":{"content":"ok"}}]}`,
			marker: "chat/completions",
		},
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
	protocol := c.protocol
	if c.provider == provider.ProviderBadlandsLabs {
		protocol = ""
	}
	return provider.Config{
		Provider: c.provider,
		BaseURL:  c.base,
		Protocol: protocol,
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

func installCheckTransport(t *testing.T, roundTrip func(*http.Request) (*http.Response, error)) {
	t.Helper()
	old := checkHTTPClient
	checkHTTPClient = &http.Client{
		Timeout: time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
		Transport: suggestionRoundTripper(roundTrip),
	}
	t.Cleanup(func() { checkHTTPClient = old })
}

func checkResponseBody(t *testing.T, response *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var body map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatalf("response body is not JSON: %v: %s", err, response.Body.String())
	}
	return body
}

func TestProviderKeyCheckUsesRememberedKeyWithoutModelInvocation(t *testing.T) {
	a, state, handler := testApp(t)
	key := "dummy-openrouter-key"
	storeProvider(t, a, provider.Config{
		Provider: provider.ProviderOpenRouter,
		Model:    provider.DefaultOpenRouterModel,
		Auth:     provider.AuthXAPIKey,
		Key:      key,
		Remember: true,
	})
	savedPath := filepath.Join(state, "provider.json")
	saved, err := os.ReadFile(savedPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(saved), key) {
		t.Fatal("Remember did not persist the dummy key in plaintext")
	}
	a.provider = provider.NewStore(state)

	calls := 0
	installCheckTransport(t, func(request *http.Request) (*http.Response, error) {
		calls++
		if request.Method != http.MethodGet || request.URL.String() != openRouterKeyEndpoint {
			t.Fatalf("request = %s %s; want GET %s", request.Method, request.URL, openRouterKeyEndpoint)
		}
		if got := request.Header.Get("Authorization"); got != "Bearer "+key {
			t.Fatalf("Authorization = %q; want exact saved Bearer key", got)
		}
		if request.Body != nil {
			body, readErr := io.ReadAll(request.Body)
			if readErr != nil || len(body) != 0 {
				t.Fatalf("key verification sent a request body: %q, err %v", body, readErr)
			}
		}
		return jsonResponse(http.StatusOK, `{"data":{"label":"private-account-metadata","usage":17}}`), nil
	})

	response := request(t, handler, http.MethodPost, "/api/check?mode=key", nil)
	if response.Code != http.StatusOK {
		t.Fatalf("key check = %d %s", response.Code, response.Body)
	}
	body := checkResponseBody(t, response)
	if body["ok"] != true || len(body) != 1 {
		t.Fatalf("key check response = %v; want only {ok:true}", body)
	}
	if strings.Contains(response.Body.String(), key) || strings.Contains(response.Body.String(), "private-account-metadata") {
		t.Fatalf("key check echoed sensitive data: %s", response.Body)
	}
	if calls != 1 {
		t.Fatalf("upstream calls = %d; want exactly one key lookup", calls)
	}
}

func TestProviderKeyCheckFailuresAreClassifiedAndRedacted(t *testing.T) {
	key := "dummy-openrouter-key"
	for _, tc := range []struct {
		name           string
		upstreamStatus int
		localStatus    int
		code           string
	}{
		{name: "unauthorized", upstreamStatus: http.StatusUnauthorized, localStatus: http.StatusUnauthorized, code: "unauthorized"},
		{name: "forbidden", upstreamStatus: http.StatusForbidden, localStatus: http.StatusForbidden, code: "forbidden"},
		{name: "credits", upstreamStatus: http.StatusPaymentRequired, localStatus: http.StatusPaymentRequired, code: "credits"},
		{name: "rate limit", upstreamStatus: http.StatusTooManyRequests, localStatus: http.StatusTooManyRequests, code: "rate_limit"},
		{name: "provider", upstreamStatus: http.StatusServiceUnavailable, localStatus: http.StatusBadGateway, code: "provider"},
		{name: "redirect", upstreamStatus: http.StatusFound, localStatus: http.StatusBadGateway, code: "provider"},
		{name: "invalid response", upstreamStatus: http.StatusOK, localStatus: http.StatusBadGateway, code: "invalid_response"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, _, handler := testApp(t)
			storeProvider(t, a, provider.Config{Provider: provider.ProviderOpenRouter, Model: provider.DefaultOpenRouterModel, Key: key})
			calls := 0
			installCheckTransport(t, func(request *http.Request) (*http.Response, error) {
				calls++
				if tc.name == "invalid response" {
					return jsonResponse(http.StatusOK, "not-json-private-upstream-body"), nil
				}
				response := jsonResponse(tc.upstreamStatus, "private-upstream-detail-"+key)
				if tc.name == "redirect" {
					response.Header.Set("Location", "https://redirect.invalid/collect")
				}
				return response, nil
			})

			response := request(t, handler, http.MethodPost, "/api/check?mode=key", nil)
			if response.Code != tc.localStatus {
				t.Fatalf("status = %d; want %d, body=%s", response.Code, tc.localStatus, response.Body)
			}
			body := checkResponseBody(t, response)
			if body["code"] != tc.code || body["error"] == "" {
				t.Fatalf("error response = %v; want code %q and a message", body, tc.code)
			}
			if tc.upstreamStatus != http.StatusOK && body["upstreamStatus"] != float64(tc.upstreamStatus) {
				t.Fatalf("upstreamStatus = %v; want %d", body["upstreamStatus"], tc.upstreamStatus)
			}
			for _, secret := range []string{key, "private-upstream-detail", "not-json-private-upstream-body"} {
				if strings.Contains(response.Body.String(), secret) {
					t.Fatalf("error response leaked %q: %s", secret, response.Body)
				}
			}
			if calls != 1 {
				t.Fatalf("upstream calls = %d; want exactly 1 (no redirect following)", calls)
			}
		})
	}

	for _, tc := range []struct {
		name   string
		cause  error
		status int
		code   string
	}{
		{name: "timeout", cause: context.DeadlineExceeded, status: http.StatusGatewayTimeout, code: "timeout"},
		{name: "network", cause: errors.New("transport private-upstream-detail-" + key), status: http.StatusBadGateway, code: "network"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, _, handler := testApp(t)
			storeProvider(t, a, provider.Config{Provider: provider.ProviderOpenRouter, Model: provider.DefaultOpenRouterModel, Key: key})
			installCheckTransport(t, func(*http.Request) (*http.Response, error) { return nil, tc.cause })
			response := request(t, handler, http.MethodPost, "/api/check?mode=key", nil)
			if response.Code != tc.status {
				t.Fatalf("status = %d; want %d, body=%s", response.Code, tc.status, response.Body)
			}
			body := checkResponseBody(t, response)
			if body["code"] != tc.code {
				t.Fatalf("error response = %v; want code %q", body, tc.code)
			}
			if strings.Contains(response.Body.String(), key) || strings.Contains(response.Body.String(), "transport private-upstream-detail") {
				t.Fatalf("transport failure leaked sensitive data: %s", response.Body)
			}
		})
	}
}

func TestProviderKeyCheckUnsupportedAndRememberOffStayOffline(t *testing.T) {
	key := "session-only-dummy-key"
	a, state, handler := testApp(t)
	storeProvider(t, a, provider.Config{Provider: provider.ProviderOpenRouter, Model: provider.DefaultOpenRouterModel, Key: key})
	savedPath := filepath.Join(state, "provider.json")
	saved, err := os.ReadFile(savedPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(saved), key) {
		t.Fatal("Remember=false persisted the dummy key")
	}
	legacyPath := filepath.Join(state, "openrouter.dpapi")
	legacy := []byte("legacy-dpapi-fixture")
	if err := os.WriteFile(legacyPath, legacy, 0o600); err != nil {
		t.Fatal(err)
	}
	a.provider = provider.NewStore(state)
	calls := 0
	installCheckTransport(t, func(*http.Request) (*http.Response, error) {
		calls++
		return jsonResponse(http.StatusOK, `{"data":{}}`), nil
	})
	response := request(t, handler, http.MethodPost, "/api/check?mode=key", nil)
	if response.Code != http.StatusBadRequest || checkResponseBody(t, response)["code"] != "missing_key" {
		t.Fatalf("reopened session-only key response = %d %s", response.Code, response.Body)
	}
	if calls != 0 {
		t.Fatalf("missing key triggered %d upstream requests", calls)
	}
	legacyAfter, err := os.ReadFile(legacyPath)
	if err != nil || string(legacyAfter) != string(legacy) {
		t.Fatalf("legacy DPAPI fixture was changed or unreadable: %q, err %v", legacyAfter, err)
	}

	custom := provider.NewStore(filepath.Join(state, "custom"))
	if err := custom.Save(provider.Config{Provider: provider.ProviderOpenAI, BaseURL: "https://custom.example/v1", Protocol: provider.ProtocolChat, Model: "test-model", Key: "source-key", Remember: true}); err != nil {
		t.Fatal(err)
	}
	if err := custom.Save(provider.Config{Provider: provider.ProviderOpenAI, BaseURL: "https://other.example/v1", Protocol: provider.ProtocolChat, Model: "test-model", Remember: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := custom.Active(); err == nil {
		t.Fatal("changing destination reused the previous key")
	}
	customData, err := os.ReadFile(filepath.Join(state, "custom", "provider.json"))
	if err != nil || strings.Contains(string(customData), "source-key") {
		t.Fatalf("changed destination retained source key: %s, err %v", customData, err)
	}

	unsupportedApp, _, unsupportedHandler := testApp(t)
	storeProvider(t, unsupportedApp, provider.Config{Provider: provider.ProviderOpenAI, BaseURL: "https://custom.example/v1", Protocol: provider.ProtocolChat, Model: "test-model", Key: key})
	unsupported := request(t, unsupportedHandler, http.MethodPost, "/api/check?mode=key", nil)
	if unsupported.Code != http.StatusBadRequest || checkResponseBody(t, unsupported)["code"] != "unsupported" {
		t.Fatalf("custom provider key mode = %d %s", unsupported.Code, unsupported.Body)
	}
	duplicate := request(t, unsupportedHandler, http.MethodPost, "/api/check?mode=key&mode=other", nil)
	if duplicate.Code != http.StatusBadRequest || checkResponseBody(t, duplicate)["code"] != "unsupported" {
		t.Fatalf("duplicate mode parameters = %d %s", duplicate.Code, duplicate.Body)
	}
	if calls != 0 {
		t.Fatalf("unsupported mode triggered an upstream request; calls=%d", calls)
	}
}

func TestProviderModelCheckKeepsOpenRouterModelIdentifiersDistinct(t *testing.T) {
	for _, model := range []string{"@preset/auto", "openrouter/auto"} {
		t.Run(model, func(t *testing.T) {
			a, _, handler := testApp(t)
			storeProvider(t, a, provider.Config{Provider: provider.ProviderOpenRouter, Model: model, Key: "model-check-dummy-key"})
			calls := 0
			installCheckTransport(t, func(request *http.Request) (*http.Response, error) {
				calls++
				if request.Method != http.MethodPost || request.URL.Host != "openrouter.ai" || strings.HasSuffix(request.URL.Path, "/key") {
					t.Fatalf("legacy check request = %s %s", request.Method, request.URL)
				}
				payload, err := io.ReadAll(request.Body)
				if err != nil {
					t.Fatal(err)
				}
				var sent map[string]any
				if err := json.Unmarshal(payload, &sent); err != nil {
					t.Fatal(err)
				}
				if sent["model"] != model {
					t.Fatalf("model = %v; want exact %q", sent["model"], model)
				}
				switch {
				case strings.HasSuffix(request.URL.Path, "/responses"):
					return jsonResponse(http.StatusOK, `{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"ok"}]}]}`), nil
				case strings.HasSuffix(request.URL.Path, "/messages"):
					return jsonResponse(http.StatusOK, `{"stop_reason":"end_turn","content":[{"type":"text","text":"ok"}]}`), nil
				default:
					return jsonResponse(http.StatusOK, `{"choices":[{"finish_reason":"stop","message":{"content":"ok"}}]}`), nil
				}
			})
			response := request(t, handler, http.MethodPost, "/api/check", map[string]any{})
			if response.Code != http.StatusOK || checkResponseBody(t, response)["ok"] != true {
				t.Fatalf("model check = %d %s", response.Code, response.Body)
			}
			if calls != 1 {
				t.Fatalf("model probe calls = %d; want 1", calls)
			}
		})
	}
}

func TestProviderKeyAndModelChecksReportDistinctFailures(t *testing.T) {
	a, _, handler := testApp(t)
	key := "synthetic-key-model-separation"
	storeProvider(t, a, provider.Config{
		Provider: provider.ProviderOpenRouter,
		Model:    provider.DefaultOpenRouterModel,
		Key:      key,
		Remember: true,
	})
	calls := make([]string, 0, 2)
	installCheckTransport(t, func(request *http.Request) (*http.Response, error) {
		calls = append(calls, request.Method+" "+request.URL.Path)
		if request.Method == http.MethodGet && strings.HasSuffix(request.URL.Path, "/key") {
			if request.Header.Get("Authorization") != "Bearer "+key {
				t.Fatalf("key verification authorization = %q", request.Header.Get("Authorization"))
			}
			return jsonResponse(http.StatusUnauthorized, `{"error":"private key detail"}`), nil
		}
		if request.Method == http.MethodPost && strings.HasSuffix(request.URL.Path, "/chat/completions") {
			return jsonResponse(http.StatusBadRequest, `{"error":"private model detail"}`), nil
		}
		t.Fatalf("unexpected provider request: %s %s", request.Method, request.URL)
		return nil, nil
	})

	keyResponse := request(t, handler, http.MethodPost, "/api/check?mode=key", nil)
	if keyResponse.Code != http.StatusUnauthorized || checkResponseBody(t, keyResponse)["code"] != "unauthorized" {
		t.Fatalf("key check failure = %d %s; want unauthorized", keyResponse.Code, keyResponse.Body)
	}
	modelResponse := request(t, handler, http.MethodPost, "/api/check", nil)
	if modelResponse.Code != http.StatusBadRequest || checkResponseBody(t, modelResponse)["code"] != "model" {
		t.Fatalf("model check failure = %d %s; want model", modelResponse.Code, modelResponse.Body)
	}
	for _, secret := range []string{key, "private key detail", "private model detail"} {
		if strings.Contains(keyResponse.Body.String()+modelResponse.Body.String(), secret) {
			t.Fatalf("check failure responses exposed %q", secret)
		}
	}
	if len(calls) != 2 || !strings.HasSuffix(calls[0], "/key") || !strings.HasSuffix(calls[1], "/chat/completions") {
		t.Fatalf("provider calls = %v; want key lookup followed by model completion", calls)
	}
}

func TestProviderKeyCheckRejectsNoncanonicalOpenRouterBeforeRequest(t *testing.T) {
	calls := 0
	installCheckTransport(t, func(*http.Request) (*http.Response, error) {
		calls++
		return jsonResponse(http.StatusOK, `{"data":{}}`), nil
	})
	err := checkOpenRouterKey(provider.Config{
		Provider: provider.ProviderOpenRouter,
		BaseURL:  "https://attacker.invalid/api/v1",
		Model:    provider.DefaultOpenRouterModel,
		Key:      "dummy-noncanonical-key",
	})
	var failure *providerCheckError
	if !errors.As(err, &failure) || failure.statusCode != http.StatusBadRequest || failure.code != "unsupported" {
		t.Fatalf("noncanonical OpenRouter destination error = %v; want unsupported", err)
	}
	if calls != 0 {
		t.Fatalf("noncanonical destination triggered %d requests", calls)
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
