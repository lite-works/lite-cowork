package main

import (
	"net/http"
	"net/http/httptest"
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
