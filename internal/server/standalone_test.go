package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"lile/internal/provider"
	"lile/internal/sandbox"
	"lile/internal/workspace"
)

func TestStandaloneDiscoveryAndNoEmbeddedBusinessRoutes(t *testing.T) {
	_, _, h := testApp(t)
	root := t.TempDir()
	t.Setenv("LOCALAPPDATA", root)
	state := func() bool {
		t.Helper()
		var s struct{ AppsAvailable bool }
		w := request(t, h, "GET", "/api/state", nil)
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &s) != nil {
			t.Fatal(w.Body.String())
		}
		return s.AppsAvailable
	}
	if state() || request(t, h, "POST", "/api/apps/open", nil).Code == 200 {
		t.Fatal("should not advertise missing suite")
	}
	for _, path := range []string{"/api/miniapps", "/api/ordering/state", "/api/reports/sales", "/api/app-bridge/counter"} {
		if request(t, h, "POST", path, nil).Code != http.StatusNotFound {
			t.Fatalf("business route still exposed: %s", path)
		}
	}
	dir := filepath.Join(root, "Programs", "lite-cowork-apps")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "lile-launcher.exe"), []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	if state() {
		t.Fatal("launcher with no version accepted")
	}
	if err := os.WriteFile(filepath.Join(dir, "launcher.version"), []byte("1\r\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if !state() {
		t.Fatal("versioned launcher missing")
	}
}

func TestRepeatUsesFreshFilesAndRequiresReview(t *testing.T) {
	a, _, h := testApp(t)
	root := t.TempDir()
	p, err := a.add(root)
	if err != nil {
		t.Fatal(err)
	}
	if w := request(t, h, "POST", "/api/access", object{"mode": "full"}); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	storeProvider(t, a, provider.Config{Provider: "openrouter", Model: Model, Key: "synthetic-only"})
	a.runTask = func(run sandbox.Task, ctx context.Context) error {
		if strings.Contains(run.Prompt, "Earlier result") {
			return errors.New("prior answer leaked")
		}
		if err := workspace.Snapshot(run.Base, run.Stage); err != nil {
			return err
		}
		input, err := os.ReadFile(filepath.Join(run.Stage, "input.txt"))
		if err != nil {
			return err
		}
		return os.WriteFile(filepath.Join(run.Stage, "result.txt"), input, 0600)
	}
	execute := func(input, previous string) Task {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, "input.txt"), []byte(input), 0600); err != nil {
			t.Fatal(err)
		}
		task, err := a.start(Task{Workspace: p.ID, Engine: "codex", Prompt: "Copy input to result", RepeatOf: previous})
		if err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			a.mu.Lock()
			finished := len(a.running) == 0
			a.mu.Unlock()
			if finished {
				saved, err := a.task(task.ID)
				if err != nil || saved.Error != "" {
					t.Fatalf("task failed: %+v %v", saved, err)
				}
				return saved
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatal("task timeout")
		return Task{}
	}
	first := execute("30", "")
	if first.Status != "applied" {
		t.Fatal(first.Status)
	}
	second := execute("35", first.ID)
	if second.Status != "done" || second.Parent != "" || second.RepeatOf != first.ID {
		t.Fatalf("repeat escaped review: %+v", second)
	}
	check := func(dir, want string) {
		t.Helper()
		b, err := os.ReadFile(filepath.Join(dir, "result.txt"))
		if err != nil || string(b) != want {
			t.Fatalf("result %q, want %s: %v", b, want, err)
		}
	}
	check(root, "30")
	check(a.folder(second.ID, "stage"), "35")
	if _, err := a.start(Task{Workspace: p.ID, Engine: "codex", Prompt: "test", RepeatOf: second.ID}); err == nil {
		t.Fatal("unapproved repeat accepted")
	}
	if _, err := a.action(second.ID, "apply"); err != nil {
		t.Fatal(err)
	}
	check(root, "35")
}

func TestInstalledCatalogUsesPackageIdentity(t *testing.T) {
	_, _, h := testApp(t)
	t.Setenv("LOCALAPPDATA", t.TempDir())
	dir := filepath.Join(appsRoot(), "counter")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	put := func(name, value string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	check := func(count int) {
		t.Helper()
		w := request(t, h, "GET", "/api/apps/catalog", nil)
		var body struct{ Apps []appSummary }
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &body) != nil || len(body.Apps) != count {
			t.Fatal(w.Body.String())
		}
		if count > 0 && (body.Apps[0].ID != "counter" || body.Apps[0].Name["en"] != "Counter" || body.Apps[0].Icon != "") {
			t.Fatal(body)
		}
	}
	put(".lile-manifest.json", `{"id":"counter","name":{"en":"Counter"},"icon":"external"}`)
	check(0)
	put("package.liteapp", "fixture")
	check(1)
	put(".lile-manifest.json", `{"id":"other","name":{"en":"Other"}}`)
	check(0)
}
