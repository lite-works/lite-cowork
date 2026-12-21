package server

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"testing/fstest"

	"lile/internal/miniapp"
	"lile/internal/provider"
)

// signedPackage builds a signed application package and returns its bytes.
func signedPackage(t *testing.T, id string, permissions []string) ([]byte, ed25519.PublicKey) {
	t.Helper()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	if err = os.MkdirAll(filepath.Join(root, "dist"), 0700); err != nil {
		t.Fatal(err)
	}
	page := []byte("<!doctype html><title>app</title><h1>app</h1>")
	if err = os.WriteFile(filepath.Join(root, "dist", "index.html"), page, 0600); err != nil {
		t.Fatal(err)
	}
	manifest := miniapp.Manifest{
		ID:          id,
		Version:     "1.0.0",
		Name:        map[string]string{"en": "Example", "zh": "示例"},
		Description: map[string]string{"en": "A demo", "zh": "演示"},
		Permissions: permissions,
	}
	data, err := miniapp.Pack(root, manifest, private)
	if err != nil {
		t.Fatal(err)
	}
	return data, public
}

// trustPackage points the package verifier at the key of the test package.
func trustPackage(t *testing.T, public ed25519.PublicKey) {
	t.Helper()
	old := miniapp.PublicKeyHex
	miniapp.PublicKeyHex = hex.EncodeToString(public)
	t.Cleanup(func() { miniapp.PublicKeyHex = old })
}

// managerRequest sends one local request with optional headers and a raw body.
func managerRequest(t *testing.T, h http.Handler, method, target string, headers map[string]string, body []byte) *httptest.ResponseRecorder {
	t.Helper()
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req := httptest.NewRequest(method, target, reader)
	req.RemoteAddr = "127.0.0.1:43210"
	req.Host = "127.0.0.1"
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}

// managerTicket returns the launch ticket the host issued for the manager.
func managerTicket(t *testing.T, a *App) string {
	t.Helper()
	var ticket string
	a.appLaunches.Range(func(key, value any) bool {
		ticket = key.(string)
		return false
	})
	if ticket == "" {
		t.Fatal("no launch ticket was issued")
	}
	return ticket
}

// TestManagerTicketIsSingleUseAndScoped proves that the launch ticket opens
// one window only and that the window stays inside the scope of its ticket.
func TestManagerTicketIsSingleUseAndScoped(t *testing.T) {
	t.Setenv("LOCALAPPDATA", t.TempDir())
	a, _, h := testApp(t)
	data, public := signedPackage(t, "news", []string{"storage"})
	trustPackage(t, public)

	var ticket string
	a.OpenManager = func(value string) error {
		ticket = value
		return nil
	}
	// The application of the scope is installed before the window opens.
	a.miniappsMu.Lock()
	if _, err := a.installPackage(data); err != nil {
		a.miniappsMu.Unlock()
		t.Fatal(err)
	}
	a.miniappsMu.Unlock()
	opened := request(t, h, "POST", "/api/apps/manager", map[string]string{"appId": "news"})
	if opened.Code != 200 || ticket == "" {
		t.Fatalf("manager did not open: %d %s", opened.Code, opened.Body.String())
	}
	claim := managerRequest(t, h, "POST", "/api/liteapp/claim", map[string]string{"X-LiteApp-Launch": ticket}, nil)
	if claim.Code != 200 {
		t.Fatalf("claim failed: %d %s", claim.Code, claim.Body.String())
	}
	var launched struct {
		AppID  string `json:"appId"`
		Window string `json:"window"`
	}
	if err := json.Unmarshal(claim.Body.Bytes(), &launched); err != nil {
		t.Fatal(err)
	}
	if launched.AppID != "news" || launched.Window == "" {
		t.Fatalf("unexpected claim: %s", claim.Body.String())
	}
	// The ticket is consumed by the first claim.
	again := managerRequest(t, h, "POST", "/api/liteapp/claim", map[string]string{"X-LiteApp-Launch": ticket}, nil)
	if again.Code == 200 {
		t.Fatal("a launch ticket opened a second window")
	}

	// The window carries a scope. An application outside that scope stays
	// closed, even on this computer.
	outside := managerRequest(t, h, "POST", "/api/liteapp/open",
		map[string]string{"X-LiteApp-Window": launched.Window, "Content-Type": "application/json"},
		[]byte(`{"id":"other"}`))
	if outside.Code == 200 {
		t.Fatal("a window opened an application outside its scope")
	}

	// The application of the scope opens with its own session.
	open := managerRequest(t, h, "POST", "/api/liteapp/open",
		map[string]string{"X-LiteApp-Window": launched.Window, "Content-Type": "application/json"},
		[]byte(`{"id":"news"}`))
	if open.Code != 200 {
		t.Fatalf("open failed: %d %s", open.Code, open.Body.String())
	}
	var launch struct {
		Session string `json:"session"`
		URL     string `json:"url"`
	}
	if err := json.Unmarshal(open.Body.Bytes(), &launch); err != nil {
		t.Fatal(err)
	}
	if launch.Session == "" || launch.URL == "" {
		t.Fatalf("unexpected launch: %s", open.Body.String())
	}
}

