package liteio

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type NativeManager struct{ root string }

var ErrLoginRequired = errors.New("the selected page requires login")

const chromeMCPVersion = "1.17.0"

func NewNativeManager(root string) *NativeManager {
	return &NativeManager{root: filepath.Join(root, "runtime", "native-tools")}
}

type NativeTools struct {
	Windows []map[string]any `json:"windowsTools,omitempty"`
	Chrome  []map[string]any `json:"chromeTools,omitempty"`
}
type NativeStatus struct {
	Computer          bool       `json:"computer"`
	Browser           bool       `json:"browser"`
	WindowsDiscovered bool       `json:"windowsDiscovered"`
	ChromeDiscovered  bool       `json:"chromeDiscovered"`
	ComputerIssue     string     `json:"computerIssue,omitempty"`
	BrowserIssue      string     `json:"browserIssue,omitempty"`
	Issue             string     `json:"issue,omitempty"`
	Pending           []Approval `json:"pending,omitempty"`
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
	js, jsErr := chromeCLI(m.root)
	if _, e := os.Stat(node); e != nil {
		s.BrowserIssue = "Bundled Node.js is unavailable"
	} else if jsErr != nil {
		s.BrowserIssue = "Chrome DevTools MCP is unavailable"
	} else if rows, err := m.listPath(ctx, node, []string{js, "--autoConnect", "--no-usage-statistics", "--no-performance-crux"}); err != nil {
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
		js, jsErr := chromeCLI(m.root)
		if _, e := os.Stat(node); e != nil {
			return out, errors.New("bundled Node.js unavailable; no fallback was started")
		}
		if jsErr != nil {
			return out, errors.New("Chrome DevTools MCP unavailable; no fallback was started")
		}
		rows, e := m.listPath(ctx, node, []string{js, "--autoConnect", "--no-usage-statistics", "--no-performance-crux"})
		if e != nil {
			return out, errors.New("Chrome DevTools MCP failed; no fallback was started")
		}
		out.Chrome = rows
	}
	return out, nil
}

// Call invokes one discovered tool through the selected bundled MCP server.
// This low-level method is intentionally not exposed over HTTP; task callers
// must go through a target-bound approval broker before reaching it.
func (m *NativeManager) Call(ctx context.Context, surface, name string, arguments map[string]any) (map[string]any, error) {
	var program string
	var args []string
	switch surface {
	case "desktop":
		program = filepath.Join(m.root, "windows-mcp.exe")
		args = []string{"serve"}
	case "browser":
		program = filepath.Join(m.root, "node.exe")
		js, jsErr := chromeCLI(m.root)
		if _, err := os.Stat(program); err != nil {
			return nil, errors.New("bundled Node.js unavailable; no fallback was started")
		}
		if jsErr != nil {
			return nil, errors.New("Chrome DevTools MCP unavailable; no fallback was started")
		}
		args = []string{js, "--autoConnect", "--no-usage-statistics", "--no-performance-crux"}
	default:
		return nil, errors.New("unknown native tool surface")
	}
	if name == "" || len(name) > 160 {
		return nil, errors.New("invalid native tool name")
	}
	callCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	client, err := startMCP(callCtx, program, args, osEnv(nil))
	if err != nil {
		return nil, errors.New("selected native MCP server failed to initialize")
	}
	defer client.close()
	return client.call(callCtx, name, arguments)
}

// BrowserCall uses one fixed browser page from the opaque user-selected token.
// It rechecks the page ID and origin, selects it, then invokes only the
// caller's allowlisted tool.
func (m *NativeManager) BrowserCall(ctx context.Context, token, name string, arguments map[string]any) (map[string]any, error) {
	return m.browserCall(ctx, token, name, arguments, false)
}

