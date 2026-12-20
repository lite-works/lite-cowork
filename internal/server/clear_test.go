package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"lile/internal/provider"
)

func TestHandlerClearsSettingsOnLocalRequest(t *testing.T) {
	a, _, handler := testApp(t)
	storeProvider(t, a, provider.Config{Provider: "openrouter", Model: Model, Key: "synthetic-secret"})
	w := request(t, handler, http.MethodDelete, "/api/settings", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("DELETE settings = %d %s", w.Code, w.Body)
	}
	state := request(t, handler, http.MethodGet, "/api/state", nil)
	if state.Code != http.StatusOK {
		t.Fatalf("state after DELETE = %d %s", state.Code, state.Body)
	}
	if strings.Contains(state.Body.String(), "synthetic-secret") {
		t.Fatal("cleared settings still published the key")
	}
	if !strings.Contains(state.Body.String(), `"ready":false`) {
		t.Fatalf("state after DELETE = %s", state.Body.String())
	}
	if w := request(t, handler, http.MethodDelete, "/api/settings", nil); w.Code != http.StatusOK {
		t.Fatalf("repeated DELETE settings = %d %s", w.Code, w.Body)
	}
}

func TestHandlerRejectsRemoteSettingsClear(t *testing.T) {
	a, _, handler := testApp(t)
	storeProvider(t, a, provider.Config{Provider: "openrouter", Model: Model, Key: "synthetic-secret"})
	req := httptest.NewRequest(http.MethodDelete, "/api/settings", nil)
	req.RemoteAddr = "192.0.2.10:43210"
	req.Host = "lite-cowork.example"
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("remote DELETE settings = %d %s", w.Code, w.Body)
	}
	state := request(t, handler, http.MethodGet, "/api/state", nil)
	if !strings.Contains(state.Body.String(), `"ready":true`) {
		t.Fatalf("remote request changed the settings: %s", state.Body.String())
	}
}
