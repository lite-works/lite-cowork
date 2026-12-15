package server

import (
	"encoding/json"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func openSandboxApp(t *testing.T, root string) *App {
	t.Helper()
	app, err := Open(filepath.Join(root, "data"), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { app.Close() })
	return app
}

func TestOpenCreatesDefaultWorkspaceOnlyForFreshDedicatedPath(t *testing.T) {
	t.Run("fresh sibling", func(t *testing.T) {
		sandbox := t.TempDir()
		app := openSandboxApp(t, sandbox)
		projects, err := app.projects()
		if err != nil {
			t.Fatal(err)
		}
		if len(projects) != 1 {
			t.Fatalf("default projects = %d, want 1", len(projects))
		}
		root, err := app.root(projects[0].ID)
		if err != nil {
			t.Fatal(err)
		}
		want := filepath.Join(sandbox, "projects")
		if filepath.Clean(root) != filepath.Clean(want) {
			t.Fatalf("default root = %q, want %q", root, want)
		}
		if filepath.Clean(root) == filepath.Clean(filepath.Join(sandbox, "data")) {
			t.Fatal("default workspace overlaps app data")
		}
	})

	t.Run("existing directory remains ungranted", func(t *testing.T) {
		sandbox := t.TempDir()
		root := filepath.Join(sandbox, "projects")
		if err := os.Mkdir(root, 0700); err != nil {
			t.Fatal(err)
		}
		marker := filepath.Join(root, "keep.txt")
		if err := os.WriteFile(marker, []byte("keep"), 0600); err != nil {
			t.Fatal(err)
		}
		app := openSandboxApp(t, sandbox)
		projects, err := app.projects()
		if err != nil {
			t.Fatal(err)
		}
		if len(projects) != 0 {
			t.Fatalf("pre-existing default was auto-granted: %+v", projects)
		}
		if data, err := os.ReadFile(marker); err != nil || string(data) != "keep" {
			t.Fatalf("pre-existing content changed: %q, %v", data, err)
		}
		if _, err := app.add(root); err != nil {
			t.Fatalf("explicitly adding existing folder: %v", err)
		}
	})

	t.Run("symlink remains ungranted", func(t *testing.T) {
		sandbox := t.TempDir()
		target := filepath.Join(sandbox, "unexpected")
		if err := os.Mkdir(target, 0700); err != nil {
			t.Fatal(err)
		}
		marker := filepath.Join(target, "keep.txt")
		if err := os.WriteFile(marker, []byte("keep"), 0600); err != nil {
			t.Fatal(err)
		}
		link := filepath.Join(sandbox, "projects")
		if err := os.Symlink(target, link); err != nil {
			t.Skipf("directory symlink creation is unavailable: %v", err)
		}
		app := openSandboxApp(t, sandbox)
		projects, err := app.projects()
		if err != nil {
			t.Fatal(err)
		}
		if len(projects) != 0 {
			t.Fatalf("symlinked default was auto-granted: %+v", projects)
		}
		info, err := os.Lstat(link)
		if err != nil || info.Mode()&os.ModeSymlink == 0 {
			t.Fatalf("default path no longer points to the original symlink: %v", err)
		}
		if data, err := os.ReadFile(marker); err != nil || string(data) != "keep" {
			t.Fatalf("symlink target content changed: %q, %v", data, err)
		}
	})

	t.Run("existing project prevents new default", func(t *testing.T) {
		sandbox := t.TempDir()
		dataDir := filepath.Join(sandbox, "data")
		app, err := Open(dataDir, nil)
		if err != nil {
			t.Fatal(err)
		}
		initial, err := app.projects()
		if err != nil || len(initial) != 1 {
			t.Fatalf("initial default project = %+v, %v", initial, err)
		}
		defaultRoot, err := app.root(initial[0].ID)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := app.db.Exec("DELETE FROM projects WHERE id=?", initial[0].ID); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(defaultRoot); err != nil {
			t.Fatal(err)
		}
		explicitRoot := filepath.Join(sandbox, "selected")
		if err := os.Mkdir(explicitRoot, 0700); err != nil {
			t.Fatal(err)
		}
		if _, err := app.add(explicitRoot); err != nil {
			t.Fatal(err)
		}
		app.Close()
		reopened, err := Open(dataDir, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer reopened.Close()
		projects, err := reopened.projects()
		if err != nil || len(projects) != 1 {
			t.Fatalf("reopened projects = %+v, %v", projects, err)
		}
		root, err := reopened.root(projects[0].ID)
		if err != nil || filepath.Clean(root) != filepath.Clean(explicitRoot) {
			t.Fatalf("explicit project root = %q, %v", root, err)
		}
		if _, err := os.Stat(defaultRoot); !os.IsNotExist(err) {
			t.Fatalf("default path was recreated, stat error = %v", err)
		}
	})
}

func TestFolderPickerResultPreservesPathAndDistinguishesHRESULTs(t *testing.T) {
	selected := "C:\\Users\\Stån\\Projects "
	got, err := folderPickerResult(0, 0, selected)
	if err != nil || got != selected {
		t.Fatalf("selected path = %q, %v; want exact %q", got, err, selected)
	}
	if _, err := folderPickerResult(hresultCancelled, 0, ""); !errors.Is(err, errFolderPickerCancelled) {
		t.Fatalf("cancel HRESULT = %v, want typed cancellation", err)
	}
	const failureHRESULT = uint32(0x80004005)
	if _, err := folderPickerResult(failureHRESULT, 0, ""); err == nil || errors.Is(err, errFolderPickerCancelled) || !strings.Contains(err.Error(), "0x80004005") {
		t.Fatalf("failure HRESULT = %v, want non-cancellation error with code", err)
	}
	if _, err := folderPickerResult(0, failureHRESULT, ""); err == nil || errors.Is(err, errFolderPickerCancelled) || !strings.Contains(err.Error(), "0x80004005") {
		t.Fatalf("selection HRESULT = %v, want non-cancellation error with code", err)
	}
	if _, err := folderPickerResult(0, 0, ""); err == nil || errors.Is(err, errFolderPickerCancelled) {
		t.Fatalf("empty successful result = %v, want an error", err)
	}
}

func TestWorkspacePickerCancellationIsTypedAndDoesNotChangeProjects(t *testing.T) {
	app, _, handler := testApp(t)
	before, err := app.projects()
	if err != nil {
		t.Fatal(err)
	}
	app.pickWorkspace = func() (string, error) { return "", errFolderPickerCancelled }
	response := request(t, handler, "POST", "/api/workspaces", map[string]string{"path": ""})
	if response.Code != 200 {
		t.Fatalf("cancelled picker status = %d: %s", response.Code, response.Body)
	}
	var result struct {
		Cancelled bool `json:"cancelled"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil || !result.Cancelled {
		t.Fatalf("cancelled picker response = %s, %v", response.Body, err)
	}
	after, err := app.projects()
	if err != nil {
		t.Fatal(err)
	}
	if len(before) != len(after) || len(before) == 0 || before[0].ID != after[0].ID {
		t.Fatalf("projects changed on cancellation: before=%+v after=%+v", before, after)
	}

	processErr := errors.New("picker process failed")
	app.pickWorkspace = func() (string, error) { return "", processErr }
	response = request(t, handler, "POST", "/api/workspaces", map[string]string{"path": ""})
	if response.Code != 400 || strings.Contains(response.Body.String(), `"cancelled":true`) || !strings.Contains(response.Body.String(), processErr.Error()) {
		t.Fatalf("picker failure response = %d %s", response.Code, response.Body)
	}
}

func TestWorkspacePickerOwnerRejectsUnverifiedForegroundWindow(t *testing.T) {
	const hwnd = uintptr(0x1234)
	if got := validatedWorkspacePickerOwner(hwnd, 20, 21, 1); got != 0 {
		t.Fatalf("foreign foreground window owner = %#x, want 0", got)
	}
	if got := validatedWorkspacePickerOwner(hwnd, 21, 21, 1); got != hwnd {
		t.Fatalf("same-process foreground window owner = %#x, want %#x", got, hwnd)
	}
	if got := validatedWorkspacePickerOwner(0, 21, 21, 1); got != 0 {
		t.Fatalf("missing foreground window owner = %#x, want 0", got)
	}
	if got := validatedWorkspacePickerOwner(hwnd, 21, 21, 0); got != 0 {
		t.Fatalf("invalid window thread owner = %#x, want 0", got)
	}
}

func TestRestoreDefaultWorkspaceRecreatesOnlyTheRegisteredPath(t *testing.T) {
	app, _, handler := testApp(t)
	before, err := app.projects()
	if err != nil || len(before) != 1 {
		t.Fatalf("initial workspaces = %+v, %v", before, err)
	}
	if err := os.Remove(before[0].Path); err != nil {
		t.Fatal(err)
	}
	response := request(t, handler, "POST", "/api/workspaces/restore-default", nil)
	if response.Code != 200 {
		t.Fatalf("restore status = %d: %s", response.Code, response.Body)
	}
	var restored Project
	if err := json.Unmarshal(response.Body.Bytes(), &restored); err != nil {
		t.Fatal(err)
	}
	if restored.ID != before[0].ID || restored.Path != before[0].Path {
		t.Fatalf("restored workspace = %+v, want existing ID and exact path %+v", restored, before[0])
	}
	if info, err := os.Lstat(restored.Path); err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		t.Fatalf("restored path is not a real directory: %v, %v", info, err)
	}
}

func TestRestoreDefaultWorkspaceRefusesUnknownDirectoryAndSymlink(t *testing.T) {
	t.Run("unknown existing directory", func(t *testing.T) {
		base := t.TempDir()
		root := filepath.Join(base, "projects")
		if err := os.Mkdir(root, 0700); err != nil {
			t.Fatal(err)
		}
		marker := filepath.Join(root, "keep.txt")
		if err := os.WriteFile(marker, []byte("keep"), 0600); err != nil {
			t.Fatal(err)
		}
		app := openSandboxApp(t, base)
		response := request(t, app.Handler(nil), "POST", "/api/workspaces/restore-default", nil)
		if response.Code == 200 || !strings.Contains(response.Body.String(), "not a registered workspace") {
			t.Fatalf("unknown directory response = %d %s", response.Code, response.Body)
		}
		if _, err := os.Stat(marker); err != nil {
			t.Fatalf("unknown directory was changed: %v", err)
		}
		projects, err := app.projects()
		if err != nil || len(projects) != 0 {
			t.Fatalf("unknown directory was registered: %+v, %v", projects, err)
		}
	})
	t.Run("symlink", func(t *testing.T) {
		base := t.TempDir()
		target := filepath.Join(base, "unrelated")
		if err := os.Mkdir(target, 0700); err != nil {
			t.Fatal(err)
		}
		link := filepath.Join(base, "projects")
		if err := os.Symlink(target, link); err != nil {
			t.Skipf("directory symlink unavailable: %v", err)
		}
		app := openSandboxApp(t, base)
		response := request(t, app.Handler(nil), "POST", "/api/workspaces/restore-default", nil)
		if response.Code == 200 || !strings.Contains(response.Body.String(), "safe local folder") {
			t.Fatalf("symlink response = %d %s", response.Code, response.Body)
		}
		if info, err := os.Lstat(link); err != nil || info.Mode()&os.ModeSymlink == 0 {
			t.Fatalf("symlink was changed: %v, %v", info, err)
		}
	})
}

func TestWorkspacePathIsRedactedFromPairedState(t *testing.T) {
	app, _, handler := testApp(t)
	projects, err := app.projects()
	if err != nil || len(projects) == 0 {
		t.Fatalf("workspaces = %+v, %v", projects, err)
	}
	local := request(t, handler, "GET", "/api/state", nil)
	var localState struct {
		Workspaces []Project `json:"workspaces"`
	}
	if err := json.Unmarshal(local.Body.Bytes(), &localState); err != nil {
		t.Fatal(err)
	}
	if local.Code != 200 || len(localState.Workspaces) == 0 || localState.Workspaces[0].Path != projects[0].Path {
		t.Fatalf("local state omitted selected root: %d %+v", local.Code, localState.Workspaces)
	}
	remoteRequest := httptest.NewRequest("GET", "/api/state", nil)
	remoteRequest.RemoteAddr = "203.0.113.7:43210"
	remoteRequest.Host = "paired.example"
	remote := httptest.NewRecorder()
	handler.ServeHTTP(remote, remoteRequest)
	var remoteState struct {
		Workspaces []Project `json:"workspaces"`
	}
	if err := json.Unmarshal(remote.Body.Bytes(), &remoteState); err != nil {
		t.Fatal(err)
	}
	if remote.Code != 200 || len(remoteState.Workspaces) == 0 || remoteState.Workspaces[0].Path != "" {
		t.Fatalf("paired state exposed a local path: %d %+v", remote.Code, remoteState.Workspaces)
	}
	remoteRequest = httptest.NewRequest("POST", "/api/workspaces/restore-default", nil)
	remoteRequest.RemoteAddr = "203.0.113.7:43210"
	remoteRequest.Host = "paired.example"
	remote = httptest.NewRecorder()
	handler.ServeHTTP(remote, remoteRequest)
	if remote.Code == 200 {
		t.Fatalf("paired caller restored a local workspace: %s", remote.Body)
	}
}