// BrowserReadAfterLogin permits a path change only for a read-only snapshot
// after the user approved the login request. Page ID and origin still bind it.
func (m *NativeManager) BrowserReadAfterLogin(ctx context.Context, token string) (map[string]any, error) {
	return m.browserCall(ctx, token, "take_snapshot", map[string]any{}, true)
}

func (m *NativeManager) browserCall(ctx context.Context, token, name string, arguments map[string]any, allowSameOriginURL bool) (map[string]any, error) {
	if name != "take_snapshot" && name != "fill" {
		return nil, errors.New("browser tool is outside the task allowlist")
	}
	target, err := decodeTarget(token)
	if err != nil || target["surface"] != "browser" {
		return nil, errors.New("invalid selected browser target")
	}
	pageID, ok := integerTarget(target["page"])
	if !ok || pageID == 0 {
		return nil, errors.New("selected browser page is unavailable")
	}
	origin, _ := target["origin"].(string)
	selectedURL, _ := target["url"].(string)
	node := filepath.Join(m.root, "node.exe")
	js, jsErr := chromeCLI(m.root)
	if _, err = os.Stat(node); err != nil {
		return nil, errors.New("bundled Node.js unavailable; no fallback was started")
	}
	if jsErr != nil {
		return nil, errors.New("Chrome DevTools MCP unavailable; no fallback was started")
	}
	callCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	client, err := startMCP(callCtx, node, []string{js, "--autoConnect", "--no-usage-statistics", "--no-performance-crux"}, osEnv(nil))
	if err != nil {
		return nil, errors.New("Chrome DevTools MCP failed to initialize")
	}
	defer client.close()
	pages, err := client.call(callCtx, "list_pages", map[string]any{})
	if err != nil {
		return nil, errors.New("isolated browser page validation failed")
	}
	if !uniquePageMatchScope(pagesOf(pages), pageID, selectedURL, origin, allowSameOriginURL) {
		return nil, errors.New("selected browser page changed, closed, or is ambiguous")
	}
	if _, err = client.call(callCtx, "select_page", map[string]any{"pageId": pageID, "bringToFront": false}); err != nil {
		return nil, errors.New("could not bind the selected browser page")
	}
	if name == "fill" {
		snapshot, err := client.call(callCtx, "take_snapshot", map[string]any{})
		if err != nil {
			return nil, errors.New("selected browser page could not be inspected")
		}
		if NeedsLogin(snapshot) {
			return nil, ErrLoginRequired
		}
		selector, _ := arguments["selector"].(string)
		full, err := browserControl(ContentText(snapshot), selector)
		if err != nil {
			return nil, err
		}
		uid, _, ok := strings.Cut(strings.TrimSpace(full), " ")
		if !ok || !strings.HasPrefix(uid, "uid=") {
			return nil, errors.New("selected browser control has no valid identifier")
		}
		arguments = map[string]any{"uid": strings.TrimPrefix(uid, "uid="), "value": arguments["value"]}
	}
	result, err := client.call(callCtx, name, arguments)
	if err != nil {
		return nil, err
	}
	after, err := client.call(callCtx, "list_pages", map[string]any{})
	if err != nil || !uniquePageMatchScope(pagesOf(after), pageID, selectedURL, origin, allowSameOriginURL) {
		return nil, errors.New("selected browser page changed during the operation; result discarded and write status may be unknown")
	}
	return result, nil
}

// NeedsLogin scans both the text and structured MCP response before any page
// content is returned to the model.
func NeedsLogin(result map[string]any) bool {
	data, _ := json.Marshal(result)
	text := strings.ToLower(ContentText(result) + " " + string(data))
	for _, marker := range []string{"type=password", "password", "one-time code", "one time code", "verification code", "otp", "sign in", "log in", "login required", "密码", "验证码", "扫码登录", "请登录", "登录后", "登录账号"} {
		if strings.Contains(text, marker) {
			return true
		}
	}
	return false
}

