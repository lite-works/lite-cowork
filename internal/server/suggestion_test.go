package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"lile/internal/provider"
)

type suggestionRoundTripper func(*http.Request) (*http.Response, error)

func (f suggestionRoundTripper) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestDocumentSuggestionUsesGrantedSelectionOnly(t *testing.T) {
	a, _, _ := testApp(t)
	file := filepath.Join(t.TempDir(), "native.txt")
	if err := os.WriteFile(file, []byte("private surrounding document text"), 0600); err != nil {
		t.Fatal(err)
	}
	rec, err := a.rememberDocument(file, time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	storeProvider(t, a, provider.Config{Provider: "openrouter", Model: Model, Key: "synthetic-secret"})
	oldClient := suggestionHTTPClient
	t.Cleanup(func() { suggestionHTTPClient = oldClient })
	calls := 0
	suggestionHTTPClient = &http.Client{Transport: suggestionRoundTripper(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.Method != http.MethodPost || !strings.Contains(r.URL.String(), "openrouter.ai") || !strings.Contains(r.URL.String(), "/chat/completions") {
			t.Fatalf("unexpected upstream request: %s %s", r.Method, r.URL)
		}
		if r.Header.Get("Content-Type") != "application/json" || !headerHoldsKey(r, "synthetic-secret") {
			t.Fatalf("unexpected upstream headers: %v", r.Header)
		}
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Fatal(err)
		}
		var sent struct {
			Model    string `json:"model"`
			Messages []struct {
				Role    string `json:"role"`
				Content string `json:"content"`
			} `json:"messages"`
			MaxTokens  int    `json:"max_tokens"`
			ToolChoice string `json:"tool_choice"`
		}
		if err := json.Unmarshal(body, &sent); err != nil {
			t.Fatal(err)
		}
		if sent.Model != Model || len(sent.Messages) != 2 || sent.MaxTokens != 1024 || sent.ToolChoice != "none" {
			t.Fatalf("unexpected model request: %#v", sent)
		}
		joined := sent.Messages[0].Content + sent.Messages[1].Content
		if !strings.Contains(joined, "selected words") || !strings.Contains(joined, "make concise") || strings.Contains(joined, "private surrounding document text") || strings.Contains(joined, rec.ID) {
			t.Fatalf("unexpected data sent upstream: %q", joined)
		}
		return jsonResponse(http.StatusOK, `{"choices":[{"finish_reason":"stop","message":{"content":"Concise selected words"}}]}`), nil
	})}
	request := map[string]any{"documentId": rec.ID, "revision": "35ed2980-e294-4e44-b7d0-052a477117e0", "selection": "selected words", "instruction": "make concise", "kind": "text", "consent": true}
	w := invokeSuggestion(t, a, request)
	if w.Code != http.StatusOK {
		t.Fatalf("status %d: %s", w.Code, w.Body.String())
	}
	var result map[string]string
	if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if result["replacement"] != "Concise selected words" || result["revision"] != request["revision"] {
		t.Fatalf("result: %#v", result)
	}
	if repeated := invokeSuggestion(t, a, request); repeated.Code != http.StatusOK || calls != 1 {
		t.Fatalf("same request id was not reconciled: calls=%d response=%d %s", calls, repeated.Code, repeated.Body.String())
	}
	request["instruction"] = "different request"
	if changed := invokeSuggestion(t, a, request); changed.Code < 400 || calls != 1 {
		t.Fatalf("request id reused for changed input: calls=%d response=%d %s", calls, changed.Code, changed.Body.String())
	}
}

