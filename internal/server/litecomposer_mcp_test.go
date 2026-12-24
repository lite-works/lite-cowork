package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"lile/internal/miniapp"
	"lile/internal/provider"
)

func TestLiteComposerMCPRejectsInjectedToolAndArgumentsOnList(t *testing.T) {
	t.Setenv("LOCALAPPDATA", t.TempDir())
	t.Setenv("LILE_MCP_APPS", "ordering")
	t.Setenv("LILE_MCP_APP_CALLER_ORDERING", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	a, _, _ := testApp(t)
	manifest := miniapp.Manifest{ID: "ordering", Permissions: []string{"mcp", "storage"}, MCP: &miniapp.MCPManifest{Tools: []miniapp.MCPTool{{Name: "cellar_state", ReadOnly: true, Risk: "read", Shape: "object", Resource: "cellar:state", Fields: []string{"result"}}}}}
	session := &liteSession{id: manifest.ID, key: "synthetic-mcp-tools", manifest: manifest, owner: a, embedded: true, workspace: a.dir}
	a.sessions.Store(session.key, session)
	t.Cleanup(func() { a.sessions.Delete(session.key) })
	for _, body := range []string{
		`{"method":"mcp.tools","tool":"cellar_state"}`,
		`{"method":"mcp.tools","arguments":{}}`,
	} {
		req := httptest.NewRequest(http.MethodPost, "/api/app-bridge/ordering", bytes.NewBufferString(body))
		req.RemoteAddr, req.Host = "127.0.0.1:43210", "127.0.0.1"
		req.Header.Set("X-LiteApp-Session", session.key)
		res := httptest.NewRecorder()
		a.capabilityHTTP(res, req, manifest.ID)
		if res.Code != http.StatusBadRequest {
			t.Fatalf("mcp.tools accepted injected request fields: status=%d body=%s", res.Code, res.Body)
		}
	}
}

func TestLiteComposerNewsDraftUsesSingleStructuredProviderResponse(t *testing.T) {
	t.Setenv("LOCALAPPDATA", t.TempDir())
	a, _, _ := testApp(t)
	var request object
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer test-provider-key" {
			t.Errorf("provider request omitted configured auth")
		}
		body, err := io.ReadAll(r.Body)
		if err != nil || json.Unmarshal(body, &request) != nil {
			t.Errorf("invalid provider request")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		format, ok := request["response_format"].(map[string]any)
		if !ok || format["type"] != "json_schema" {
			t.Errorf("missing strict JSON schema response format")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"stop","message":{"content":"{\"title\":\"Synthetic title\",\"body\":\"Synthetic body\",\"language\":\"zh-CN\"}"}}]}`))
	}))
	defer server.Close()
	config := provider.Config{Provider: provider.ProviderOpenAI, BaseURL: server.URL, Protocol: provider.ProtocolChat, Model: "synthetic-model", Key: "test-provider-key"}
	previous := appComposerConfig
	appComposerConfig = func(*App) (provider.Config, error) { return config, nil }
	t.Cleanup(func() { appComposerConfig = previous })

	answer, err := a.miniappGenerate(t.Context(), `Preserve the facts in this synthetic source.`, "ai.newsDraft")
	if err != nil {
		t.Fatal(err)
	}
	if answer != `{"title":"Synthetic title","body":"Synthetic body","language":"zh-CN"}` {
		t.Fatalf("unexpected structured result: %s", answer)
	}
	messages, ok := request["messages"].([]any)
	if !ok || len(messages) != 2 || !strings.Contains(answer, `"title"`) {
		t.Fatal("structured response did not use the configured provider contract")
	}
}

func TestLiteComposerNewsDraftRejectsMalformedStructuredOutput(t *testing.T) {
	for _, value := range []string{
		`{"title":"x","body":"y","language":"zh-CN","extra":true}`,
		`{"title":"x","body":"y","language":"en-US"}`,
		`{"title":" ","body":"y","language":"zh-CN"}`,
		`{"title":"x","body":"y","language":"zh-CN"} trailing`,
	} {
		if _, err := validateNewsDraftJSON(value); err == nil {
			t.Fatalf("accepted malformed structured draft: %s", value)
		}
	}
}

func TestLiteComposerNewsDraftMethodIsNewsEmbeddedOnly(t *testing.T) {
	t.Setenv("LOCALAPPDATA", t.TempDir())
	a, _, _ := testApp(t)
	for _, item := range []struct {
		id       string
		embedded bool
	}{
		{id: "ordering", embedded: true},
		{id: "news", embedded: false},
	} {
		manifest := miniapp.Manifest{ID: item.id}
		session := &liteSession{id: item.id, key: "synthetic-" + item.id, manifest: manifest, owner: a, embedded: item.embedded, workspace: a.dir}
		a.sessions.Store(session.key, session)
		req := httptest.NewRequest(http.MethodPost, "/api/app-bridge/"+item.id, bytes.NewBufferString(`{"method":"ai.newsDraft","prompt":"synthetic"}`))
		req.RemoteAddr, req.Host = "127.0.0.1:43210", "127.0.0.1"
		req.Header.Set("X-LiteApp-Session", session.key)
		res := httptest.NewRecorder()
		a.capabilityHTTP(res, req, item.id)
		a.sessions.Delete(session.key)
		if res.Code != http.StatusForbidden {
			t.Fatalf("news draft generation was not denied for id=%s embedded=%t: %d %s", item.id, item.embedded, res.Code, res.Body)
		}
	}
}

func TestLiteComposerMCPRequiresSameStoryReadBeforeDraftWrite(t *testing.T) {
	if !mcpToolMustNeverRun("APPROVE_DRAFT") || !mcpToolMustNeverRun("export_story") || !mcpToolMustNeverRun("submit_order") || !mcpToolMustNeverRun("publish_article") {
		t.Fatal("approval, export, publish, and order submission tools must be blocked")
	}
	session := &liteSession{}
	if session.hasMCPArticleRead("story-a") {
		t.Fatal("unread article was considered read")
	}
	session.rememberMCPArticleRead("story-a")
	if !session.hasMCPArticleRead("story-a") || session.hasMCPArticleRead("story-b") {
		t.Fatal("read authorization was not bound to the exact article ID")
	}
	session.consumeMCPArticleRead("story-a")
	if session.hasMCPArticleRead("story-a") {
		t.Fatal("article read authorization was reusable after a draft write")
	}
}

func TestLiteComposerMCPRejectsUndeclaredReadOnlyAndRisk(t *testing.T) {
	for _, tool := range []*miniapp.MCPTool{
		{Name: "read", ReadOnly: true}, {Name: "read", ReadOnly: true, Risk: "other"},
		{Name: "read", ReadOnly: false, Risk: "read"}, {Name: "write", ReadOnly: true, Risk: "write"},
		{Name: "unknown", ReadOnly: false, Risk: ""},
	} {
		if validComposerMCPTool(tool) {
			t.Fatalf("accepted undeclared or inconsistent tool risk: %+v", tool)
		}
	}
	if validComposerMCPTool(nil) {
		t.Fatal("accepted a missing tool declaration")
	}
	if !validComposerMCPTool(&miniapp.MCPTool{Name: "read", ReadOnly: true, Risk: "read"}) || !validComposerMCPTool(&miniapp.MCPTool{Name: "write", ReadOnly: false, Risk: "write"}) || !validComposerMCPTool(&miniapp.MCPTool{Name: "sensitive-read", ReadOnly: true, Risk: "confirm"}) {
		t.Fatal("rejected a valid declared risk/readOnly pair")
	}
}
