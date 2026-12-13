package main

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestWorkerAssetsDirRequiresPackageDirectory(t *testing.T) {
	if _, err := workerAssetsDir(""); err == nil {
		t.Fatal("empty assets path accepted")
	}
	if _, err := workerAssetsDir("relative"); err == nil {
		t.Fatal("relative assets path accepted")
	}
	dir := t.TempDir()
	if _, err := workerAssetsDir(dir); err == nil {
		t.Fatal("assets path without Dockerfile accepted")
	}
	if err := os.WriteFile(filepath.Join(dir, "Dockerfile"), []byte("FROM scratch\n"), 0600); err != nil {
		t.Fatal(err)
	}
	got, err := workerAssetsDir(dir)
	if err != nil || got != dir {
		t.Fatalf("workerAssetsDir = %q, %v", got, err)
	}
}

func TestPythonLaunchCompatibility(t *testing.T) {
	script, args, err := parsePythonArgs([]string{"-I", "-X", "utf8", `C:\app\workers\ocr.py`, "pdf"})
	if err != nil || script != "ocr.py" || !reflect.DeepEqual(args, []string{"pdf"}) {
		t.Fatalf("OCR launch mapping = %q %v, %v", script, args, err)
	}
	script, args, err = parsePythonArgs([]string{"-I", "-X", "utf8", `C:\app\workers\forecast.py`})
	if err != nil || script != "forecast.py" || len(args) != 0 {
		t.Fatalf("forecast launch mapping = %q %v, %v", script, args, err)
	}
}

func TestPythonLaunchRejectsUnlistedScripts(t *testing.T) {
	if _, _, err := parsePythonArgs([]string{`C:\app\workers\custom.py`}); err == nil {
		t.Fatal("expected unknown worker to be rejected")
	}
}