func TestDocumentSuggestionDropsStaleResult(t *testing.T) {
	a, _, _ := testApp(t)
	file := filepath.Join(t.TempDir(), "stale.txt")
	if err := os.WriteFile(file, []byte("draft"), 0600); err != nil {
		t.Fatal(err)
	}
	rec, err := a.rememberDocument(file, time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	storeProvider(t, a, provider.Config{Provider: "openrouter", Model: Model, Key: "synthetic-secret"})
	oldClient := suggestionHTTPClient
	t.Cleanup(func() { suggestionHTTPClient = oldClient })
	calls := 0
	suggestionHTTPClient = &http.Client{Transport: suggestionRoundTripper(func(r *http.Request) (*http.Response, error) {
		calls++
		if err := os.WriteFile(file, []byte("external edit"), 0600); err != nil {
			t.Fatal(err)
		}
		return jsonResponse(http.StatusOK, `{"choices":[{"finish_reason":"stop","message":{"content":"stale answer"}}]}`), nil
	})}
	req := map[string]any{"documentId": rec.ID, "revision": uuid.NewString(), "selection": "draft", "instruction": "edit", "kind": "text", "consent": true}
	for i := 0; i < 2; i++ {
		w := invokeSuggestion(t, a, req)
		if w.Code < 400 || strings.Contains(w.Body.String(), "stale answer") || calls != 1 {
			t.Fatalf("stale suggestion leaked: calls=%d status=%d", calls, w.Code)
		}
		req["reconcileOnly"] = true
	}
}

func TestDocumentSuggestionUsesStoredProviderKey(t *testing.T) {
	a, _, _ := testApp(t)
	key := "sk-or-v1-" + strings.Repeat("ab", 32)
	storeProvider(t, a, provider.Config{Provider: "openrouter", Model: Model, Key: key})
	file := filepath.Join(t.TempDir(), "native.txt")
	if err := os.WriteFile(file, []byte("surrounding private text"), 0600); err != nil {
		t.Fatal(err)
	}
	rec, err := a.rememberDocument(file, time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	oldClient := suggestionHTTPClient
	t.Cleanup(func() { suggestionHTTPClient = oldClient })
	suggestionHTTPClient = &http.Client{Transport: suggestionRoundTripper(func(r *http.Request) (*http.Response, error) {
		if !headerHoldsKey(r, key) {
			t.Fatal("stored provider key was not sent to the fake provider")
		}
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(body), key) || strings.Contains(string(body), rec.ID) || strings.Contains(string(body), "surrounding private text") {
			t.Fatal("credential or unselected document data leaked into provider payload")
		}
		return jsonResponse(http.StatusOK, `{"choices":[{"finish_reason":"stop","message":{"content":"edited selection"}}]}`), nil
	})}
	request := map[string]any{"documentId": rec.ID, "revision": "35ed2980-e294-4e44-b7d0-052a477117e0", "selection": "selected words", "instruction": "edit", "kind": "text", "consent": true}
	w := invokeSuggestion(t, a, request)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "edited selection") {
		t.Fatalf("suggestion failed: %d %s", w.Code, w.Body.String())
	}
}

