package server

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/google/uuid"
	"lile/internal/workspace"
)

const g01Original = "# Review\n\nStatus: pending\nOwner: A01\n"
const g01Expected = "# Review\n\nStatus: checked\nOwner: A01\n"

// stageSyntheticG01Task creates post-engine fixture data; this does not invoke or test a model.
func stageSyntheticG01Task(t *testing.T, a *App, root, engine string) Task {
	t.Helper()
	p, err := a.add(root)
	if err != nil {
		t.Fatal(err)
	}
	id := uuid.NewString()
	base, stage := a.folder(id, "base"), a.folder(id, "stage")
	if err = workspace.Snapshot(root, base); err != nil {
		t.Fatal(err)
	}
	if err = os.MkdirAll(stage, 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(stage, "note.md"), []byte(g01Expected), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(stage, "keep.md"), []byte(g01Original), 0600); err != nil {
		t.Fatal(err)
	}
	changes, err := workspace.Diff(base, stage)
	if err != nil {
		t.Fatal(err)
	}
	if len(changes) != 1 || changes[0].Path != "note.md" {
		t.Fatalf("synthetic staged diff = %+v, want only note.md", changes)
	}
	task := Task{ID: id, Workspace: p.ID, Engine: engine, Prompt: "synthetic post-engine G01 fixture", Status: "done", Changes: changes}
	if err = a.save(task); err != nil {
		t.Fatal(err)
	}
	return task
}

func assertG01Bytes(t *testing.T, root, note, keep string) {
	t.Helper()
	gotNote, err := os.ReadFile(filepath.Join(root, "note.md"))
	if err != nil {
		t.Fatal(err)
	}
	gotKeep, err := os.ReadFile(filepath.Join(root, "keep.md"))
	if err != nil {
		t.Fatal(err)
	}
	if string(gotNote) != note || string(gotKeep) != keep {
		t.Fatalf("workspace bytes: note=%q keep=%q", gotNote, gotKeep)
	}
}

func TestSyntheticG01StoreLifecycleForBothEngines(t *testing.T) {
	for _, engine := range []string{"codex", "claude"} {
		t.Run(engine, func(t *testing.T) {
			t.Run("three approvals and idempotent apply persist after restart", func(t *testing.T) {
				state := filepath.Join(t.TempDir(), "state")
				a, err := Open(state, nil)
				if err != nil {
					t.Fatal(err)
				}
				root := t.TempDir()
				roots := map[string]string{}
				for i := 0; i < 3; i++ {
					caseRoot := filepath.Join(root, string(rune('a'+i)))
					if err = os.Mkdir(caseRoot, 0700); err != nil {
						t.Fatal(err)
					}
					for _, name := range []string{"note.md", "keep.md"} {
						if err = os.WriteFile(filepath.Join(caseRoot, name), []byte(g01Original), 0600); err != nil {
							t.Fatal(err)
						}
					}
					task := stageSyntheticG01Task(t, a, caseRoot, engine)
					roots[task.ID] = caseRoot
					applied, err := a.action(task.ID, "apply")
					if err != nil || applied.Status != "applied" {
						t.Fatalf("approval %d = %+v, err %v", i+1, applied, err)
					}
					assertG01Bytes(t, caseRoot, g01Expected, g01Original)
					replayed, err := a.action(task.ID, "apply")
					if err != nil || replayed.Status != "applied" {
						t.Fatalf("idempotent apply = %+v, err %v", replayed, err)
					}
					assertG01Bytes(t, caseRoot, g01Expected, g01Original)
				}
				a.Close()
				b, err := Open(state, nil)
				if err != nil {
					t.Fatal(err)
				}
				defer b.Close()
				for _, task := range mustTasks(t, b) {
					got, err := b.task(task.ID)
					if err != nil || got.Status != "applied" || got.Engine != engine {
						t.Fatalf("recovered applied task = %+v, err %v", got, err)
					}
					assertG01Bytes(t, roots[task.ID], g01Expected, g01Original)
				}
			})

			t.Run("rejection persists without writes", func(t *testing.T) {
				state := filepath.Join(t.TempDir(), "state")
				a, err := Open(state, nil)
				if err != nil {
					t.Fatal(err)
				}
				root := t.TempDir()
				for _, name := range []string{"note.md", "keep.md"} {
					if err = os.WriteFile(filepath.Join(root, name), []byte(g01Original), 0600); err != nil {
						t.Fatal(err)
					}
				}
				task := stageSyntheticG01Task(t, a, root, engine)
				rejected, err := a.action(task.ID, "reject")
				if err != nil || rejected.Status != "rejected" {
					t.Fatalf("reject = %+v, err %v", rejected, err)
				}
				again, err := a.action(task.ID, "reject")
				if err != nil || again.Status != "rejected" {
					t.Fatalf("idempotent reject = %+v, err %v", again, err)
				}
				assertG01Bytes(t, root, g01Original, g01Original)
				a.Close()
				b, err := Open(state, nil)
				if err != nil {
					t.Fatal(err)
				}
				defer b.Close()
				got, err := b.task(task.ID)
				if err != nil || got.Status != "rejected" {
					t.Fatalf("recovered rejected task = %+v, err %v", got, err)
				}
			})

			t.Run("external conflict preserves outside edit", func(t *testing.T) {
				a, _, _ := testApp(t)
				root := t.TempDir()
				for _, name := range []string{"note.md", "keep.md"} {
					if err := os.WriteFile(filepath.Join(root, name), []byte(g01Original), 0600); err != nil {
						t.Fatal(err)
					}
				}
				task := stageSyntheticG01Task(t, a, root, engine)
				const outside = "# Review\n\nStatus: changed outside\nOwner: A01\n"
				if err := os.WriteFile(filepath.Join(root, "note.md"), []byte(outside), 0600); err != nil {
					t.Fatal(err)
				}
				_, err := a.action(task.ID, "apply")
				if err == nil || !strings.Contains(err.Error(), "workspace changed since review") {
					t.Fatalf("stale apply error = %v", err)
				}
				assertG01Bytes(t, root, outside, g01Original)
				got, err := a.task(task.ID)
				if err != nil || got.Status != "done" {
					t.Fatalf("conflicted task = %+v, err %v", got, err)
				}
			})
		})
	}
}

func mustTasks(t *testing.T, a *App) []Task {
	t.Helper()
	tasks, err := a.tasks()
	if err != nil {
		t.Fatal(err)
	}
	return tasks
}

func TestSyntheticG01LegacyTaskJSONRecovery(t *testing.T) {
	state := filepath.Join(t.TempDir(), "state")
	a, err := Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	id := uuid.NewString()
	// This is a prior-format task record with fields that current JSON may omit.
	legacy := `{"id":"` + id + `","workspace":"legacy-project","engine":"codex","prompt":"synthetic prior task","status":"running"}`
	if _, err = a.db.Exec("INSERT INTO tasks(id,info) VALUES(?,?)", id, legacy); err != nil {
		t.Fatal(err)
	}
	a.Close()
	b, err := Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	recovered, err := b.task(id)
	if err != nil || recovered.Status != "error" || !strings.Contains(recovered.Error, "Host interrupted") || recovered.ID != id || recovered.Engine != "codex" {
		t.Fatalf("legacy recovery = %+v, err %v", recovered, err)
	}
	if recovered.Changes == nil || len(recovered.Changes) != 0 {
		t.Fatalf("legacy omitted changes decoded as %+v", recovered.Changes)
	}
}
