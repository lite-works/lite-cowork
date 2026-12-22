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

// Set LC_NATIVE_PROBE_WINDOWS, LC_NATIVE_PROBE_NODE and LC_NATIVE_PROBE_CLI
// to exercise the real bundled command layouts without invoking any tool.
func TestNativeManagerRealPackageHandshake(t *testing.T) {
	windows, node, cli := os.Getenv("LC_NATIVE_PROBE_WINDOWS"), os.Getenv("LC_NATIVE_PROBE_NODE"), os.Getenv("LC_NATIVE_PROBE_CLI")
	if windows == "" || node == "" || cli == "" {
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
	copyFile(node, filepath.Join(root, "node.exe"))
	chromeSource := filepath.Dir(filepath.Dir(filepath.Dir(filepath.Dir(filepath.Dir(filepath.Dir(cli))))))
	chromeDest := filepath.Join(root, "chrome-devtools", "node_modules", "chrome-devtools-mcp")
	err := filepath.Walk(chromeSource, func(path string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, e := filepath.Rel(chromeSource, path)
		if e != nil {
			return e
		}
		dst := filepath.Join(chromeDest, rel)
		if info.IsDir() {
			return os.MkdirAll(dst, 0700)
		}
		copyFile(path, dst)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	s := NewNativeManager(filepath.Dir(filepath.Dir(root))).Check(context.Background())
	if !s.WindowsDiscovered || !s.ChromeDiscovered {
		t.Fatalf("real MCP package discovery failed: %+v", s)
	}
	if s.Computer || s.Browser {
		t.Fatalf("discovery was incorrectly treated as operability: %+v", s)
	}
}
