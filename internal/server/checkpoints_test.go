package server

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestCheckpointRestoreVersionsBinaryAndBeforeRestore(t *testing.T) {
	root := t.TempDir()
	store := NewCheckpointStore(filepath.Join(t.TempDir(), "private"))
	binary := []byte{0, 1, 2, 255, 0, 128}
	if err := os.WriteFile(filepath.Join(root, "data.bin"), binary, 0600); err != nil {
		t.Fatal(err)
	}
	first, err := store.Capture("w1", root, "task", "keep original prompt", "write", []string{"data.bin", "new.txt"})
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(root, "data.bin"), []byte("later"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(root, "new.txt"), []byte("created"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = store.Restore("w1", first.ID, root); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(filepath.Join(root, "data.bin"))
	if err != nil || !bytes.Equal(got, binary) {
		t.Fatalf("binary restore=%v err=%v", got, err)
	}
	if _, err = os.Stat(filepath.Join(root, "new.txt")); !os.IsNotExist(err) {
		t.Fatalf("missing marker restore left new file: %v", err)
	}
	list, err := store.List("w1")
	if err != nil || len(list) != 2 || list[0].Phase != "before_restore" || list[1].Prompt != "keep original prompt" {
		t.Fatalf("checkpoint chain=%+v err=%v", list, err)
	}
}

func TestCheckpointRejectsEscapeAndCorruptCopy(t *testing.T) {
	root := t.TempDir()
	store := NewCheckpointStore(filepath.Join(t.TempDir(), "p"))
	if _, err := store.Capture("w", root, "", "", "test", []string{"../escape"}); err == nil {
		t.Fatal("accepted traversal")
	}
	_ = os.WriteFile(filepath.Join(root, "a"), []byte("a"), 0600)
	c, err := store.Capture("w", root, "", "", "test", []string{"a"})
	if err != nil {
		t.Fatal(err)
	}
	copy := filepath.Join(store.root, "w", c.ID, "000000.bin")
	_ = os.WriteFile(copy, []byte("bad"), 0600)
	if _, err = store.Restore("w", c.ID, root); err == nil {
		t.Fatal("accepted corrupt copy")
	}
	got, _ := os.ReadFile(filepath.Join(root, "a"))
	if string(got) != "a" {
		t.Fatalf("corrupt restore changed file: %q", got)
	}
}
func TestCheckpointRejectsOverlappingStorage(t *testing.T) {
	root := t.TempDir()
	inside := filepath.Join(root, "private")
	store := NewCheckpointStore(inside)
	if _, err := store.Capture("w", root, "", "", "test", []string{"file"}); err == nil {
		t.Fatal("accepted backup directory inside workspace")
	}
	outside := NewCheckpointStore(root)
	if _, err := outside.Capture("w", root, "", "", "test", []string{"file"}); err == nil {
		t.Fatal("accepted backup directory containing workspace")
	}
}
