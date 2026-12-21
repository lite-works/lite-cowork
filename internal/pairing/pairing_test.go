package pairing

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func newTestManager(t *testing.T) (*Manager, string) {
	t.Helper()
	dir := t.TempDir()
	m, err := New(dir, 8080)
	if err != nil {
		t.Fatal(err)
	}
	return m, dir
}

func serve(m *Manager, next http.Handler, method, path, host, remote, origin, cookie, bearer string, body any, fetchSite string) *httptest.ResponseRecorder {
	var b bytes.Buffer
	if body != nil {
		_ = json.NewEncoder(&b).Encode(body)
	}
	r := httptest.NewRequest(method, "http://"+host+path, &b)
	r.Host = host
	r.RemoteAddr = remote
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	if fetchSite != "" {
		r.Header.Set("Sec-Fetch-Site", fetchSite)
	}
	if bearer != "" {
		r.Header.Set("Authorization", "Bearer "+bearer)
	}
	if cookie != "" {
		r.AddCookie(&http.Cookie{Name: cookieName, Value: cookie})
	}
	if body != nil {
		r.Header.Set("Content-Type", "application/json")
	}
	w := httptest.NewRecorder()
	m.Wrap(next).ServeHTTP(w, r)
	return w
}

func responseCookie(t *testing.T, w *httptest.ResponseRecorder) *http.Cookie {
	t.Helper()
	for _, c := range w.Result().Cookies() {
		if c.Name == cookieName {
			return c
		}
	}
	t.Fatal("session cookie missing")
	return nil
}

