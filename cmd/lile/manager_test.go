package main

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

// TestDesktopTargetCarriesTheScopedLaunchTicket proves that the window of the
// Lite App Manager carries the launch ticket of the host, and that the
// ordinary desktop window carries none.
func TestDesktopTargetCarriesTheScopedLaunchTicket(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/bootstrap" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"token":"session-token"}`))
	}))
	defer server.Close()
	client := client{url: server.URL, token: "local"}

	plain, err := desktopTarget(client, "")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(plain, "#local=session-token") || strings.Contains(plain, "liteapps") || strings.Contains(plain, "launch=") {
		t.Fatalf("the desktop window carries a launch ticket: %s", plain)
	}
	manager, err := desktopTarget(client, "ticket-value")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(manager, "?liteapps=1") || !strings.Contains(manager, "&launch=ticket-value") ||
		!strings.Contains(manager, "#local=session-token") {
		t.Fatalf("the manager window misses its launch ticket: %s", manager)
	}
}

func TestManagerHostStripsDebugAndProviderSecretsAndUsesOnlyControlledProfile(t *testing.T) {
	profile := filepath.Join(t.TempDir(), "manager-profile")
	got := managerHostEnvironment([]string{
		"PATH=C:\\Windows\\System32",
		"LILE_DEBUG_MCP=127.0.0.1:7777",
		"lile_data_dir=C:\\private",
		"OPENAI_API_KEY=secret",
		"ANTHROPIC_AUTH_TOKEN=secret",
		"LANG=en_US.UTF-8",
	}, profile)
	joined := strings.Join(got, "\n")
	for _, forbidden := range []string{"LILE_DEBUG_MCP", "lile_data_dir", "OPENAI_API_KEY", "ANTHROPIC_AUTH_TOKEN"} {
		if strings.Contains(joined, forbidden) {
			t.Fatalf("manager host environment retained %q: %v", forbidden, got)
		}
	}
	if !strings.Contains(joined, "PATH=") || !strings.Contains(joined, "LANG=") {
		t.Fatalf("manager host environment lost ordinary runtime variables: %v", got)
	}
	if !strings.Contains(joined, "LILE_BROWSER_DATA_DIR="+profile) || strings.Count(strings.ToUpper(joined), "LILE_") != 1 {
		t.Fatalf("manager host did not receive only the controlled isolated profile: %v", got)
	}
}

func TestManagerHostRejectsNonLocalOrMissingNativeHost(t *testing.T) {
	if err := launchManagerWindow("missing.exe", "https://example.com/api/desktop", filepath.Join(t.TempDir(), "profile")); err == nil || !strings.Contains(err.Error(), "local") {
		t.Fatalf("non-local manager URL was accepted: %v", err)
	}
	if err := launchManagerWindow("", "http://127.0.0.1:4321/api/desktop", filepath.Join(t.TempDir(), "profile")); err == nil || !strings.Contains(err.Error(), "WebView2") {
		t.Fatalf("missing native host was accepted: %v", err)
	}
}
