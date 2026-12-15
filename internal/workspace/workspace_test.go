package workspace

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestAllowedRejectsUnsafeAndExcludedPaths(t *testing.T) {
	for _, p := range []string{"", "../x", "/x", `a\b`, "a//b", "CON.txt", "dir/NUL", "file.", "file ", "a:stream", ".env", ".env.local", ".git/config", "node_modules/x", "AGENTS.md", "id_ed25519", "secret.pem"} {
		if Allowed(p) {
			t.Errorf("Allowed(%q) = true", p)
		}
	}
	for _, p := range []string{"README.md", "src/main.go", "public/a-b.txt", "Sales Report.docx", "资料/说明.txt"} {
		if !Allowed(p) {
			t.Errorf("Allowed(%q) = false", p)
		}
	}
}

func TestSnapshotExcludesProviderCredentialFiles(t *testing.T) {
	// A user may select the whole application data folder as the workspace,
	// which holds the provider credential file and its write temporary.
	root := t.TempDir()
	put(t, root, "provider.json", `{"config":{"provider":"openai"},"key":"secret"}`)
	put(t, root, ".provider-123456.tmp", `{"key":"secret"}`)
	put(t, root, "nested/Provider.JSON", "case")
	put(t, root, "notes.md", "hello")

	for _, p := range []string{"provider.json", ".provider-123456.tmp", "nested/Provider.JSON", "NESTED/PROVIDER.JSON", "notes/.Provider-9.tmp"} {
		if Allowed(p) {
			t.Errorf("Allowed(%q) = true", p)
		}
	}

	base := filepath.Join(t.TempDir(), "base")
	if err := Snapshot(root, base); err != nil {
		t.Fatal(err)
	}
	paths, err := List(base)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"notes.md"}
	if !reflect.DeepEqual(paths, want) {
		t.Fatalf("List()=%v, want %v", paths, want)
	}
	if _, err := Read(base, "provider.json"); err == nil {
		t.Fatal("Read exposed the provider credential file")
	}
	if _, err := Read(base, ".provider-123456.tmp"); err == nil {
		t.Fatal("Read exposed the provider credential temporary")
	}
	if _, err := os.Stat(filepath.Join(base, "provider.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("snapshot kept the provider credential file: %v", err)
	}
	if _, err := os.Stat(filepath.Join(base, ".provider-123456.tmp")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("snapshot kept the provider credential temporary: %v", err)
	}
}

func TestSnapshotListReadAndAdd(t *testing.T) {
	root := t.TempDir()
	put(t, root, "src/main.go", "package main")
	put(t, root, "README.md", "hello")
	put(t, root, ".env.local", "secret")
	put(t, root, ".git/config", "private")
	put(t, root, "node_modules/pkg/index.js", "dependency")
	base := filepath.Join(t.TempDir(), "base")
	if err := Snapshot(root, base); err != nil {
		t.Fatal(err)
	}
	paths, err := List(base)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"README.md", "src/main.go"}
	if !reflect.DeepEqual(paths, want) {
		t.Fatalf("List()=%v, want %v", paths, want)
	}
	got, err := Read(base, "src/main.go")
	if err != nil || string(got) != "package main" {
		t.Fatalf("Read()=%q, %v", got, err)
	}
	if err := Add(base, "src/new.go", []byte("package main\n")); err != nil {
		t.Fatal(err)
	}
	if err := Add(base, "src/new.go", []byte("overwrite")); !errors.Is(err, os.ErrExist) {
		t.Fatalf("Add existing: %v", err)
	}
	if _, err := Read(base, ".env.local"); err == nil {
		t.Fatal("Read exposed excluded file")
	}
}

func TestDiffAndApplyReviewedChanges(t *testing.T) {
	root := t.TempDir()
	put(t, root, "keep.txt", "same")
	put(t, root, "edit.txt", "old")
	put(t, root, "remove.txt", "bye")
	base := filepath.Join(t.TempDir(), "base")
	if err := Snapshot(root, base); err != nil {
		t.Fatal(err)
	}
	stage := t.TempDir()
	put(t, stage, "keep.txt", "same")
	put(t, stage, "edit.txt", "new")
	put(t, stage, "add.txt", "added")
	put(t, stage, "nested/new.txt", "nested")
	changes, err := Diff(base, stage)
	if err != nil {
		t.Fatal(err)
	}
	want := []Change{{Path: "add.txt", Kind: "added", NewHash: hash([]byte("added"))}, {Path: "edit.txt", Kind: "modified", OldHash: hash([]byte("old")), NewHash: hash([]byte("new"))}, {Path: "nested/new.txt", Kind: "added", NewHash: hash([]byte("nested"))}, {Path: "remove.txt", Kind: "deleted", OldHash: hash([]byte("bye"))}}
	if !reflect.DeepEqual(changes, want) {
		t.Fatalf("Diff()=%+v, want %+v", changes, want)
	}
	if err := Apply(root, base, stage, changes); err != nil {
		t.Fatal(err)
	}
	assertFile(t, root, "add.txt", "added")
	assertFile(t, root, "edit.txt", "new")
	assertFile(t, root, "nested/new.txt", "nested")
	if _, err := os.Stat(filepath.Join(root, "remove.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("deleted file still exists: %v", err)
	}
}

func TestApplyRejectsStaleWorkspaceAndTamperedReview(t *testing.T) {
	for _, tamper := range []string{"workspace", "review"} {
		root := t.TempDir()
		put(t, root, "a.txt", "old")
		base := filepath.Join(t.TempDir(), "base")
		if err := Snapshot(root, base); err != nil {
			t.Fatal(err)
		}
		stage := t.TempDir()
		put(t, stage, "a.txt", "new")
		changes, err := Diff(base, stage)
		if err != nil {
			t.Fatal(err)
		}
		if tamper == "workspace" {
			put(t, root, "a.txt", "external")
		} else {
			changes[0].NewHash = hash([]byte("forged"))
		}
		if err := Apply(root, base, stage, changes); err == nil {
			t.Fatalf("Apply accepted %s tampering", tamper)
		}
	}
}

func TestSnapshotRequiresNewSeparateBase(t *testing.T) {
	root := t.TempDir()
	if err := Snapshot(root, root); err == nil {
		t.Fatal("Snapshot accepted workspace as base")
	}
	existing := t.TempDir()
	if err := Snapshot(root, existing); err == nil {
		t.Fatal("Snapshot replaced existing base")
	}
}

func TestReplaceRejectsLinksAndEscapes(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("secret"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "secret.txt"), filepath.Join(root, "linked.txt")); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if err := Replace(root, "linked.txt", []byte("changed"), hash([]byte("secret"))); err == nil {
		t.Fatal("Replace followed final symlink")
	}
	if err := os.Symlink(outside, filepath.Join(root, "linked-dir")); err != nil {
		t.Skipf("directory symlink unavailable: %v", err)
	}
	if err := Replace(root, "linked-dir/secret.txt", []byte("changed"), hash([]byte("secret"))); err == nil {
		t.Fatal("Replace followed parent symlink")
	}
	assertFile(t, outside, "secret.txt", "secret")
}

func put(t *testing.T, root, rel, contents string) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(contents), 0600); err != nil {
		t.Fatal(err)
	}
}

func assertFile(t *testing.T, root, rel, contents string) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != contents {
		t.Fatalf("%s=%q, want %q", rel, data, contents)
	}
}