func TestCLIBootstrapAndOneUseBrowserToken(t *testing.T) {
	m, dir := newTestManager(t)
	got, err := os.ReadFile(filepath.Join(dir, localTokenFile))
	if err != nil || string(bytes.TrimSpace(got)) != m.Token() {
		t.Fatalf("CLI token was not persisted: %v", err)
	}

	bootstrap := serve(m, http.NotFoundHandler(), http.MethodPost, "/api/bootstrap", "localhost:8080", "127.0.0.1:41000", "", "", m.Token(), nil, "")
	if bootstrap.Code != http.StatusOK {
		t.Fatalf("CLI bootstrap status %d: %s", bootstrap.Code, bootstrap.Body)
	}
	var payload struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(bootstrap.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Token == "" || payload.Token == m.Token() {
		t.Fatalf("bootstrap did not return a distinct ephemeral token: %q", payload.Token)
	}

	// A direct attempt to use the long-lived CLI bearer in the browser endpoint
	// must fail without consuming the valid ephemeral token.
	wrong := serve(m, http.NotFoundHandler(), http.MethodPost, "/api/auth/local", "localhost:8080", "127.0.0.1:41000", "http://localhost:8080", "", "", map[string]string{"token": m.Token()}, "")
	if wrong.Code != http.StatusUnauthorized {
		t.Fatalf("CLI bearer was accepted as browser bootstrap: %d", wrong.Code)
	}

	login := serve(m, http.NotFoundHandler(), http.MethodPost, "/api/auth/local", "localhost:8080", "127.0.0.1:41000", "http://localhost:8080", "", "", map[string]string{"token": payload.Token}, "")
	if login.Code != http.StatusOK {
		t.Fatalf("ephemeral browser bootstrap status %d: %s", login.Code, login.Body)
	}
	cookie := responseCookie(t, login)
	if !cookie.HttpOnly || !cookie.Secure || cookie.SameSite != http.SameSiteStrictMode || cookie.MaxAge <= 0 {
		t.Fatalf("cookie flags/expiry are insufficient: %#v", cookie)
	}
	if replay := serve(m, http.NotFoundHandler(), http.MethodPost, "/api/auth/local", "localhost:8080", "127.0.0.1:41000", "http://localhost:8080", "", "", map[string]string{"token": payload.Token}, ""); replay.Code != http.StatusUnauthorized {
		t.Fatalf("bootstrap token replay status %d", replay.Code)
	}

	// The CLI can also mint its ephemeral browser token directly for launcher
	// automation, without placing the long-lived bearer in the URL.
	launch := m.Bootstrap()
	if launch == "" || launch == m.Token() {
		t.Fatal("Manager.Bootstrap did not return an ephemeral token")
	}
}

func TestBootstrapExpiryAndRestartInvalidation(t *testing.T) {
	m, dir := newTestManager(t)
	expired := m.Bootstrap()
	h := hashSecret(expired)
	m.mu.Lock()
	entry := m.bootstraps[h]
	entry.ExpiresAt = time.Now().Add(-time.Second)
	m.bootstraps[h] = entry
	m.mu.Unlock()
	if m.consumeBootstrap(expired) {
		t.Fatal("expired bootstrap token was accepted")
	}

	fresh := m.Bootstrap()
	restarted, err := New(dir, 8080)
	if err != nil {
		t.Fatal(err)
	}
	if restarted.consumeBootstrap(fresh) {
		t.Fatal("bootstrap token survived manager restart")
	}
}

func TestCLIRequestsRequireDirectLoopbackAndExactPort(t *testing.T) {
	m, _ := newTestManager(t)
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Host-Handler", r.Method+" "+r.URL.Path)
		w.WriteHeader(http.StatusAccepted)
	})
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		got := serve(m, next, method, "/api/work", "localhost:8080", "127.0.0.1:41000", "", "", m.Token(), nil, "")
		if got.Code != http.StatusAccepted || got.Header().Get("X-Host-Handler") != method+" /api/work" {
			t.Fatalf("CLI %s pass-through status=%d header=%q", method, got.Code, got.Header().Get("X-Host-Handler"))
		}
	}
	if got := serve(m, next, http.MethodGet, "/api/work", "localhost:8081", "127.0.0.1:41000", "", "", m.Token(), nil, ""); got.Code != http.StatusForbidden {
		t.Fatalf("wrong port bearer request status %d", got.Code)
	}
	if got := serve(m, next, http.MethodGet, "/api/work", "localhost:8080", "192.0.2.10:41000", "", "", m.Token(), nil, ""); got.Code != http.StatusForbidden {
		t.Fatalf("non-loopback bearer request status %d", got.Code)
	}
	if got := serve(m, next, http.MethodGet, "/api/work", "localhost:8080", "127.0.0.1:41000", "", "", m.Token(), nil, ""); got.Code != http.StatusAccepted {
		t.Fatalf("local bearer request status %d", got.Code)
	}
	if got := serve(m, next, http.MethodPost, "/api/bootstrap", "localhost:8080", "127.0.0.1:41000", "", "", "wrong", nil, ""); got.Code != http.StatusUnauthorized {
		t.Fatalf("wrong CLI bearer status %d", got.Code)
	}

	forwarded := httptest.NewRequest(http.MethodGet, "http://localhost:8080/api/work", nil)
	forwarded.Host = "localhost:8080"
	forwarded.RemoteAddr = "127.0.0.1:41000"
	forwarded.Header.Set("Authorization", "Bearer "+m.Token())
	forwarded.Header.Set("X-Forwarded-For", "192.0.2.10")
	w := httptest.NewRecorder()
	m.Wrap(next).ServeHTTP(w, forwarded)
	if w.Code != http.StatusForbidden {
		t.Fatalf("forwarded loopback request status %d", w.Code)
	}
}

