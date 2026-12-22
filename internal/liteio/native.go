package liteio

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"time"
)

type NativeManager struct{ root string }

func NewNativeManager(root string) *NativeManager {
	return &NativeManager{root: filepath.Join(root, "runtime", "native-tools")}
}

type NativeTools struct {
	Windows []map[string]any `json:"windowsTools,omitempty"`
	Chrome  []map[string]any `json:"chromeTools,omitempty"`
}
type NativeStatus struct {
	Computer          bool   `json:"computer"`
	Browser           bool   `json:"browser"`
	WindowsDiscovered bool   `json:"windowsDiscovered"`
	ChromeDiscovered  bool   `json:"chromeDiscovered"`
	ComputerIssue     string `json:"computerIssue,omitempty"`
	BrowserIssue      string `json:"browserIssue,omitempty"`
	Issue             string `json:"issue,omitempty"`
}

func (m *NativeManager) Check(ctx context.Context) NativeStatus {
	s := NativeStatus{}
	if _, e := os.Stat(filepath.Join(m.root, "windows-mcp.exe")); e != nil {
		s.ComputerIssue = "Windows MCP is unavailable or failed to initialize"
	} else {
		rows, e := m.listPath(ctx, filepath.Join(m.root, "windows-mcp.exe"), []string{"serve"})
		if e != nil {
			s.ComputerIssue = "Windows MCP failed to initialize"
		} else {
			s.WindowsDiscovered = len(rows) > 0
		}
	}
	node := filepath.Join(m.root, "node.exe")
	js := filepath.Join(m.root, "chrome-devtools", "node_modules", "chrome-devtools-mcp", "out", "Default", "gen", "src", "bin", "chrome-devtools-mcp.js")
	if _, e := os.Stat(node); e != nil {
		s.BrowserIssue = "Bundled Node.js is unavailable"
	} else if _, e = os.Stat(js); e != nil {
		s.BrowserIssue = "Chrome DevTools MCP is unavailable"
	} else if rows, err := m.listPath(ctx, node, []string{js}); err != nil {
		s.BrowserIssue = "Chrome DevTools MCP failed to initialize"
	} else {
		s.ChromeDiscovered = len(rows) > 0
	}
	if !s.WindowsDiscovered && !s.ChromeDiscovered {
		s.Issue = "No native MCP server is available"
	}
	return s
}
func (m *NativeManager) List(ctx context.Context, windows, chrome bool) (NativeTools, error) {
	var out NativeTools
	if !windows && !chrome {
		return out, errors.New("select at least one native tool")
	}
	if windows {
		rows, e := m.listPath(ctx, filepath.Join(m.root, "windows-mcp.exe"), []string{"serve"})
		if e != nil {
			return out, errors.New("Windows MCP unavailable; no fallback was started")
		}
		out.Windows = rows
	}
	if chrome {
		node := filepath.Join(m.root, "node.exe")
		js := filepath.Join(m.root, "chrome-devtools", "node_modules", "chrome-devtools-mcp", "out", "Default", "gen", "src", "bin", "chrome-devtools-mcp.js")
		if _, e := os.Stat(node); e != nil {
			return out, errors.New("bundled Node.js unavailable; no fallback was started")
		}
		if _, e := os.Stat(js); e != nil {
			return out, errors.New("Chrome DevTools MCP unavailable; no fallback was started")
		}
		rows, e := m.listPath(ctx, node, []string{js})
		if e != nil {
			return out, errors.New("Chrome DevTools MCP failed; no fallback was started")
		}
		out.Chrome = rows
	}
	return out, nil
}
func (m *NativeManager) listPath(parent context.Context, program string, args []string) ([]map[string]any, error) {
	ctx, cancel := context.WithTimeout(parent, 8*time.Second)
	defer cancel()
	c, e := startMCP(ctx, program, args, osEnv(nil))
	if e != nil {
		return nil, e
	}
	defer c.close()
	v, e := c.request(ctx, "tools/list", map[string]any{})
	if e != nil {
		return nil, e
	}
	rows, _ := v["tools"].([]any)
	out := make([]map[string]any, 0, len(rows))
	for _, r := range rows {
		if x, ok := r.(map[string]any); ok {
			out = append(out, x)
		}
	}
	return out, nil
}
