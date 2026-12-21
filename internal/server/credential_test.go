package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"lile/internal/pairing"
	"lile/internal/provider"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// hostBundle is the local host of a test: the app, the pairing manager and
// the settings of one workspace.
type hostBundle struct {
	app  *App
	auth *pairing.Manager
	dir  string
}

func newHostBundle(t *testing.T) *hostBundle {
	t.Helper()
	dir := t.TempDir()
	app, err := Open(dir, func() {})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = app.Close() })
	auth, err := pairing.New(dir, 8080)
	if err != nil {
		t.Fatal(err)
	}
	auth.UseWorkspaceCredential(app.MatchesWorkspaceCredential)
	return &hostBundle{app: app, auth: auth, dir: dir}
}

// request sends a request to the local host the way a browser does.
func (h *hostBundle) request(t *testing.T, method, path, origin, cookie, bearer string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var buffer bytes.Buffer
	if body != nil {
		_ = json.NewEncoder(&buffer).Encode(body)
	}
	r := httptest.NewRequest(method, "http://127.0.0.1:8080"+path, &buffer)
	r.Host = "127.0.0.1:8080"
	r.RemoteAddr = "127.0.0.1:41000"
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	if bearer != "" {
		r.Header.Set("Authorization", "Bearer "+bearer)
	}
	if cookie != "" {
		r.AddCookie(&http.Cookie{Name: "lile_session", Value: cookie})
	}
	if body != nil {
		r.Header.Set("Content-Type", "application/json")
	}
	w := httptest.NewRecorder()
	h.auth.Wrap(h.app.Handler(os.DirFS(h.dir))).ServeHTTP(w, r)
	return w
}

func (h *hostBundle) sessionCookie(t *testing.T, w *httptest.ResponseRecorder) string {
	t.Helper()
	for _, c := range w.Result().Cookies() {
		if c.Name == "lile_session" {
			return c.Value
		}
	}
	t.Fatal("the session cookie is missing")
	return ""
}

func TestSavedCredentialOpensTheLocalBrowserSession(t *testing.T) {
	host := newHostBundle(t)
	key := "sk-or-v1-" + strings.Repeat("a", 64)
	if err := host.app.provider.Save(provider.Config{
		Provider: provider.ProviderOpenRouter,
		Model:    provider.DefaultOpenRouterModel,
		Remember: true,
		Key:      key,
	}); err != nil {
		t.Fatal(err)
	}

	settings := filepath.Join(host.dir, "provider.json")
	before, err := os.ReadFile(settings)
	if err != nil {
		t.Fatal(err)
	}
	filesBefore := dirEntries(t, host.dir)

	// The local host never reaches the outside while a session is opened.
	old := checkHTTPClient
	defer func() { checkHTTPClient = old }()
	checkHTTPClient = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		t.Errorf("an outbound request was made: %s", r.URL)
		return nil, errors.New("no network")
	})}

	login := host.request(t, http.MethodPost, "/api/auth/local", "http://127.0.0.1:8080", "", "", map[string]string{"token": key})
	if login.Code != http.StatusOK {
		t.Fatalf("login status %d: %s", login.Code, login.Body)
	}
	if strings.Contains(login.Body.String(), key) {
		t.Fatal("the answer echoed the credential")
	}
	cookie := host.sessionCookie(t, login)

	state := host.request(t, http.MethodGet, "/api/state", "http://127.0.0.1:8080", cookie, "", nil)
	if state.Code != http.StatusOK {
		t.Fatalf("the session does not reach the host: %d %s", state.Code, state.Body)
	}

	// The login leaves the settings and the workspace untouched.
	after, err := os.ReadFile(settings)
	if err != nil {
		t.Fatal(err)
	}
	if string(before) != string(after) {
		t.Fatal("the login changed the saved settings")
	}
	if filesAfter := dirEntries(t, host.dir); !equalStrings(filesAfter, filesBefore, "sessions.json") {
		t.Fatalf("the login wrote files: %v", filesAfter)
	}
}