// TestManagerCapabilitiesNeedALiveSession proves that the capabilities of an
// application belong to its session and that the session ends on request.
func TestManagerCapabilitiesNeedALiveSession(t *testing.T) {
	t.Setenv("LOCALAPPDATA", t.TempDir())
	a, state, h := testApp(t)
	data, public := signedPackage(t, "news", []string{"storage", "base"})
	trustPackage(t, public)

	a.OpenManager = func(string) error { return nil }
	if err := a.openManager("news"); err != nil {
		t.Fatal(err)
	}
	claim := managerRequest(t, h, "POST", "/api/liteapp/claim", map[string]string{"X-LiteApp-Launch": managerTicket(t, a)}, nil)
	if claim.Code != 200 {
		t.Fatalf("claim failed: %d %s", claim.Code, claim.Body.String())
	}
	var launched struct {
		Window string `json:"window"`
	}
	if err := json.Unmarshal(claim.Body.Bytes(), &launched); err != nil {
		t.Fatal(err)
	}
	install := managerRequest(t, h, "POST", "/api/miniapps",
		map[string]string{"X-LiteApp-Window": launched.Window, "Content-Type": "application/octet-stream"}, data)
	if install.Code != 200 {
		t.Fatalf("install failed: %d %s", install.Code, install.Body.String())
	}
	installedHash := appHash("news")
	if installedHash == "" {
		t.Fatal("installed signed package has no digest")
	}
	open := managerRequest(t, h, "POST", "/api/liteapp/open",
		map[string]string{"X-LiteApp-Window": launched.Window, "Content-Type": "application/json"},
		[]byte(`{"id":"news"}`))
	if open.Code != 200 {
		t.Fatalf("open failed: %d %s", open.Code, open.Body.String())
	}
	var launch struct {
		Session string `json:"session"`
	}
	if err := json.Unmarshal(open.Body.Bytes(), &launch); err != nil {
		t.Fatal(err)
	}

	// Without the session of the application the capability route stays
	// closed.
	anonymous := managerRequest(t, h, "POST", "/api/app-bridge/news",
		map[string]string{"Content-Type": "application/json"}, []byte(`{"method":"storage.get","key":"a"}`))
	if anonymous.Code != http.StatusNotFound {
		t.Fatalf("capability call without a session returned %d", anonymous.Code)
	}
	saved := managerRequest(t, h, "POST", "/api/app-bridge/news",
		map[string]string{"X-LiteApp-Session": launch.Session, "Content-Type": "application/json"},
		[]byte(`{"method":"storage.set","key":"a","value":{"count":1}}`))
	if saved.Code != 200 {
		t.Fatalf("storage.set failed: %d %s", saved.Code, saved.Body.String())
	}
	read := managerRequest(t, h, "POST", "/api/app-bridge/news",
		map[string]string{"X-LiteApp-Session": launch.Session, "Content-Type": "application/json"},
		[]byte(`{"method":"storage.get","key":"a"}`))
	if read.Code != 200 || !bytes.Contains(read.Body.Bytes(), []byte(`"count":1`)) {
		t.Fatalf("storage.get failed: %d %s", read.Code, read.Body.String())
	}
	var baseCalls atomic.Int32
	providerServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		baseCalls.Add(1)
		if req.Method != http.MethodPost || req.URL.Path != "/v1/chat/completions" {
			t.Errorf("provider request = %s %s", req.Method, req.URL.Path)
		}
		if req.Header.Get("Authorization") != "" {
			t.Errorf("no-auth provider received authorization header %q", req.Header.Get("Authorization"))
		}
		body, err := io.ReadAll(req.Body)
		if err != nil {
			t.Errorf("read provider request: %v", err)
		}
		if !strings.Contains(string(body), `"content":"Summarize saved business notes"`) || !strings.Contains(string(body), `"tool_choice":"none"`) || strings.Contains(string(body), `"tools"`) {
			t.Errorf("unexpected signed app base payload: %s", body)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"finish_reason":"stop","message":{"content":"Generated signed app summary"}}]}`)
	}))
	defer providerServer.Close()
	configured := request(t, h, http.MethodPost, "/api/settings", map[string]any{
		"provider": "openai", "baseUrl": providerServer.URL + "/v1", "protocol": "chat", "model": "synthetic-test", "auth": "bearer", "noAuth": true,
	})
	if configured.Code != http.StatusOK {
		t.Fatalf("configure local synthetic provider: %d %s", configured.Code, configured.Body.String())
	}
	generated := managerRequest(t, h, "POST", "/api/app-bridge/news",
		map[string]string{"X-LiteApp-Session": launch.Session, "Content-Type": "application/json"},
		[]byte(`{"method":"base.generateText","prompt":"Summarize saved business notes"}`))
	if generated.Code != http.StatusOK || !bytes.Contains(generated.Body.Bytes(), []byte(`"value":"Generated signed app summary"`)) || baseCalls.Load() != 1 {
		t.Fatalf("base.generateText failed: %d %s (calls %d)", generated.Code, generated.Body.String(), baseCalls.Load())
	}
	// A permission the application never asked for stays closed.
	denied := managerRequest(t, h, "POST", "/api/app-bridge/news",
		map[string]string{"X-LiteApp-Session": launch.Session, "Content-Type": "application/json"},
		[]byte(`{"method":"request","url":"https://example.com"}`))
	if denied.Code != http.StatusForbidden {
		t.Fatalf("unpermitted capability returned %d", denied.Code)
	}

	closed := managerRequest(t, h, "POST", "/api/liteapp/close",
		map[string]string{"X-LiteApp-Session": launch.Session}, nil)
	if closed.Code != 204 {
		t.Fatalf("close failed: %d %s", closed.Code, closed.Body.String())
	}
	after := managerRequest(t, h, "POST", "/api/app-bridge/news",
		map[string]string{"X-LiteApp-Session": launch.Session, "Content-Type": "application/json"},
		[]byte(`{"method":"storage.get","key":"a"}`))
	if after.Code == 200 {
		t.Fatal("a closed session still reached the capabilities")
	}
	if err := a.Close(); err != nil {
		t.Fatal(err)
	}
	// Restart the host on the same durable state directory. The signed package
	// and the operator's saved business data must survive, while the old live
	// session stays closed.
	a, err := Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = a.Close() })
	h = a.Handler(fstest.MapFS{})
	staleSession := managerRequest(t, h, "POST", "/api/app-bridge/news",
		map[string]string{"X-LiteApp-Session": launch.Session, "Content-Type": "application/json"}, []byte(`{"method":"storage.get","key":"a"}`))
	if staleSession.Code != http.StatusNotFound {
		t.Fatalf("pre-restart session returned %d after restart: %s", staleSession.Code, staleSession.Body.String())
	}
	persisted, err := os.ReadFile(filepath.Join(a.miniappRoot("news"), "package.liteapp"))
	if err != nil || !bytes.Equal(persisted, data) || appHash("news") != installedHash {
		t.Fatalf("signed package did not persist across host restart: %v", err)
	}
	manifest, _, err := miniapp.Verify(persisted)
	if err != nil || manifest.ID != "news" {
		t.Fatalf("persisted package failed signature verification: manifest=%q err=%v", manifest.ID, err)
	}
	a.OpenManager = func(string) error { return nil }
	if err := a.openManager("news"); err != nil {
		t.Fatal(err)
	}
	restartedClaim := managerRequest(t, h, "POST", "/api/liteapp/claim", map[string]string{"X-LiteApp-Launch": managerTicket(t, a)}, nil)
	if restartedClaim.Code != http.StatusOK {
		t.Fatalf("restarted manager claim failed: %d %s", restartedClaim.Code, restartedClaim.Body.String())
	}
	var restartedWindow struct {
		Window string `json:"window"`
	}
	if err := json.Unmarshal(restartedClaim.Body.Bytes(), &restartedWindow); err != nil || restartedWindow.Window == "" {
		t.Fatalf("invalid restarted manager claim: %s err=%v", restartedClaim.Body.String(), err)
	}
	restartedOpen := managerRequest(t, h, "POST", "/api/liteapp/open",
		map[string]string{"X-LiteApp-Window": restartedWindow.Window, "Content-Type": "application/json"}, []byte(`{"id":"news"}`))
	if restartedOpen.Code != http.StatusOK {
		t.Fatalf("reopened app failed: %d %s", restartedOpen.Code, restartedOpen.Body.String())
	}
	var reopenedSession struct {
		Session string `json:"session"`
	}
	if err := json.Unmarshal(restartedOpen.Body.Bytes(), &reopenedSession); err != nil || reopenedSession.Session == "" {
		t.Fatalf("invalid reopened app session: %s err=%v", restartedOpen.Body.String(), err)
	}
	restored := managerRequest(t, h, "POST", "/api/app-bridge/news",
		map[string]string{"X-LiteApp-Session": reopenedSession.Session, "Content-Type": "application/json"}, []byte(`{"method":"storage.get","key":"a"}`))
	if restored.Code != http.StatusOK || !bytes.Contains(restored.Body.Bytes(), []byte(`"count":1`)) {
		t.Fatalf("saved business data did not survive host restart: %d %s", restored.Code, restored.Body.String())
	}
}

// TestManagerReviewAndInstallOfAPackage proves that a package handed to the
// host is verified before the manager offers it for review.
func TestManagerReviewAndInstallOfAPackage(t *testing.T) {
	t.Setenv("LOCALAPPDATA", t.TempDir())
	a, _, h := testApp(t)
	data, public := signedPackage(t, "news", []string{"storage"})
	trustPackage(t, public)

	path := filepath.Join(t.TempDir(), "news.liteapp")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	a.OpenManager = func(string) error { return nil }
	opened := request(t, h, "POST", "/api/apps/manager", map[string]string{"package": path})
	if opened.Code != 200 {
		t.Fatalf("manager did not open: %d %s", opened.Code, opened.Body.String())
	}
	claim := managerRequest(t, h, "POST", "/api/liteapp/claim", map[string]string{"X-LiteApp-Launch": managerTicket(t, a)}, nil)
	if claim.Code != 200 {
		t.Fatalf("claim failed: %d %s", claim.Code, claim.Body.String())
	}
	var launched struct {
		Pending string `json:"pending"`
		Preview struct {
			ID string `json:"id"`
		} `json:"preview"`
		Window string `json:"window"`
	}
	if err := json.Unmarshal(claim.Body.Bytes(), &launched); err != nil {
		t.Fatal(err)
	}
	if launched.Pending == "" || launched.Preview.ID != "news" {
		t.Fatalf("unexpected review: %s", claim.Body.String())
	}
	install := managerRequest(t, h, "POST", "/api/liteapp/install",
		map[string]string{"X-LiteApp-Window": launched.Window, "X-LiteApp-Pending": launched.Pending}, nil)
	if install.Code != 200 {
		t.Fatalf("install failed: %d %s", install.Code, install.Body.String())
	}
	list := managerRequest(t, h, "GET", "/api/miniapps", map[string]string{"X-LiteApp-Window": launched.Window}, nil)
	if list.Code != 200 || !bytes.Contains(list.Body.Bytes(), []byte(`"news"`)) {
		t.Fatalf("installed app missing: %d %s", list.Code, list.Body.String())
	}
}

// TestManagerAgentActionsUseTheHostService proves that the composer overlay
// of an application runs on the AI service of the host and that the answer
// holds the requested action only.
func TestManagerAgentActionsUseTheHostService(t *testing.T) {
	t.Setenv("LOCALAPPDATA", t.TempDir())
	a, _, _ := testApp(t)
	seen := new(string)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		*seen = string(body)
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(string(body), `"dispatch"`) {
			_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"tool_calls","message":{"content":"","tool_calls":[{"function":{"name":"dispatch","arguments":"{\"type\":\"tool\",\"name\":\"draft_story\",\"args\":{\"title\":\"t\"},\"maxWrites\":1}"}}]}}]}`))
			return
		}
		_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"stop","message":{"content":"a plain answer"}}]}`))
	}))
	defer server.Close()
	config := provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  server.URL,
		Protocol: provider.ProtocolChat,
		Model:    "test-model",
		Key:      "secret-key",
	}
	previous := appComposerConfig
	appComposerConfig = func(*App) (provider.Config, error) { return config, nil }
	t.Cleanup(func() { appComposerConfig = previous })

	answer, err := a.miniappGenerate(t.Context(), "write a story", "ai.generate")
	if err != nil {
		t.Fatal(err)
	}
	if answer != "a plain answer" {
		t.Fatalf("unexpected answer: %q", answer)
	}
	if !strings.Contains(*seen, "write a story") {
		t.Fatalf("the prompt did not reach the service: %s", *seen)
	}
	action, err := a.miniappGenerate(t.Context(), "draft the story", "ai.agent")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(action, `"draft_story"`) || !strings.Contains(action, `"maxWrites":1`) {
		t.Fatalf("unexpected action: %s", action)
	}
	if !strings.Contains(*seen, `"tool_choice"`) || !strings.Contains(*seen, "dispatch") {
		t.Fatalf("the action call asked for no single action: %s", *seen)
	}
}

// TestManagerReplyUsesTheHostService proves that the final answer of the
// composer overlay holds the message of the host service and nothing else.
func TestManagerReplyUsesTheHostService(t *testing.T) {
	t.Setenv("LOCALAPPDATA", t.TempDir())
	a, _, _ := testApp(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"tool_calls","message":{"content":"","tool_calls":[{"function":{"name":"respond","arguments":"{\"message\":\"the store is closed\"}"}}]}}]}`))
	}))
	defer server.Close()
	config := provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  server.URL,
		Protocol: provider.ProtocolChat,
		Model:    "test-model",
		Key:      "secret-key",
	}
	previous := appComposerConfig
	appComposerConfig = func(*App) (provider.Config, error) { return config, nil }
	t.Cleanup(func() { appComposerConfig = previous })

	answer, err := a.miniappGenerate(t.Context(), "summarise the results", "ai.reply")
	if err != nil {
		t.Fatal(err)
	}
	var reply struct {
		Type    string `json:"type"`
		Message string `json:"message"`
	}
	if err = json.Unmarshal([]byte(answer), &reply); err != nil {
		t.Fatal(err)
	}
	if reply.Type != "reply" || reply.Message != "the store is closed" {
		t.Fatalf("unexpected reply: %s", answer)
	}
}

