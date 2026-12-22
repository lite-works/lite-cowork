package server

import (
	"context"
	"encoding/json"
	"lile/internal/sandbox"
	"net/http"
	"testing"
	"time"
)

func TestOrdinaryTaskDoesNotRegisterNativeTools(t *testing.T) {
	a, _, h := testApp(t)
	project, err := a.add(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	storeProvider(t, a, openRouterConfig(t, "synthetic-secret"))
	result := make(chan bool, 1)
	done := make(chan struct{})
	a.runTask = func(run sandbox.Task, ctx context.Context) error {
		defer close(done)
		if run.NativeTools != nil {
			t.Errorf("ordinary task received native broker %T", run.NativeTools)
		}
		result <- run.NativeTools == nil
		return nil
	}
	w := request(t, h, http.MethodPost, "/api/tasks", map[string]any{
		"workspace": project.ID, "engine": "codex", "prompt": "ordinary file task",
	})
	if w.Code != http.StatusOK {
		t.Fatal(w.Body.String())
	}
	select {
	case off := <-result:
		if !off {
			t.Fatal("unexpected Lite IO tools on ordinary task")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("task did not start")
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("task did not finish")
	}
}

// Old installation and approval routes must stay unavailable.
func TestOldLiteIOEndpointIsRemoved(t *testing.T) {
	_, _, h := testApp(t)
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		w := request(t, h, method, "/api/lite-io", map[string]any{"action": "install"})
		if w.Code != http.StatusNotFound {
			t.Fatalf("%s /api/lite-io status = %d: %s", method, w.Code, w.Body)
		}
	}
}

// Neither a disabled surface nor an unknown one may enumerate private targets.
func TestLiteIOTargetsRequireEnabledSurface(t *testing.T) {
	_, _, h := testApp(t)
	for _, surface := range []string{"desktop", "browser", "space"} {
		w := request(t, h, http.MethodGet, "/api/lite-io/targets?surface="+surface, nil)
		if w.Code != http.StatusNotFound {
			t.Fatalf("%s returned %d: %s", surface, w.Code, w.Body)
		}
	}
}

// TestTaskNeedsTheCapability checks that a task may not use a target while
// the capability is off.
func TestLiteIOTaskNeedsTheCapability(t *testing.T) {
	_, _, h := testApp(t)
	root := t.TempDir()
	w := request(t, h, http.MethodPost, "/api/workspaces", map[string]string{"Path": root})
	if w.Code != http.StatusOK {
		t.Fatalf("workspace status = %d: %s", w.Code, w.Body)
	}
	var project Project
	if err := json.Unmarshal(w.Body.Bytes(), &project); err != nil {
		t.Fatalf("decode: %v", err)
	}
	w = request(t, h, http.MethodPost, "/api/tasks", map[string]any{
		"workspace": project.ID, "engine": "claude", "prompt": "use the window",
		"liteIO": map[string]string{"desktop": "t:unknown"},
	})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("task status = %d: %s", w.Code, w.Body)
	}
}
