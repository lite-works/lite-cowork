package server

import (
	"encoding/json"
	"errors"
	"lile/internal/liteio"
	"net/http"
	"testing"
)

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