func TestDocumentSuggestionRejectsWrongGrantAndUnsafeReplies(t *testing.T) {
	a, _, _ := testApp(t)
	file := filepath.Join(t.TempDir(), "native.txt")
	if err := os.WriteFile(file, []byte("document"), 0600); err != nil {
		t.Fatal(err)
	}
	rec, err := a.rememberDocument(file, time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	storeProvider(t, a, provider.Config{Provider: "openrouter", Model: Model, Key: "synthetic-secret"})
	oldClient := suggestionHTTPClient
	t.Cleanup(func() { suggestionHTTPClient = oldClient })
	calls := 0
	suggestionHTTPClient = &http.Client{Transport: suggestionRoundTripper(func(*http.Request) (*http.Response, error) {
		calls++
		return jsonResponse(http.StatusOK, `{"choices":[{"finish_reason":"stop","message":{"content":"=SUM(A1:A2)"}}]}`), nil
	})}
	request := map[string]any{"documentId": "11111111-1111-4111-8111-111111111111", "revision": "35ed2980-e294-4e44-b7d0-052a477117e0", "selection": "7", "instruction": "calculate", "kind": "number", "consent": true}
	if w := invokeSuggestion(t, a, request); w.Code < 400 {
		t.Fatalf("wrong document accepted: %s", w.Body.String())
	}
	request["documentId"] = rec.ID
	request["consent"] = false
	if w := invokeSuggestion(t, a, request); w.Code < 400 || calls != 0 {
		t.Fatal("no consent must not reach the provider")
	}
	request["consent"] = true
	if w := invokeSuggestion(t, a, request); w.Code < 400 || !strings.Contains(w.Body.String(), "single numeric literal") {
		t.Fatalf("formula accepted: %d %s", w.Code, w.Body.String())
	}
	if calls != 1 {
		t.Fatalf("upstream calls = %d", calls)
	}
}

func TestDocumentSuggestionExplainAllowsProseAndRejectsCode(t *testing.T) {
	a, _, _ := testApp(t)
	file := filepath.Join(t.TempDir(), "native.txt")
	if err := os.WriteFile(file, []byte("=A1+B1"), 0600); err != nil {
		t.Fatal(err)
	}
	rec, err := a.rememberDocument(file, time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	storeProvider(t, a, provider.Config{Provider: "openrouter", Model: Model, Key: "synthetic-secret"})
	oldClient := suggestionHTTPClient
	t.Cleanup(func() { suggestionHTTPClient = oldClient })
	calls := 0
	suggestionHTTPClient = &http.Client{Transport: suggestionRoundTripper(func(r *http.Request) (*http.Response, error) {
		calls++
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Fatal(err)
		}
		var sent struct {
			Messages []struct {
				Content string `json:"content"`
			} `json:"messages"`
		}
		if err := json.Unmarshal(body, &sent); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(sent.Messages[0].Content, "concise plain language") || strings.Contains(sent.Messages[0].Content, "no explanation") {
			t.Fatal("explain instruction was not applied")
		}
		content := "It adds the values in the two referenced cells."
		if calls > 1 {
			content = "```python\\nprint(1)\\n```"
		}
		return jsonResponse(http.StatusOK, `{"choices":[{"finish_reason":"stop","message":{"content":`+mustJSONString(t, content)+`}}]}`), nil
	})}
	request := map[string]any{"documentId": rec.ID, "revision": uuid.NewString(), "selection": "=A1+B1", "instruction": "explain", "kind": "explain", "consent": true}
	first := invokeSuggestion(t, a, request)
	if first.Code != http.StatusOK || !strings.Contains(first.Body.String(), "adds the values") {
		t.Fatalf("plain explanation rejected: %d %s", first.Code, first.Body.String())
	}
	request["requestId"] = uuid.NewString()
	second := invokeSuggestion(t, a, request)
	if second.Code < 400 || !strings.Contains(second.Body.String(), "executable content") || calls != 2 {
		t.Fatalf("code explanation accepted: calls=%d %d %s", calls, second.Code, second.Body.String())
	}
}

func TestDocumentSuggestionMapsProviderFailuresWithoutLeakingBody(t *testing.T) {
	a, _, _ := testApp(t)
	file := filepath.Join(t.TempDir(), "native.txt")
	if err := os.WriteFile(file, []byte("document"), 0600); err != nil {
		t.Fatal(err)
	}
	rec, err := a.rememberDocument(file, time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	storeProvider(t, a, provider.Config{Provider: "openrouter", Model: Model, Key: "synthetic-secret"})
	oldClient := suggestionHTTPClient
	t.Cleanup(func() { suggestionHTTPClient = oldClient })
	calls := 0
	suggestionHTTPClient = &http.Client{Transport: suggestionRoundTripper(func(*http.Request) (*http.Response, error) {
		calls++
		return jsonResponse(http.StatusPaymentRequired, `private provider details`), nil
	})}
	request := map[string]any{"documentId": rec.ID, "revision": "35ed2980-e294-4e44-b7d0-052a477117e0", "selection": "x", "instruction": "improve", "kind": "text", "consent": true}
	w := invokeSuggestion(t, a, request)
	if w.Code < 400 || !strings.Contains(w.Body.String(), "402") || strings.Contains(w.Body.String(), "private provider details") || strings.Contains(w.Body.String(), "synthetic-secret") {
		t.Fatalf("unsafe provider error response: %d %s", w.Code, w.Body.String())
	}
	if repeated := invokeSuggestion(t, a, request); repeated.Code < 400 || calls != 1 {
		t.Fatalf("failed request was resubmitted: calls=%d response=%d %s", calls, repeated.Code, repeated.Body.String())
	}
}

func TestDocumentSuggestionReconcileOnlyNeverStartsMissingRequest(t *testing.T) {
	a, _, _ := testApp(t)
	file := filepath.Join(t.TempDir(), "native.txt")
	if err := os.WriteFile(file, []byte("document"), 0600); err != nil {
		t.Fatal(err)
	}
	rec, err := a.rememberDocument(file, time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	storeProvider(t, a, provider.Config{Provider: "openrouter", Model: Model, Key: "synthetic-secret"})
	oldClient := suggestionHTTPClient
	t.Cleanup(func() { suggestionHTTPClient = oldClient })
	calls := 0
	suggestionHTTPClient = &http.Client{Transport: suggestionRoundTripper(func(*http.Request) (*http.Response, error) {
		calls++
		return jsonResponse(http.StatusOK, `{"choices":[{"finish_reason":"stop","message":{"content":"should not run"}}]}`), nil
	})}
	request := map[string]any{"documentId": rec.ID, "revision": uuid.NewString(), "requestId": uuid.NewString(), "reconcileOnly": true, "selection": "x", "instruction": "improve", "kind": "text", "consent": true}
	w := invokeSuggestion(t, a, request)
	if w.Code < 400 || !strings.Contains(w.Body.String(), "no longer available") || calls != 0 {
		t.Fatalf("missing reconcile started a provider call: calls=%d status=%d %s", calls, w.Code, w.Body.String())
	}
}

func invokeSuggestion(t *testing.T, a *App, request map[string]any) *httptest.ResponseRecorder {
	t.Helper()
	if request["requestId"] == nil {
		request["requestId"] = uuid.NewString()
	}
	body, err := json.Marshal(request)
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest(http.MethodPost, "/api/documents/suggest", strings.NewReader(string(body)))
	r.RemoteAddr, r.Host = "127.0.0.1:43210", "127.0.0.1"
	w := httptest.NewRecorder()
	a.Handler(os.DirFS(t.TempDir())).ServeHTTP(w, r)
	return w
}

func jsonResponse(status int, body string) *http.Response {
	return &http.Response{StatusCode: status, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}
}

func mustJSONString(t *testing.T, value string) string {
	t.Helper()
	b, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestSuggestionFailsClosedWithoutRetries(t *testing.T) {
	old := suggestionHTTPClient
	t.Cleanup(func() { suggestionHTTPClient = old })
	for _, tc := range []struct {
		name string
		code int
		body string
	}{
		{"unauthorized", 401, "private"}, {"credits", 402, "private"}, {"limit", 429, "private"},
		{"service", 503, "private"}, {"redirect", 302, "private"}, {"interrupted", 200, `{"choices":[`},
		{"oversized", 200, strings.Repeat("x", suggestionMaxResponse+1)},
		{"truncated", 200, `{"choices":[{"finish_reason":"length","message":{"content":"25"}}]}`},
		{"tool", 200, `{"choices":[{"finish_reason":"stop","message":{"tool_calls":[{}],"content":"25"}}]}`},
		{"overflow", 200, `{"choices":[{"finish_reason":"stop","message":{"content":"1e9999"}}]}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			suggestionHTTPClient = &http.Client{Transport: suggestionRoundTripper(func(*http.Request) (*http.Response, error) {
				calls++
				return jsonResponse(tc.code, tc.body), nil
			})}
			got, err := requestSuggestion(context.Background(), openRouterConfig(t, "secret"), "20", "add five", "number")
			if calls != 1 || err == nil || got != "" || strings.Contains(err.Error(), "private") || strings.Contains(err.Error(), "secret") {
				t.Fatal("unsafe, incomplete or retried suggestion")
			}
		})
	}
	for _, stop := range []error{context.Canceled, context.DeadlineExceeded} {
		ctx, cancel := context.WithCancel(context.Background())
		if stop == context.DeadlineExceeded {
			cancel()
			ctx, cancel = context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
		}
		cancel()
		suggestionHTTPClient = &http.Client{Transport: suggestionRoundTripper(func(r *http.Request) (*http.Response, error) {
			return nil, r.Context().Err()
		})}
		if got, err := requestSuggestion(ctx, openRouterConfig(t, "secret"), "20", "add five", "number"); err == nil || got != "" {
			t.Fatal("returned a cancelled proposal")
		}
	}
}
