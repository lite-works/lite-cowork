package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestDebugMCPIsExplicitlyEnabledAndWorkspaceBound(t *testing.T) {
	a, _, h := testApp(t)
	project, err := a.add(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	root, err := a.root(project.ID)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "stock.csv")
	if err = os.WriteFile(path, []byte("sku,qty\nA1,2\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if w := request(t, h, http.MethodGet, "/api/dev-mcp/state?workspace="+url.QueryEscape(project.ID), nil); w.Code != http.StatusNotFound {
		t.Fatalf("default-off endpoint status=%d body=%s", w.Code, w.Body)
	}
	if err = a.EnableDebugMCP(project.ID); err != nil {
		t.Fatal(err)
	}
	if w := request(t, h, http.MethodGet, "/api/dev-mcp/state?workspace=other", nil); w.Code != http.StatusBadRequest {
		t.Fatalf("wrong workspace status=%d body=%s", w.Code, w.Body)
	}
	for _, path := range []string{`..\outside.txt`, `../outside.txt`, `%2e%2e/outside.txt`} {
		w := request(t, h, http.MethodPost, "/api/dev-mcp/command?workspace="+url.QueryEscape(project.ID), map[string]string{"action": "navigate", "path": path})
		if w.Code != http.StatusBadRequest {
			t.Fatalf("path %q status=%d body=%s", path, w.Code, w.Body)
		}
	}

	response := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		response <- request(t, h, http.MethodPost, "/api/dev-mcp/command?workspace="+url.QueryEscape(project.ID), map[string]string{"action": "screenshot"})
	}()
	var command map[string]any
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		w := request(t, h, http.MethodGet, "/api/dev-mcp/pending?workspace="+url.QueryEscape(project.ID), nil)
		if w.Code == http.StatusOK {
			_ = json.Unmarshal(w.Body.Bytes(), &command)
		}
		if command["command"] != nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	item, ok := command["command"].(map[string]any)
	if !ok {
		t.Fatal("MCP command was not delivered to the app UI poll")
	}
	id, _ := item["id"].(string)
	if id == "" || item["action"] != "screenshot" {
		t.Fatalf("pending command=%#v", item)
	}
	png := []byte("\x89PNG\r\n\x1a\nsynthetic")
	ack := map[string]any{"id": id, "state": map[string]any{"workspace": project.ID, "page": "file-preview", "stateVersion": 5, "timestamp": "2026-12-23T00:00:00Z"}, "png": base64.StdEncoding.EncodeToString(png)}
	if w := request(t, h, http.MethodPost, "/api/dev-mcp/ack?workspace="+url.QueryEscape(project.ID), ack); w.Code != http.StatusOK {
		t.Fatalf("ack status=%d body=%s", w.Code, w.Body)
	}
	select {
	case w := <-response:
		if w.Code != http.StatusOK {
			t.Fatalf("command status=%d body=%s", w.Code, w.Body)
		}
		var got map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		if got["png"] != base64.StdEncoding.EncodeToString(png) {
			t.Fatalf("PNG response mismatch: %#v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("MCP command did not receive UI acknowledgement")
	}
}

func TestDebugMCPRequestCancellationClearsPendingAndRejectsLateAck(t *testing.T) {
	a, _, h := testApp(t)
	project, err := a.add(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err = a.EnableDebugMCP(project.ID); err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(h)
	defer ts.Close()

	ctx, cancel := context.WithCancel(context.Background())
	body := []byte(`{"action":"navigate_page","destination":"deliveries"}`)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/api/dev-mcp/command?workspace="+url.QueryEscape(project.ID), bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		_, _ = http.DefaultClient.Do(req)
	}()

	var item map[string]any
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		w := request(t, h, http.MethodGet, "/api/dev-mcp/pending?workspace="+url.QueryEscape(project.ID), nil)
		if w.Code == http.StatusOK {
			_ = json.Unmarshal(w.Body.Bytes(), &item)
		}
		if command, ok := item["command"].(map[string]any); ok && command["id"] != "" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	command, ok := item["command"].(map[string]any)
	if !ok {
		cancel()
		t.Fatal("command was not queued before request cancellation")
	}
	id, _ := command["id"].(string)
	cancel()
	select {
	case <-finished:
	case <-time.After(2 * time.Second):
		t.Fatal("cancelled command request did not finish")
	}

	for time.Now().Before(deadline.Add(2 * time.Second)) {
		w := request(t, h, http.MethodGet, "/api/dev-mcp/pending?workspace="+url.QueryEscape(project.ID), nil)
		var pending map[string]any
		_ = json.Unmarshal(w.Body.Bytes(), &pending)
		if pending["command"] == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	late := map[string]any{"id": id, "state": map[string]any{"workspace": project.ID, "page": "deliveries"}}
	if w := request(t, h, http.MethodPost, "/api/dev-mcp/ack?workspace="+url.QueryEscape(project.ID), late); w.Code != http.StatusBadRequest {
		t.Fatalf("late acknowledgement status=%d body=%s", w.Code, w.Body)
	}
}

func TestDebugMCPRejectsMisplacedAndUnsafeActionFields(t *testing.T) {
	a, _, h := testApp(t)
	project, err := a.add(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err = a.EnableDebugMCP(project.ID); err != nil {
		t.Fatal(err)
	}
	cases := []map[string]string{
		{"action": "reopen", "path": "stock.xlsx", "query": "ignore safety"},
		{"action": "save_copy", "name": "CON.xlsx"},
		{"action": "edit_cell", "path": "../outside.xlsx", "address": "B2", "value": "9"},
		{"action": "open_suggestion", "paragraph": "0"},
		{"action": "open_suggestion", "paragraph": "1", "address": "B2"},
		{"action": "scroll_to", "target": "arbitrary"},
		{"action": "scroll_to", "target": "file-list-bottom", "query": "unexpected"},
		{"action": "cancel_suggestion", "path": "stock.docx"},
	}
	for _, body := range cases {
		w := request(t, h, http.MethodPost, "/api/dev-mcp/command?workspace="+url.QueryEscape(project.ID), body)
		if w.Code != http.StatusBadRequest {
			t.Fatalf("unsafe command accepted: body=%#v status=%d response=%s", body, w.Code, w.Body)
		}
	}
}

func TestDebugMCPSetDraftQueuesOnlyBoundedText(t *testing.T) {
	a, _, h := testApp(t)
	project, err := a.add(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err = a.EnableDebugMCP(project.ID); err != nil {
		t.Fatal(err)
	}
	base := "/api/dev-mcp/command?workspace=" + url.QueryEscape(project.ID)
	for _, body := range []map[string]any{
		{"action": "set_draft", "text": "x", "submit": true},
		{"action": "set_draft", "text": strings.Repeat("x", 20001)},
		{"action": "clear_draft", "value": "not-empty"},
		{"action": "set_panel", "panel": "credentials", "state": "open"},
		{"action": "set_panel", "panel": "tools", "state": "open", "text": "unexpected"},
	} {
		w := request(t, h, http.MethodPost, base, body)
		if w.Code != http.StatusBadRequest {
			t.Fatalf("unsafe draft command accepted: status=%d body=%s", w.Code, w.Body)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	requestDone := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		body := []byte(`{"action":"set_draft","text":"synthetic draft"}`)
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodPost, "http://127.0.0.1"+base, bytes.NewReader(body))
		if reqErr != nil {
			requestDone <- httptest.NewRecorder()
			return
		}
		req.Header.Set("Content-Type", "application/json")
		req.RemoteAddr = "127.0.0.1:43210"
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		requestDone <- w
	}()
	var command map[string]any
	for deadline := time.Now().Add(time.Second); time.Now().Before(deadline); {
		w := request(t, h, http.MethodGet, "/api/dev-mcp/pending?workspace="+url.QueryEscape(project.ID), nil)
		var pending struct {
			Command map[string]any `json:"command"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &pending); err != nil {
			t.Fatal(err)
		}
		if pending.Command != nil {
			command = pending.Command
			break
		}
		select {
		case response := <-requestDone:
			t.Fatalf("draft command returned before queueing: %d %s", response.Code, response.Body)
		default:
		}
		time.Sleep(5 * time.Millisecond)
	}
	if command == nil || command["action"] != "set_draft" || command["path"] != "" {
		t.Fatalf("draft command was not queued in its typed form: %#v", command)
	}
	args := command["args"].(map[string]any)
	if args["text"] != "synthetic draft" || len(args) != 1 {
		t.Fatalf("draft command arguments were not bounded: %#v", args)
	}
	ack := map[string]any{"id": command["id"], "state": map[string]any{"workspace": project.ID, "page": "workspace", "draftPresent": true, "draftLength": 14}}
	if w := request(t, h, http.MethodPost, "/api/dev-mcp/ack?workspace="+url.QueryEscape(project.ID), ack); w.Code != http.StatusOK {
		t.Fatalf("draft acknowledgement failed: %d %s", w.Code, w.Body)
	}
	select {
	case response := <-requestDone:
		if response.Code != http.StatusOK {
			t.Fatalf("draft command failed: %d %s", response.Code, response.Body)
		}
	case <-ctx.Done():
		t.Fatal("draft command did not finish after acknowledgement")
	}
}

func TestDebugMCPFixedSkillFixtureCancelAndConfirm(t *testing.T) {
	a, _, h := testApp(t)
	project, err := a.add(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	base := "/api/dev-mcp/skill-fixture/preview?workspace=" + url.QueryEscape(project.ID)
	if err = a.EnableDebugMCP(project.ID); err != nil {
		t.Fatal(err)
	}
	if w := request(t, h, http.MethodPost, base, map[string]any{}); w.Code != http.StatusBadRequest {
		t.Fatalf("fixture route was available without test-profile opt in: %d %s", w.Code, w.Body)
	}
	if err = a.EnableDebugMCP(project.ID, true); err != nil {
		t.Fatal(err)
	}
	fixture := filepath.Join(a.dir, "dev-test-fixtures", "installable-skill")
	if err = os.MkdirAll(fixture, 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(fixture, "SKILL.md"), []byte(debugSkillFixtureContent), 0600); err != nil {
		t.Fatal(err)
	}
	a.devMCP.mu.Lock()
	a.devMCP.state["dialog"] = "skills"
	a.devMCP.mu.Unlock()
	preview := func() string {
		w := request(t, h, http.MethodPost, base, map[string]any{})
		if w.Code != http.StatusOK {
			t.Fatalf("fixed fixture preview failed: %d %s", w.Code, w.Body)
		}
		var got map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		if got["name"] != "installable-skill" || got["fileCount"] != float64(1) {
			t.Fatalf("unexpected fixed fixture preview: %#v", got)
		}
		return got["previewId"].(string)
	}
	first := preview()
	cancelURL := "/api/dev-mcp/skill-fixture/cancel?workspace=" + url.QueryEscape(project.ID)
	if w := request(t, h, http.MethodPost, cancelURL, map[string]string{"previewId": first}); w.Code != http.StatusOK {
		t.Fatalf("fixture preview cancel failed: %d %s", w.Code, w.Body)
	}
	if w := request(t, h, http.MethodPost, "/api/skills", map[string]string{"preview": first}); w.Code != http.StatusBadRequest {
		t.Fatalf("cancelled fixture preview remained confirmable: %d %s", w.Code, w.Body)
	}
	second := preview()
	if w := request(t, h, http.MethodPost, "/api/skills", map[string]string{"preview": second}); w.Code != http.StatusOK {
		t.Fatalf("shared skill confirmation path failed: %d %s", w.Code, w.Body)
	}
	if w := request(t, h, http.MethodPost, "/api/skills", map[string]string{"preview": second}); w.Code != http.StatusBadRequest {
		t.Fatalf("fixture confirmation could be replayed: %d %s", w.Code, w.Body)
	}
}

func TestDebugMCPReportsScopedManagerTicketClaimOnlyInFixtureMode(t *testing.T) {
	a, _, h := testApp(t)
	project, err := a.add(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err = a.EnableDebugMCP(project.ID, true); err != nil {
		t.Fatal(err)
	}
	a.OpenManager = func(string) error { return nil }
	if err = a.openInstalledApp(""); err != nil {
		t.Fatal(err)
	}
	stateURL := "/api/dev-mcp/state?workspace=" + url.QueryEscape(project.ID)
	state := request(t, h, http.MethodGet, stateURL, nil)
	var before map[string]any
	if err = json.Unmarshal(state.Body.Bytes(), &before); err != nil || before["managerTicketClaimed"] != false {
		t.Fatalf("manager claim state before launch = %v, err=%v", before, err)
	}
	ticket := managerTicket(t, a)
	claim := managerRequest(t, h, http.MethodPost, "/api/liteapp/claim", map[string]string{"X-LiteApp-Launch": ticket}, nil)
	if claim.Code != http.StatusOK {
		t.Fatalf("manager launch ticket claim status=%d body=%s", claim.Code, claim.Body)
	}
	state = request(t, h, http.MethodGet, stateURL, nil)
	var after map[string]any
	if err = json.Unmarshal(state.Body.Bytes(), &after); err != nil || after["managerTicketClaimed"] != true {
		t.Fatalf("manager claim state after successful one-use ticket claim = %v, err=%v", after, err)
	}
	if duplicate := managerRequest(t, h, http.MethodPost, "/api/liteapp/claim", map[string]string{"X-LiteApp-Launch": ticket}, nil); duplicate.Code == http.StatusOK {
		t.Fatal("replayed manager launch ticket was accepted")
	}
}
