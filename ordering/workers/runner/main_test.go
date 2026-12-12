package main

import (
	"reflect"
	"testing"
)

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
