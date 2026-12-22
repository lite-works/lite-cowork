package server

import (
	"context"
	"encoding/json"
	"errors"
	"lile/internal/liteio"
	"net/http"
	"testing"
)

type fakeNativeToolsManager struct{ components []liteio.Component }

func (m fakeNativeToolsManager) Components() []liteio.Component { return m.components }
func (m fakeNativeToolsManager) Check(context.Context) liteio.NativeStatus {
	return liteio.NativeStatus{Components: m.components, ComputerIssue: "missing", BrowserIssue: "missing", Issue: "none"}
}
func (fakeNativeToolsManager) Targets(context.Context, string) ([]liteio.Target, error) {
	return nil, errors.New("synthetic missing target")
}
func (fakeNativeToolsManager) List(context.Context, bool, bool) (liteio.NativeTools, error) {
	return liteio.NativeTools{}, errors.New("synthetic unavailable")
}

func syntheticComponents() []liteio.Component {
	return []liteio.Component{
		{ID: "chrome", Name: "Google Chrome", Status: "missing"}, {ID: "node", Name: "Node.js", Status: "missing"},
		{ID: "chrome-mcp", Name: "Chrome DevTools MCP", Status: "missing"}, {ID: "windows-mcp", Name: "Windows MCP", Status: "missing"},
		{ID: "docker", Name: "Docker", Status: "missing", Required: true},
	}
}

func TestNativeCheckRequiresUsableTargetsPerSurface(t *testing.T) {
	base := liteio.NativeStatus{WindowsDiscovered: true, ChromeDiscovered: true}
	checked := verifyNativeTargets(base, func(surface string) ([]liteio.Target, error) {
		switch surface {
		case "desktop":
			return []liteio.Target{{ID: "w"}}, nil
		case "browser":
			return nil, errors.New("no authorized tabs")
		default:
			t.Fatalf("unexpected surface %q", surface)
			return nil, nil
		}
	})
	if !checked.Computer || checked.Browser || checked.ComputerIssue != "" || checked.BrowserIssue == "" {
		t.Fatalf("per-surface availability was not validated: %+v", checked)
	}

	checked = verifyNativeTargets(base, func(string) ([]liteio.Target, error) { return nil, nil })
	if checked.Computer || checked.Browser || checked.Issue == "" || checked.ComputerIssue == "" || checked.BrowserIssue == "" {
		t.Fatalf("empty enumeration was marked ready: %+v", checked)
	}
}

func TestNativeToolsGetUsesCachedStatusAndPostCheckUpdatesIt(t *testing.T) {
	a, _, h := testApp(t)
	a.nativeToolsFactory = func() nativeToolsManager { return fakeNativeToolsManager{components: syntheticComponents()} }
	w := request(t, h, http.MethodGet, "/api/native-tools", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("GET status %d: %s", w.Code, w.Body)
	}
	var first map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &first); err != nil {
		t.Fatal(err)
	}
	if first["computer"] != false || first["browser"] != false {
		t.Fatalf("initial cached status = %v", first)
	}
	components, ok := first["components"].([]any)
	if !ok || len(components) != 5 {
		t.Fatalf("initial GET must show five read-only component checks: %#v", first["components"])
	}
	for i, id := range []string{"chrome", "node", "chrome-mcp", "windows-mcp", "docker"} {
		component, ok := components[i].(map[string]any)
		if !ok || component["id"] != id || component["status"] != "missing" {
			t.Fatalf("initial GET component %s = %#v", id, components[i])
		}
	}
	// No package is installed in this test, so check records both failures.
	w = request(t, h, http.MethodPost, "/api/native-tools", map[string]string{"action": "check"})
	if w.Code != http.StatusOK {
		t.Fatalf("POST check status %d: %s", w.Code, w.Body)
	}
	var checked map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &checked); err != nil {
		t.Fatal(err)
	}
	if checked["issue"] == nil || checked["computerIssue"] == nil || checked["browserIssue"] == nil {
		t.Fatalf("check did not report missing dependencies: %v", checked)
	}
	if len(checked["components"].([]any)) != 5 {
		t.Fatalf("POST check lost component status: %#v", checked["components"])
	}
	w = request(t, h, http.MethodGet, "/api/native-tools", nil)
	var cached map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &cached); err != nil {
		t.Fatal(err)
	}
	if cached["issue"] != checked["issue"] {
		t.Fatalf("GET cache = %v, POST result = %v", cached, checked)
	}
	_ = a
}