func uniquePageMatch(pages []map[string]any, selectedID int64, selectedURL, selectedOrigin string) bool {
	return uniquePageMatchScope(pages, selectedID, selectedURL, selectedOrigin, false)
}

func uniquePageMatchScope(pages []map[string]any, selectedID int64, selectedURL, selectedOrigin string, allowSameOriginURL bool) bool {
	matches := 0
	for _, page := range pages {
		id, _ := page["id"].(float64)
		url, _ := page["url"].(string)
		if int64(id) == selectedID && url != "" && originOf(url) == selectedOrigin && (allowSameOriginURL || url == selectedURL) {
			matches++
		}
	}
	return matches == 1
}

// Targets lists user-selected local targets without starting an installed
// fallback. Window titles and tab URLs are returned only after an explicit
// request from the local UI.
func (m *NativeManager) Targets(ctx context.Context, surface string) ([]Target, error) {
	if surface == "desktop" {
		return desktopTargets()
	}
	if surface != "browser" {
		return nil, errors.New("unknown native tool surface")
	}

	node := filepath.Join(m.root, "node.exe")
	js, jsErr := chromeCLI(m.root)
	if _, err := os.Stat(node); err != nil {
		return nil, errors.New("bundled Node.js unavailable; no fallback was started")
	}
	if jsErr != nil {
		return nil, errors.New("Chrome DevTools MCP unavailable; no fallback was started")
	}
	callCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	client, err := startMCP(callCtx, node, []string{js, "--autoConnect", "--no-usage-statistics", "--no-performance-crux"}, osEnv(nil))
	if err != nil {
		return nil, errors.New("Chrome DevTools MCP failed to initialize")
	}
	defer client.close()
	result, err := client.call(callCtx, "list_pages", map[string]any{})
	if err != nil {
		return nil, fmt.Errorf("Chrome DevTools MCP could not list targets: %w", err)
	}
	list := []Target{}
	for _, page := range pagesOf(result) {
		id, ok := page["id"].(float64)
		if !ok {
			continue
		}
		url, _ := page["url"].(string)
		origin := originOf(url)
		if origin == "" {
			continue
		}
		title, _ := page["title"].(string)
		label := fmt.Sprintf("%s [#%d] %s", origin, int64(id), oneLine(title))
		token, err := encodeTarget(map[string]any{"surface": "browser", "page": int64(id), "origin": origin, "url": url, "label": label})
		if err == nil {
			list = append(list, Target{ID: token, Label: label})
		}
	}
	return list, nil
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

func chromeCLI(root string) (string, error) {
	packageRoot := filepath.Join(root, "chrome-devtools", "node_modules", "chrome-devtools-mcp")
	data, err := os.ReadFile(filepath.Join(packageRoot, "package.json"))
	if err != nil {
		return "", errors.New("Chrome DevTools MCP package metadata is unavailable")
	}
	var pkg struct {
		Name    string            `json:"name"`
		Version string            `json:"version"`
		Bin     map[string]string `json:"bin"`
	}
	if json.Unmarshal(data, &pkg) != nil || pkg.Name != "chrome-devtools-mcp" || pkg.Version != chromeMCPVersion {
		return "", errors.New("Chrome DevTools MCP package identity or version is invalid")
	}
	rel := filepath.Clean(pkg.Bin["chrome-devtools-mcp"])
	if rel == "." || rel == "" || filepath.IsAbs(rel) {
		return "", errors.New("Chrome DevTools MCP entry point is invalid")
	}
	entry := filepath.Join(packageRoot, rel)
	inside, err := filepath.Rel(packageRoot, entry)
	if err != nil || inside == ".." || strings.HasPrefix(inside, ".."+string(filepath.Separator)) {
		return "", errors.New("Chrome DevTools MCP entry point escapes its package")
	}
	info, err := os.Stat(entry)
	if err != nil || !info.Mode().IsRegular() {
		return "", errors.New("Chrome DevTools MCP entry point is missing")
	}
	return entry, nil
}