func TestSavedCredentialFollowsTheCurrentSettings(t *testing.T) {
	host := newHostBundle(t)
	key := "sk-or-v1-" + strings.Repeat("a", 64)
	other := "sk-or-v1-" + strings.Repeat("b", 64)
	remember := func(value string) {
		t.Helper()
		if err := host.app.provider.Save(provider.Config{
			Provider: provider.ProviderOpenRouter,
			Model:    provider.DefaultOpenRouterModel,
			Remember: true,
			Key:      value,
		}); err != nil {
			t.Fatal(err)
		}
	}

	remember(key)
	if got := host.request(t, http.MethodPost, "/api/auth/local", "http://127.0.0.1:8080", "", "", map[string]string{"token": key}); got.Code != http.StatusOK {
		t.Fatalf("the saved credential was refused: %d", got.Code)
	}

	// A rotated credential replaces the old one at once.
	remember(other)
	if got := host.request(t, http.MethodPost, "/api/auth/local", "http://127.0.0.1:8080", "", "", map[string]string{"token": key}); got.Code != http.StatusUnauthorized {
		t.Fatalf("a rotated credential opened a session: %d", got.Code)
	}
	if got := host.request(t, http.MethodPost, "/api/auth/local", "http://127.0.0.1:8080", "", "", map[string]string{"token": other}); got.Code != http.StatusOK {
		t.Fatalf("the current credential was refused: %d", got.Code)
	}

	// A revoked credential opens no session.
	if err := host.app.provider.Clear(); err != nil {
		t.Fatal(err)
	}
	if got := host.request(t, http.MethodPost, "/api/auth/local", "http://127.0.0.1:8080", "", "", map[string]string{"token": other}); got.Code != http.StatusUnauthorized {
		t.Fatalf("a revoked credential opened a session: %d", got.Code)
	}
}

func TestSavedCredentialKeepsTheCLIAndTheGatesApart(t *testing.T) {
	host := newHostBundle(t)
	key := "sk-or-v1-" + strings.Repeat("a", 64)
	if err := host.app.provider.Save(provider.Config{
		Provider: provider.ProviderOpenRouter,
		Model:    provider.DefaultOpenRouterModel,
		Remember: true,
		Key:      key,
	}); err != nil {
		t.Fatal(err)
	}

	// The CLI bearer never opens a browser session.
	login := host.request(t, http.MethodPost, "/api/auth/local", "http://127.0.0.1:8080", "", host.auth.Token(), map[string]string{"token": host.auth.Token()})
	if login.Code != http.StatusUnauthorized || len(login.Result().Cookies()) != 0 {
		t.Fatalf("the CLI bearer opened a browser session: %d", login.Code)
	}
	// The CLI bearer keeps its own access.
	if got := host.request(t, http.MethodGet, "/api/state", "", "", host.auth.Token(), nil); got.Code != http.StatusOK {
		t.Fatalf("the CLI bearer lost its access: %d", got.Code)
	}
	// The provider credential never becomes the CLI bearer.
	if got := host.request(t, http.MethodGet, "/api/state", "http://127.0.0.1:8080", "", key, nil); got.Code != http.StatusUnauthorized {
		t.Fatalf("the provider credential was accepted as the CLI bearer: %d", got.Code)
	}
	// A foreign origin, another port and a remote peer are refused.
	if got := host.request(t, http.MethodPost, "/api/auth/local", "https://evil.example", "", "", map[string]string{"token": key}); got.Code != http.StatusForbidden {
		t.Fatalf("a foreign origin opened a session: %d", got.Code)
	}
	if got := host.request(t, http.MethodPost, "/api/auth/local", "", "", "", map[string]string{"token": key}); got.Code != http.StatusForbidden {
		t.Fatalf("a request without origin opened a session: %d", got.Code)
	}
}

// dirEntries lists the names of the files of a directory.
func dirEntries(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	sort.Strings(names)
	return names
}

// equalStrings compares two lists of names and tolerates the given additions.
func equalStrings(a, b []string, allowed ...string) bool {
	set := map[string]bool{}
	for _, name := range a {
		set[name] = true
	}
	for _, name := range b {
		delete(set, name)
	}
	for _, name := range allowed {
		delete(set, name)
	}
	return len(set) == 0
}
