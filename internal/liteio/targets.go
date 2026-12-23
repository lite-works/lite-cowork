package liteio

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Target is one local target the user may select.
type Target struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

// TargetInfo validates and decodes one opaque, user-selected local target.
func TargetInfo(token string) (Target, error) {
	value, err := decodeTarget(token)
	if err != nil {
		return Target{}, err
	}
	label, _ := value["label"].(string)
	if label == "" {
		return Target{}, errors.New("selected native target has no label")
	}
	return Target{ID: token, Label: oneLine(label)}, nil
}

// The window list comes from the local window manager. Only visible windows
// with a title are offered, so the list stays small and meaningful.
func cdpPort() (string, error) {
	raw := os.Getenv("LITE_IO_CDP_PORT")
	if raw == "" {
		return "", nil
	}
	port, err := strconv.ParseUint(raw, 10, 16)
	if err != nil || port == 0 {
		return "", errors.New("invalid Chrome debugging port")
	}
	return strconv.FormatUint(port, 10), nil
}

const windowScript = `$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
$code = 'using System;
using System.Text;
using System.Runtime.InteropServices;
public class LiteCoworkWindows {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
}'
Add-Type -TypeDefinition $code
$list = New-Object System.Collections.Generic.List[object]
[void][LiteCoworkWindows]::EnumWindows({
  param($h,$l)
  if ([LiteCoworkWindows]::IsWindowVisible($h)) {
    $sb = New-Object System.Text.StringBuilder 512
    [void][LiteCoworkWindows]::GetWindowTextW($h,$sb,$sb.Capacity)
    if ($sb.Length -gt 0) {
      $owner = 0
      [void][LiteCoworkWindows]::GetWindowThreadProcessId($h,[ref]$owner)
      $list.Add([pscustomobject]@{pid=[int]$owner;window=[int64]$h.ToInt64();title=$sb.ToString()})
    }
  }
  return $true
}, [IntPtr]::Zero)
$list | ForEach-Object { $_ | ConvertTo-Json -Compress }
`

// Targets lists the local targets of one surface. The user asks for a
// surface explicitly, so nothing is started before the request.
func (m *Manager) Targets(surface string) ([]Target, error) {
	switch surface {
	case "desktop":
		return desktopTargets()
	case "browser":
		return m.browserTargets()
	default:
		return nil, errors.New("unknown surface")
	}
}

// desktopTargets enumerates the visible windows of this PC.
func desktopTargets() ([]Target, error) {
	cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command", windowScript)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.Output()
	if err != nil {
		return nil, errors.New("the windows of this PC cannot be listed")
	}
	list := []Target{}
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var row struct {
			PID    int64  `json:"pid"`
			Window int64  `json:"window"`
			Title  string `json:"title"`
		}
		if json.Unmarshal([]byte(line), &row) != nil {
			continue
		}
		if row.PID == 0 || row.Window == 0 {
			continue
		}
		title := oneLine(row.Title)
		if title == "" {
			continue
		}
		id, err := encodeTarget(map[string]any{
			"surface": "desktop", "pid": row.PID, "window": row.Window, "label": title,
		})
		if err != nil {
			continue
		}
		list = append(list, Target{ID: id, Label: title})
	}
	return list, nil
}

// browserTargets lists the tabs of the authorized Chrome session. The tab
// identifiers are the ones the local browser driver uses, so the task and
// the driver always agree on the page.
func (m *Manager) browserTargets() ([]Target, error) {
	program, err := m.chromeProgram()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	connection := "--autoConnect"
	port, err := cdpPort()
	if err != nil {
		return nil, err
	}
	if port != "" {
		connection = "--browser-url=http://127.0.0.1:" + port
	}
	client, err := startMCP(ctx, "node", []string{program, connection, "--no-usage-statistics", "--no-performance-crux",
		"--experimentalStructuredContent"}, osEnv(nil))
	if err != nil {
		return nil, errors.New("the authorized Chrome session cannot be reached")
	}
	defer client.close()
	result, err := client.call(ctx, "list_pages", map[string]any{})
	if err != nil {
		return nil, errors.New("the authorized Chrome session cannot be reached")
	}
	pages := pagesOf(result)
	list := []Target{}
	for _, page := range pages {
		id, ok := page["id"].(float64)
		if !ok {
			continue
		}
		url, _ := page["url"].(string)
		origin := originOf(url)
		if origin == "" {
			continue
		}
		labelText, _ := page["title"].(string)
		title := oneLine(labelText)
		label := fmt.Sprintf("%s [#%d] %s", origin, int64(id), title)
		target, err := encodeTarget(map[string]any{
			"surface": "browser", "page": int64(id), "origin": origin, "label": label,
		})
		if err != nil {
			continue
		}
		list = append(list, Target{ID: target, Label: label})
	}
	return list, nil
}

