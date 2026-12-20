package workspace

import (
	"os"
	"path/filepath"
	"testing"
)

func TestNoLiteAppPayloadInWorkspace(t *testing.T) {
	dir := t.TempDir()
	for _, s := range []string{"package.LITEAPP", "legacy.lileapp", "miniapps/demo/index.html", "lite-cowork-apps/data/state.json", "note.txt"} {
		path := filepath.Join(dir, s)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("test"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	files, err := List(dir)
	if err != nil || len(files) != 1 || files[0] != "note.txt" {
		t.Fatalf("unexpected listing %v %v", files, err)
	}
	if _, err = Read(filepath.Join(dir, "miniapps", "demo"), "index.html"); err == nil {
		t.Error("accepted protected root")
	}
}