func TestBaseGenerateTextPermissionAndLimits(t *testing.T) {
	a, _, _ := testApp(t)
	manifest := miniapp.Manifest{ID: "base-probe", Permissions: []string{"ai"}}
	session := &liteSession{id: manifest.ID, key: "synthetic-base-session", manifest: manifest, owner: a}
	a.sessions.Store(session.key, session)
	call := func(prompt string) *httptest.ResponseRecorder {
		t.Helper()
		body, err := json.Marshal(map[string]string{"method": "base.generateText", "prompt": prompt})
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, "/api/app-bridge/"+manifest.ID, bytes.NewReader(body))
		req.RemoteAddr = "127.0.0.1:43210"
		req.Host = "127.0.0.1"
		req.Header.Set("X-LiteApp-Session", session.key)
		res := httptest.NewRecorder()
		a.capabilityHTTP(res, req, manifest.ID)
		return res
	}
	if res := call("Use only supplied facts"); res.Code != http.StatusForbidden {
		t.Fatalf("base.generateText with ai but no base permission = %d %s", res.Code, res.Body)
	}

	manifest.Permissions = []string{"base"}
	session.manifest = manifest
	config := provider.Config{Provider: provider.ProviderOpenRouter, BaseURL: "https://openrouter.ai/api/v1", Model: "openai/gpt-4o-mini", Key: "synthetic-provider-key"}
	previousConfig, previousClient := appComposerConfig, appComposerClient
	appComposerConfig = func(*App) (provider.Config, error) { return config, nil }
	calls := 0
	appComposerClient = &http.Client{Transport: suggestionRoundTripper(func(req *http.Request) (*http.Response, error) {
		calls++
		if req.Header.Get("Authorization") != "Bearer synthetic-provider-key" {
			t.Fatalf("authorization = %q", req.Header.Get("Authorization"))
		}
		body, err := io.ReadAll(req.Body)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(body), `"content":"Use only supplied facts"`) || !strings.Contains(string(body), `"tool_choice":"none"`) || strings.Contains(string(body), `"tools"`) {
			t.Fatalf("unexpected base generation payload: %s", body)
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"choices":[{"finish_reason":"stop","message":{"content":"Generated text"}}]}`)), Header: make(http.Header)}, nil
	})}
	t.Cleanup(func() { appComposerConfig, appComposerClient = previousConfig, previousClient })
	if res := call("Use only supplied facts"); res.Code != http.StatusOK || !strings.Contains(res.Body.String(), `"value":"Generated text"`) {
		t.Fatalf("base.generateText with permission = %d %s", res.Code, res.Body)
	}
	if res := call(strings.Repeat("x", 64001)); res.Code != http.StatusBadGateway {
		t.Fatalf("oversized base prompt = %d %s", res.Code, res.Body)
	}
	if calls != 1 {
		t.Fatalf("provider calls = %d, want only the authorized bounded request", calls)
	}
}

func TestCleanProfileDesktopLaunches(t *testing.T) {
	t.Setenv("LOCALAPPDATA", t.TempDir())
	a, _, h := testApp(t)
	var ticket string
	a.OpenManager = func(value string) error { ticket = value; return nil }
	state := request(t, h, "GET", "/api/state", nil)
	var flags struct{ AppsAvailable bool }
	if json.Unmarshal(state.Body.Bytes(), &flags) != nil || !flags.AppsAvailable {
		t.Fatal("desktop manager was not advertised")
	}
	data, public := signedPackage(t, "news", []string{"storage"})
	trustPackage(t, public)
	path := filepath.Join(t.TempDir(), "News.liteapp")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"", "News.liteapp", path + ".exe"} {
		if request(t, h, "POST", "/api/apps/package", map[string]string{"path": bad}).Code == 200 || ticket != "" {
			t.Fatal("invalid package launch", bad)
		}
	}
	remote := httptest.NewRequest("POST", "/api/apps/package", bytes.NewReader(mustJSONLaunch(t, path)))
	remote.Host = "127.0.0.1"
	remote.RemoteAddr = "192.0.2.1:54321"
	w := httptest.NewRecorder()
	h.ServeHTTP(w, remote)
	if w.Code == 200 || ticket != "" {
		t.Fatal("remote package launch")
	}
	opened := request(t, h, "POST", "/api/apps/package", map[string]string{"path": path})
	if opened.Code != 200 || ticket == "" {
		t.Fatal(opened.Body.String())
	}
	claim := managerRequest(t, h, "POST", "/api/liteapp/claim", map[string]string{"X-LiteApp-Launch": ticket}, nil)
	var review struct{ Pending, Window string }
	if claim.Code != 200 || json.Unmarshal(claim.Body.Bytes(), &review) != nil || review.Pending == "" {
		t.Fatal(claim.Body.String())
	}
	install := managerRequest(t, h, "POST", "/api/liteapp/install", map[string]string{"X-LiteApp-Window": review.Window, "X-LiteApp-Pending": review.Pending}, nil)
	if install.Code != 200 {
		t.Fatal(install.Body.String())
	}
	for _, id := range []string{"", "news"} {
		ticket = ""
		opened = request(t, h, "POST", "/api/apps/open", map[string]string{"appId": id})
		target, ok := a.appLaunches.Load(ticket)
		if opened.Code != 200 || !ok || target != id {
			t.Fatalf("target %q: %v %s", id, target, opened.Body.String())
		}
	}
}
func mustJSONLaunch(t *testing.T, path string) []byte {
	t.Helper()
	body, err := json.Marshal(map[string]string{"path": path})
	if err != nil {
		t.Fatal(err)
	}
	return body
}

func TestManagerLibraryRotatesScopedWindow(t *testing.T) {
	t.Setenv("LOCALAPPDATA", t.TempDir())
	a, _, h := testApp(t)
	data, pub := signedPackage(t, "news", []string{"storage"})
	trustPackage(t, pub)
	if _, err := a.installPackage(data); err != nil {
		t.Fatal(err)
	}
	a.windows.Store("old", "ordering")
	a.windows.Store("other", "news")
	a.pendingPackages.Store("old:package", data)
	open := func(window string) *httptest.ResponseRecorder {
		return managerRequest(t, h, "POST", "/api/liteapp/open", map[string]string{"X-LiteApp-Window": window}, []byte(`{"id":"news"}`))
	}
	if open("old").Code == 200 {
		t.Fatal("opened another installed app without navigation")
	}
	other := open("other")
	if other.Code != 200 {
		t.Fatal(other.Body.String())
	}
	t.Cleanup(func() { a.stopSessions("") })
	var otherSession struct{ Session string }
	if err := json.Unmarshal(other.Body.Bytes(), &otherSession); err != nil {
		t.Fatal(err)
	}
	const path = "/api/liteapp/library"
	nav := func(window string) *httptest.ResponseRecorder {
		return managerRequest(t, h, "POST", path, map[string]string{"X-LiteApp-Window": window}, nil)
	}
	for _, window := range []string{"", "unknown", otherSession.Session} {
		if nav(window).Code != 403 {
			t.Fatalf("accepted invalid window %q", window)
		}
	}
	remote := httptest.NewRequest("POST", path, nil)
	remote.Header.Set("X-LiteApp-Window", "old")
	rejected := httptest.NewRecorder()
	h.ServeHTTP(rejected, remote)
	if rejected.Code == 200 {
		t.Fatal("remote navigation allowed")
	}
	if managerRequest(t, h, "GET", path, map[string]string{"X-LiteApp-Window": "old"}, nil).Code == 200 {
		t.Fatal("GET allowed")
	}
	w := nav("old")
	var response struct{ Window string }
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &response) != nil || response.Window == "" || response.Window == "old" {
		t.Fatalf("rotation failed: %d %s", w.Code, w.Body.String())
	}
	if nav("old").Code != 403 || open("old").Code != 403 {
		t.Fatal("old window reused")
	}
	if _, ok := a.pendingPackages.Load("old:package"); ok {
		t.Fatal("pending package survived rotation")
	}
	active := open(response.Window)
	var opened struct{ Session string }
	if active.Code != 200 || json.Unmarshal(active.Body.Bytes(), &opened) != nil || opened.Session == "" {
		t.Fatalf("open after rotation: %s", active.Body.String())
	}
	if nav(response.Window).Code != 200 {
		t.Fatal("second navigation failed")
	}
	if _, ok := a.sessions.Load(opened.Session); ok {
		t.Fatal("app still active after library navigation")
	}
	if _, ok := a.sessions.Load(otherSession.Session); !ok {
		t.Fatal("unrelated window lost its session")
	}
}
