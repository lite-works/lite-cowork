package server

import (
	"context"
	"encoding/json"
	"lile/internal/sandbox"
	"net/http"
	"strings"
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
	a.runTask = func(run sandbox.Task, ctx context.Context) error {
		result <- run.NativeTools == nil && !strings.Contains(run.Prompt, "lite_io_observe")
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
}

// TestLiteIOStatusMatchesThePanel checks the shape the settings panel reads.
func TestLiteIOStatusMatchesThePanel(t *testing.T) {
	_, _, h := testApp(t)
	w := request(t, h, http.MethodGet, "/api/lite-io", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", w.Code, w.Body)
	}
	var got struct {
		Installed bool   `json:"installed"`
		Version   string `json:"version"`
		Computer  bool   `json:"computer"`
		Browser   bool   `json:"browser"`
		Pending   []any  `json:"pending"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v (%s)", err, w.Body)
	}
	if got.Installed || got.Version != "" {
		t.Fatalf("status = %+v", got)
	}
}

// TestLiteIOInstallNeedsAPinnedDigest checks the install contract.
func TestLiteIOInstallNeedsAPinnedDigest(t *testing.T) {
	_, _, h := testApp(t)
	w := request(t, h, http.MethodPost, "/api/lite-io", map[string]any{
		"action": "install", "path": "C:\\missing\\lite-io.zip", "sha256": strings.Repeat("a", 64),
	})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d: %s", w.Code, w.Body)
	}
}

// TestLiteIOApproveNeedsAPendingRequest checks that a decision is bound to a
// waiting approval.
func TestLiteIOApproveNeedsAPendingRequest(t *testing.T) {
	_, _, h := testApp(t)
	for _, action := range []string{"approve", "deny"} {
		w := request(t, h, http.MethodPost, "/api/lite-io", map[string]any{
			"action": action, "id": "unknown",
		})
		if w.Code != http.StatusBadRequest {
			t.Fatalf("%s status = %d: %s", action, w.Code, w.Body)
		}
	}
}

// TestLiteIOUnknownActionIsRefused checks the action vocabulary.
func TestLiteIOUnknownActionIsRefused(t *testing.T) {
	_, _, h := testApp(t)
	w := request(t, h, http.MethodPost, "/api/lite-io", map[string]any{"action": "launch"})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d: %s", w.Code, w.Body)
	}
}

// Neither a disabled surface nor an unknown one may enumerate private targets.
func TestLiteIOTargetsRequireEnabledSurface(t *testing.T) {
	_, _, h := testApp(t)
	for _, surface := range []string{"desktop", "browser", "space"} {
		w := request(t, h, http.MethodGet, "/api/lite-io/targets?surface="+surface, nil)
		if w.Code != http.StatusBadRequest || strings.Contains(w.Body.String(), "targets") {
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
