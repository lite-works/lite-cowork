package sandbox

import (
	"archive/tar"
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRejectLargeExcludedEntryBeforeReadingBody(t *testing.T) {
	var buf bytes.Buffer
	w := tar.NewWriter(&buf)
	if err := w.WriteHeader(&tar.Header{Name: ".env", Size: 65 << 20}); err != nil {
		t.Fatal(err)
	}
	if err := extract(&buf, t.TempDir()); err == nil || !strings.Contains(err.Error(), "exceeds") {
		t.Fatalf("wanted limit failure before body: %v", err)
	}
}
func TestOutputBoundaries(t *testing.T) {
	var buf bytes.Buffer
	w := tar.NewWriter(&buf)
	for _, name := range []string{"../bad", "./.env", "./Report 1.md"} {
		if err := w.WriteHeader(&tar.Header{Name: name, Size: 2}); err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte("ok")); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := extract(&buf, dir); err != nil {
		t.Fatal(err)
	}
	rows, _ := os.ReadDir(dir)
	b, err := os.ReadFile(filepath.Join(dir, "Report 1.md"))
	if len(rows) != 1 || err != nil || string(b) != "ok" {
		t.Fatal(rows, err)
	}
}