// pagesOf reads the page list of one driver answer.
func pagesOf(result map[string]any) []map[string]any {
	out := []map[string]any{}
	if structured, ok := result["structuredContent"].(map[string]any); ok {
		if list, ok := structured["pages"].([]any); ok {
			for _, item := range list {
				if page, ok := item.(map[string]any); ok {
					out = append(out, page)
				}
			}
			return out
		}
	}
	decoded := contentJSON(result)
	if list, ok := decoded["pages"].([]any); ok {
		for _, item := range list {
			if page, ok := item.(map[string]any); ok {
				out = append(out, page)
			}
		}
	}
	return out
}

// chromeProgram returns the browser driver of the installed package.
func (m *Manager) chromeProgram() (string, error) {
	cur, ok := m.loadInstall()
	if !ok {
		return "", errors.New("Lite IO is not installed")
	}
	relative := filepath.Join("node_modules", "chrome-devtools-mcp", "out", "Default",
		"gen", "src", "bin", "chrome-devtools-mcp.js")
	for _, root := range []string{filepath.Join(cur.Path, "npm"), cur.Path} {
		p := filepath.Join(root, relative)
		if fileExists(p) {
			return p, nil
		}
	}
	return "", errors.New("the browser driver of the installed package is missing. Use Repair to restore it.")
}

// encodeTarget turns a target into an opaque identifier.
func encodeTarget(value map[string]any) (string, error) {
	b, err := json.Marshal(value)
	if err != nil {
		return "", err
	}
	return "t:" + base64.RawURLEncoding.EncodeToString(b), nil
}

// decodeTarget reads an opaque identifier of the host.
func decodeTarget(id string) (map[string]any, error) {
	if !strings.HasPrefix(id, "t:") {
		return nil, errors.New("unknown target")
	}
	b, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(id, "t:"))
	if err != nil {
		return nil, errors.New("unknown target")
	}
	out := map[string]any{}
	if err = json.Unmarshal(b, &out); err != nil {
		return nil, errors.New("unknown target")
	}
	return out, nil
}

// targetEnv turns the selected targets into the environment of one task.
func targetEnv(selection Selection) (map[string]string, error) {
	env := map[string]string{}
	if selection.Desktop != "" {
		target, err := decodeTarget(selection.Desktop)
		if err != nil {
			return nil, errors.New("the selected window is not valid")
		}
		if target["surface"] != "desktop" {
			return nil, errors.New("the selected target is not a window")
		}
		pid, ok := target["pid"].(float64)
		window, ok2 := target["window"].(float64)
		if !ok || !ok2 || pid == 0 || window == 0 {
			return nil, errors.New("the selected window is not valid")
		}
		env["LITE_IO_WINDOW_PID"] = fmt.Sprint(int64(pid))
		env["LITE_IO_WINDOW_ID"] = fmt.Sprint(int64(window))
	}
	if selection.Browser != "" {
		target, err := decodeTarget(selection.Browser)
		if err != nil {
			return nil, errors.New("the selected tab is not valid")
		}
		if target["surface"] != "browser" {
			return nil, errors.New("the selected target is not a tab")
		}
		origin, _ := target["origin"].(string)
		page, ok := target["page"].(float64)
		if !ok || !validOrigin(origin) {
			return nil, errors.New("the selected tab is not valid")
		}
		env["LITE_IO_ORIGIN"] = origin
		env["LITE_IO_PAGE_ID"] = fmt.Sprint(int64(page))
		port, err := cdpPort()
		if err != nil {
			return nil, err
		}
		if port == "" {
			env["LITE_IO_CHROME"] = "auto"
		} else {
			env["LITE_IO_CDP_PORT"] = port
		}
	}
	return env, nil
}

// validOrigin accepts a plain web origin only.
func validOrigin(origin string) bool {
	host := origin
	if rest, ok := strings.CutPrefix(origin, "https://"); ok {
		host = rest
	} else if rest, ok := strings.CutPrefix(origin, "http://"); ok {
		host = rest
	} else {
		return false
	}
	if host == "" {
		return false
	}
	for _, c := range []byte(host) {
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9':
		case c == '.' || c == '-' || c == ':':
		default:
			return false
		}
	}
	return true
}

// originOf returns the origin of one page address.
func originOf(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil || u.Opaque != "" {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

// oneLine keeps a label on one line and short.
func oneLine(text string) string {
	clean := strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || r == '\t' {
			return ' '
		}
		return r
	}, strings.TrimSpace(text))
	if len(clean) > 120 {
		clean = clean[:120]
	}
	return strings.TrimSpace(clean)
}