func TestPersistentSessionSameOriginAndLogout(t *testing.T) {
	m, dir := newTestManager(t)
	token := m.Bootstrap()
	login := serve(m, http.NotFoundHandler(), http.MethodPost, "/api/auth/local", "127.0.0.1:8080", "127.0.0.1:41000", "http://127.0.0.1:8080", "", "", map[string]string{"token": token}, "")
	if login.Code != http.StatusOK {
		t.Fatalf("login status %d: %s", login.Code, login.Body)
	}
	cookie := responseCookie(t, login)
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusAccepted) })

	if got := serve(m, next, http.MethodPost, "/api/apps/package", "127.0.0.1:8080", "127.0.0.1:41000", "http://127.0.0.1:8080", cookie.Value, "", nil, "same-origin"); got.Code != http.StatusForbidden {
		t.Fatalf("browser package handoff status %d", got.Code)
	}
	if got := serve(m, next, http.MethodPost, "/api/apps/package", "127.0.0.1:8080", "127.0.0.1:41000", "", "", m.Token(), nil, ""); got.Code != http.StatusAccepted {
		t.Fatalf("CLI package handoff status %d", got.Code)
	}
	restarted, err := New(dir, 8080)
	if err != nil {
		t.Fatal(err)
	}
	if got := serve(restarted, next, http.MethodGet, "/api/work", "127.0.0.1:8080", "127.0.0.1:41000", "", cookie.Value, "", nil, "same-origin"); got.Code != http.StatusAccepted {
		t.Fatalf("persisted same-origin session GET status %d", got.Code)
	}
	if got := serve(restarted, next, http.MethodPost, "/api/work", "127.0.0.1:8080", "127.0.0.1:41000", "https://evil.example", cookie.Value, "", nil, ""); got.Code != http.StatusForbidden {
		t.Fatalf("cross-origin session POST status %d", got.Code)
	}
	if got := serve(restarted, next, http.MethodGet, "/api/work", "127.0.0.1:8080", "127.0.0.1:41000", "", cookie.Value, "", nil, "cross-site"); got.Code != http.StatusForbidden {
		t.Fatalf("cross-site Origin-less GET status %d", got.Code)
	}
	if logout := serve(restarted, next, http.MethodPost, "/api/auth/logout", "127.0.0.1:8080", "127.0.0.1:41000", "http://127.0.0.1:8080", cookie.Value, "", nil, ""); logout.Code != http.StatusNoContent {
		t.Fatalf("logout status %d: %s", logout.Code, logout.Body)
	}
	if after := serve(restarted, next, http.MethodGet, "/api/work", "127.0.0.1:8080", "127.0.0.1:41000", "http://127.0.0.1:8080", cookie.Value, "", nil, ""); after.Code != http.StatusUnauthorized {
		t.Fatalf("revoked session status %d", after.Code)
	}
}

func TestStaticAssetsArePublicAndBrowserBootstrapIsLocalOnly(t *testing.T) {
	m, _ := newTestManager(t)
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })
	if got := serve(m, next, http.MethodGet, "/", "remote.example", "198.51.100.5:41000", "", "", "", nil, ""); got.Code != http.StatusNoContent {
		t.Fatalf("public static GET status %d", got.Code)
	}
	if got := serve(m, next, http.MethodPost, "/", "localhost:8080", "127.0.0.1:41000", "", "", "", nil, ""); got.Code != http.StatusMethodNotAllowed {
		t.Fatalf("static POST status %d", got.Code)
	}
	if got := serve(m, next, http.MethodPost, "/api/auth/local", "localhost:8080", "192.0.2.1:41000", "http://localhost:8080", "", "", map[string]string{"token": m.Bootstrap()}, ""); got.Code != http.StatusForbidden {
		t.Fatalf("remote browser bootstrap status %d", got.Code)
	}
	if got := serve(m, next, http.MethodPost, "/api/auth/local", "localhost:8080", "127.0.0.1:41000", "https://evil.example", "", "", map[string]string{"token": m.Bootstrap()}, ""); got.Code != http.StatusForbidden {
		t.Fatalf("foreign-origin bootstrap status %d", got.Code)
	}
	if got := serve(m, next, http.MethodPost, "/api/auth/local", "localhost:8080", "127.0.0.1:41000", "http://localhost:8080", "", "", map[string]string{"token": "guess"}, ""); got.Code != http.StatusUnauthorized {
		t.Fatalf("guessed bootstrap token status %d", got.Code)
	}
}
