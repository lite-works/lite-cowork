package liteio

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestNativeManagerRefusesMissingSelectedServerWithoutFallback(t *testing.T) {
	m := NewNativeManager(t.TempDir())
	_, err := m.List(context.Background(), true, false)
	if err == nil || !strings.Contains(err.Error(), "no fallback was started") {
		t.Fatalf("missing selected Windows MCP must fail closed, got %v", err)
	}
	_, err = m.List(context.Background(), false, true)
	if err == nil || !strings.Contains(err.Error(), "no fallback was started") {
		t.Fatalf("missing selected Chrome MCP must fail closed, got %v", err)
	}
}

func TestNativeManagerRejectsEmptySelection(t *testing.T) {
	if _, err := NewNativeManager(t.TempDir()).List(context.Background(), false, false); err == nil {
		t.Fatal("empty selection unexpectedly succeeded")
	}
}

func TestNativeComponentStatusesAndTrustedSearch(t *testing.T) {
	if got, _ := componentVersionState("143.0.0", chromeMinimumVersion, "too old"); got != "incompatible" {
		t.Fatalf("old component status = %s", got)
	}
	if got, _ := componentVersionState("", chromeMinimumVersion, "too old"); got != "unknown" {
		t.Fatalf("missing version status = %s", got)
	}
	if got, _ := nodeVersionState("20.18.1"); got != "incompatible" {
		t.Fatalf("unsupported Node status = %s", got)
	}
	if got, _ := nodeVersionState("22.12.0"); got != "ready" {
		t.Fatalf("supported Node status = %s", got)
	}
	workspace := t.TempDir()
	app := t.TempDir()
	fake := filepath.Join(workspace, executableName("chrome"))
	if err := os.WriteFile(fake, []byte("not an executable"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", workspace)
	m := &NativeManager{installRoot: app, workingDir: workspace}
	if got := m.findExecutable(executableName("chrome"), nil); got != "" {
		t.Fatalf("workspace lookalike was trusted: %s", got)
	}
}

// Set LC_NATIVE_PROBE_WINDOWS to exercise the packaged Windows MCP over stdio.
// This test never connects to a browser.
func TestNativeManagerRealPackageHandshake(t *testing.T) {
	windows := os.Getenv("LC_NATIVE_PROBE_WINDOWS")
	if windows == "" {
		t.Skip("real package paths not supplied")
	}
	root := filepath.Join(t.TempDir(), "runtime", "native-tools")
	copyFile := func(src, dst string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(dst), 0700); err != nil {
			t.Fatal(err)
		}
		in, e := os.Open(src)
		if e != nil {
			t.Fatal(e)
		}
		defer in.Close()
		out, e := os.Create(dst)
		if e != nil {
			t.Fatal(e)
		}
		if _, e = io.Copy(out, in); e != nil {
			t.Fatal(e)
		}
		if e = out.Close(); e != nil {
			t.Fatal(e)
		}
	}
	copyFile(windows, filepath.Join(root, "windows-mcp.exe"))
	s := NewNativeManager(filepath.Dir(filepath.Dir(root))).Check(context.Background())
	if !s.WindowsDiscovered || s.ChromeDiscovered {
		t.Fatalf("real MCP package discovery failed: %+v", s)
	}
	if s.Computer || s.Browser {
		t.Fatalf("discovery was incorrectly treated as operability: %+v", s)
	}
	manager := NewNativeManager(filepath.Dir(filepath.Dir(root)))
	result, err := manager.Call(context.Background(), "desktop", "Wait", map[string]any{"duration": 0})
	if err != nil {
		t.Fatalf("safe no-op native tools/call failed: %v", err)
	}
	if contentText(result) == "" {
		t.Fatalf("safe no-op native tools/call returned no result: %#v", result)
	}
}
