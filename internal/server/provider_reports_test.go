package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"lile/internal/provider"
)

func TestReportQuestion(t *testing.T) {
	a, _, h := testApp(t)
	input := object{"prompt": "What is the total?", "context": "item,count\nA,15\nB,27"}
	path := "/api/reports/ask"
	req := httptest.NewRequest("POST", path, nil)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != 403 {
		t.Fatal("remote access allowed")
	}
	for _, bad := range []object{{}, {"prompt": "question", "context": strings.Repeat("x", 256<<10+1)}, {"prompt": strings.Repeat("a", 8<<10+1), "context": "x"}, input} {
		if w := request(t, h, "POST", path, bad); w.Code != 400 {
			t.Fatalf("expected missing provider or input error: %d", w.Code)
		}
	}
	storeProvider(t, a, provider.Config{Provider: provider.ProviderOpenRouter, Key: "fake-test-key"})
	original := appComposerClient
	t.Cleanup(func() { appComposerClient = original })
	upstream := 200
	appComposerClient = &http.Client{Transport: suggestionRoundTripper(func(r *http.Request) (*http.Response, error) {
		if r.URL.String() != "https://openrouter.ai/api/v1/chat/completions" {
			t.Fatal("wrong report provider")
		}
		var payload object
		if json.NewDecoder(r.Body).Decode(&payload) != nil || payload["tool_choice"] != "none" || payload["tools"] != nil {
			t.Fatal("expected tool-free chat payload")
		}
		if upstream != 200 {
			return jsonResponse(upstream, `{"error":"private provider details"}`), nil
		}
		return jsonResponse(200, `{"choices":[{"finish_reason":"stop","message":{"content":"42"}}]}`), nil
	})}
	if w := request(t, h, "POST", path, input); w.Code != 200 || checkResponseBody(t, w)["answer"] != "42" {
		t.Fatal("unexpected answer")
	}
	for status, code := range map[int]string{401: "unauthorized", 402: "credits", 404: "model", 429: "rate_limit"} {
		upstream = status
		w := request(t, h, "POST", path, input)
		if checkResponseBody(t, w)["code"] != code || strings.Contains(w.Body.String(), "private") {
			t.Fatalf("unsafe or wrong error for %d", status)
		}
	}
	if tasks, err := a.tasks(); err != nil || len(tasks) > 0 {
		t.Fatal("report question created a task")
	}
}

func verifyPlainConversation(t *testing.T, a *App, h http.Handler) {
	t.Helper()
	t.Setenv("PATH", t.TempDir())
	projects, err := a.projects()
	if err != nil || len(projects) == 0 {
		t.Fatal("missing project")
	}
	req := Task{Workspace: projects[0].ID, Prompt: "Answer with the number only. What is 21 plus 21?", Engine: "codex"}
	resp := request(t, h, "POST", "/api/tasks", req)
	var task Task
	if resp.Code != 200 || json.Unmarshal(resp.Body.Bytes(), &task) != nil {
		t.Fatal("cannot start text chat")
	}
	for deadline := time.Now().Add(90 * time.Second); ; {
		row, err := a.task(task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if terminal(row.Status) {
			if row.Status != "done" || len(row.Changes) != 0 {
				t.Fatalf("plain chat status %s", row.Status)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("text chat timeout")
		}
		time.Sleep(50 * time.Millisecond)
	}
	ev, err := a.events(task.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	notice, answer := false, false
	toolEvents := 0
	for _, e := range ev {
		if e.Type == "info" && strings.Contains(e.Text, "Chat only") {
			notice = true
		}
		if e.Type == "tool" {
			toolEvents++
		}
		if e.Type == "text" && strings.TrimSpace(e.Text) == "42" {
			answer = true
		}
	}
	if !notice || !answer || toolEvents != 0 {
		t.Fatalf("expected info notice and answer without tool events; notice=%t answer=%t tools=%d", notice, answer, toolEvents)
	}
	if _, err := os.Stat(filepath.Dir(a.folder(task.ID, "base"))); !os.IsNotExist(err) {
		t.Fatal("unexpected task staging directory")
	}
	t.Log("Docker absent, direct text answer correct, zero changes")
}

func TestPlainConversationNoDocker(t *testing.T) {
	a, _, h := testApp(t)
	storeProvider(t, a, provider.Config{Provider: provider.ProviderOpenRouter, Key: "fake-key"})
	original := appComposerClient
	t.Cleanup(func() { appComposerClient = original })
	appComposerClient = &http.Client{Transport: suggestionRoundTripper(func(r *http.Request) (*http.Response, error) {
		var payload object
		if json.NewDecoder(r.Body).Decode(&payload) != nil || payload["tools"] != nil || payload["tool_choice"] != "none" {
			t.Error("unexpected tools")
		}
		return jsonResponse(200, `{"choices":[{"finish_reason":"stop","message":{"content":"42"}}]}`), nil
	})}
	verifyPlainConversation(t, a, h)
}
