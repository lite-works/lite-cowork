package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"lile/internal/workspace"
)

func TestAskModeWorkspaceWritebackRules(t *testing.T) {
	modified := []workspace.Change{{Path: "note.txt", Kind: "modified"}}
	added := []workspace.Change{{Path: "new.txt", Kind: "added"}}
	deleted := []workspace.Change{{Path: "note.txt", Kind: "deleted"}}
	for _, tc := range []struct {
		name, initial, current string
		changes                []workspace.Change
		enabled, want          bool
	}{
		{"ask explicit", accessAsk, accessAsk, modified, true, true}, {"ask no consent", accessAsk, accessAsk, modified, false, false},
		{"mode changed", accessAsk, accessAuto, modified, true, false}, {"deletion", accessAsk, accessAsk, deleted, true, false},
		{"added", accessAsk, accessAsk, added, true, true}, {"existing auto", accessAuto, accessAuto, modified, false, true},
		{"existing full", accessFull, accessFull, modified, false, true},
	} {
		if got := autoApply(tc.initial, tc.current, tc.changes, tc.enabled); got != tc.want {
			t.Errorf("%s: autoApply=%v want %v", tc.name, got, tc.want)
		}
	}
}

func TestTaskCheckpointPrecedesRealWorkspaceApply(t *testing.T) {
	a, _, _ := testApp(t)
	if err := a.ensureAccessTable(); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	base := filepath.Join(t.TempDir(), "base")
	stage := filepath.Join(t.TempDir(), "stage")
	for _, d := range []string{base, stage} {
		if err := os.MkdirAll(d, 0700); err != nil {
			t.Fatal(err)
		}
	}
	for p, v := range map[string]string{filepath.Join(root, "value.txt"): "before", filepath.Join(base, "value.txt"): "before", filepath.Join(stage, "value.txt"): "after"} {
		if err := os.WriteFile(p, []byte(v), 0600); err != nil {
			t.Fatal(err)
		}
	}
	changes, err := workspace.Diff(base, stage)
	if err != nil {
		t.Fatal(err)
	}
	task := Task{ID: "task-checkpoint", Workspace: "workspace-id", Prompt: "Change value to after", Changes: changes}
	if err = os.MkdirAll(filepath.Join(a.dir, "tasks", task.ID, "base"), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.MkdirAll(filepath.Join(a.dir, "tasks", task.ID, "stage"), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(a.dir, "tasks", task.ID, "base", "value.txt"), []byte("before"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(a.dir, "tasks", task.ID, "stage", "value.txt"), []byte("after"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = applyTaskWrite(a, task, root); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(filepath.Join(root, "value.txt"))
	if err != nil || string(got) != "after" {
		t.Fatalf("readback=%q err=%v", got, err)
	}
	backupRoot := filepath.Join(a.dir, "checkpoints", "workspace-id")
	entries, err := os.ReadDir(backupRoot)
	if err != nil || len(entries) != 2 {
		t.Fatalf("checkpoint entries=%v err=%v", entries, err)
	}
	var beforeFound, afterFound bool
	for _, entry := range entries {
		b, e := os.ReadFile(filepath.Join(backupRoot, entry.Name(), "000000.bin"))
		if e != nil {
			t.Fatal(e)
		}
		beforeFound = beforeFound || string(b) == "before"
		afterFound = afterFound || string(b) == "after"
	}
	if !beforeFound || !afterFound {
		t.Fatalf("version backups missing before=%v after=%v", beforeFound, afterFound)
	}
}

func TestWorkspaceWritebackCannotElevateRemoteModeOrRepeat(t *testing.T) {
	a, _, _ := testApp(t)
	if err := a.ensureAccessTable(); err != nil {
		t.Fatal(err)
	}
	task := Task{WorkspaceWriteback: true, Prompt: "perform this edit", Engine: "codex"}
	if _, err := a.startWithAttachmentLocal(task, nil, false); err == nil {
		t.Fatal("remote caller gained writeback")
	}
	if _, err := a.db.Exec(`INSERT INTO access_settings(key,mode) VALUES('mode','auto') ON CONFLICT(key) DO UPDATE SET mode='auto'`); err != nil {
		t.Fatal(err)
	}
	if _, err := a.startWithAttachmentLocal(task, nil, true); err == nil {
		t.Fatal("auto mode accepted ask-scoped writeback")
	}
	if _, err := a.db.Exec(`UPDATE access_settings SET mode='ask' WHERE key='mode'`); err != nil {
		t.Fatal(err)
	}
	task.RepeatOf = "source-task"
	if _, err := a.startWithAttachmentLocal(task, nil, true); err == nil {
		t.Fatal("repeat task gained writeback")
	}
}

func TestEditorCheckpointListRestoreRoundTrip(t *testing.T) {
	_, _, h := testApp(t)
	root := t.TempDir()
	original := []byte("old bytes")
	if err := os.WriteFile(filepath.Join(root, "note.txt"), original, 0600); err != nil {
		t.Fatal(err)
	}
	w := request(t, h, http.MethodPost, "/api/workspaces", map[string]string{"Path": root})
	if w.Code != http.StatusOK {
		t.Fatalf("workspace create %d %s", w.Code, w.Body)
	}
	var p Project
	if err := json.Unmarshal(w.Body.Bytes(), &p); err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(original)
	req := httptest.NewRequest(http.MethodPut, "/api/file?workspace="+p.ID+"&path=note.txt", bytes.NewReader([]byte("edited")))
	req.RemoteAddr = "127.0.0.1:43210"
	req.Header.Set("X-Confirm-Write", "yes")
	req.Header.Set("X-Original-SHA256", hex.EncodeToString(digest[:]))
	req.Header.Set("X-Task-ID", "edit-task")
	req.Header.Set("X-Instruction", "replace note text")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("write %d %s", rec.Code, rec.Body)
	}
	itemsResp := request(t, h, http.MethodGet, "/api/checkpoints?workspace="+p.ID, nil)
	if itemsResp.Code != http.StatusOK {
		t.Fatalf("list %d %s", itemsResp.Code, itemsResp.Body)
	}
	var items []Checkpoint
	if err := json.Unmarshal(itemsResp.Body.Bytes(), &items); err != nil {
		t.Fatal(err)
	}
	var before string
	for _, item := range items {
		if item.Phase == "before" {
			before = item.ID
		}
	}
	if before == "" {
		t.Fatalf("before checkpoint missing: %+v", items)
	}
	restored := request(t, h, http.MethodPost, "/api/checkpoints/"+before+"/restore?workspace="+p.ID, nil)
	if restored.Code != http.StatusOK {
		t.Fatalf("restore %d %s", restored.Code, restored.Body)
	}
	got, err := os.ReadFile(filepath.Join(root, "note.txt"))
	if err != nil || !bytes.Equal(got, original) {
		t.Fatalf("restored bytes=%q err=%v", got, err)
	}
}
