package pairing

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"lile/internal/provider"
)

// workspaceKey is a plausible AI service key of the supported shape.
func workspaceKey(marker string) string {
	return "sk-or-v1-" + strings.Repeat(marker, 64)
}

// credentialManager returns a manager whose workspace credential is the
// remembered key of a real provider store.
func credentialManager(t *testing.T, key string) (*Manager, *provider.Store) {
	t.Helper()
	m, dir := newTestManager(t)
	store := provider.NewStore(dir)
	if err := store.Save(provider.Config{
		Provider: provider.ProviderOpenRouter,
		Model:    provider.DefaultOpenRouterModel,
		Remember: true,
		Key:      key,
	}); err != nil {
		t.Fatal(err)
	}
	m.UseWorkspaceCredential(store.MatchesSavedCredential)
	return m, store
}

func TestWorkspaceCredentialOpensTheLocalBrowserSession(t *testing.T) {
	key := workspaceKey("a")
	m, _ := credentialManager(t, key)
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusAccepted) })

	login := serve(m, next, http.MethodPost, "/api/auth/local", "127.0.0.1:8080", "127.0.0.1:41000", "http://127.0.0.1:8080", "", "", map[string]string{"token": key}, "")
	if login.Code != http.StatusOK {
		t.Fatalf("workspace credential login status %d: %s", login.Code, login.Body)
	}
	var answer map[string]bool
	if err := json.Unmarshal(login.Body.Bytes(), &answer); err != nil || !answer["ok"] {
		t.Fatalf("workspace credential login answer %s", login.Body)
	}
	if strings.Contains(login.Body.String(), key) {
		t.Fatal("the answer echoed the credential")
	}
	cookie := responseCookie(t, login)
	if !cookie.HttpOnly || !cookie.Secure || cookie.SameSite != http.SameSiteStrictMode || cookie.MaxAge <= 0 {
		t.Fatalf("cookie flags/expiry are insufficient: %#v", cookie)
	}
	if got := serve(m, next, http.MethodGet, "/api/work", "127.0.0.1:8080", "127.0.0.1:41000", "http://127.0.0.1:8080", cookie.Value, "", nil, ""); got.Code != http.StatusAccepted {
		t.Fatalf("the session of the workspace credential does not reach the host: %d", got.Code)
	}
}

func TestWorkspaceCredentialRejectsEveryOtherToken(t *testing.T) {
	key := workspaceKey("a")
	m, store := credentialManager(t, key)
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusAccepted) })

	refused := map[string]string{
		"another key":        workspaceKey("b"),
		"a short key":        "sk-short",
		"a masked value":     "sk-or-v1-" + strings.Repeat("*", 12),
		"a missing token":    "",
		"the CLI bearer":     m.Token(),
		"a value of the env": "sk-" + strings.Repeat("c", 64),
	}
	for name, token := range refused {
		got := serve(m, next, http.MethodPost, "/api/auth/local", "127.0.0.1:8080", "127.0.0.1:41000", "http://127.0.0.1:8080", "", "", map[string]string{"token": token}, "")
		if got.Code != http.StatusUnauthorized {
			t.Fatalf("%s was accepted: %d", name, got.Code)
		}
		if len(got.Result().Cookies()) != 0 {
			t.Fatalf("%s opened a session", name)
		}
	}

	// A credential that is not remembered is not a saved credential, even
	// when the host still holds it in memory.
	if err := store.Save(provider.Config{Provider: provider.ProviderOpenRouter, Model: provider.DefaultOpenRouterModel, Key: key}); err != nil {
		t.Fatal(err)
	}
	if got := serve(m, next, http.MethodPost, "/api/auth/local", "127.0.0.1:8080", "127.0.0.1:41000", "http://127.0.0.1:8080", "", "", map[string]string{"token": key}, ""); got.Code != http.StatusUnauthorized {
		t.Fatalf("a forgotten credential opened a session: %d", got.Code)
	}

	// A revoked credential stops working at once.
	if err := store.Save(provider.Config{Provider: provider.ProviderOpenRouter, Model: provider.DefaultOpenRouterModel, Remember: true, Key: key}); err != nil {
		t.Fatal(err)
	}
	if got := serve(m, next, http.MethodPost, "/api/auth/local", "127.0.0.1:8080", "127.0.0.1:41000", "http://127.0.0.1:8080", "", "", map[string]string{"token": key}, ""); got.Code != http.StatusOK {
		t.Fatalf("the remembered credential did not open a session: %d", got.Code)
	}
	if err := store.Clear(); err != nil {
		t.Fatal(err)
	}
	if got := serve(m, next, http.MethodPost, "/api/auth/local", "127.0.0.1:8080", "127.0.0.1:41000", "http://127.0.0.1:8080", "", "", map[string]string{"token": key}, ""); got.Code != http.StatusUnauthorized {
		t.Fatalf("a revoked credential opened a session: %d", got.Code)
	}
}

func TestWorkspaceCredentialKeepsTheLocalGates(t *testing.T) {
	key := workspaceKey("a")
	m, _ := credentialManager(t, key)
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusAccepted) })

	if got := serve(m, next, http.MethodPost, "/api/auth/local", "127.0.0.1:8080", "192.0.2.1:41000", "http://127.0.0.1:8080", "", "", map[string]string{"token": key}, ""); got.Code != http.StatusForbidden {
		t.Fatalf("a remote peer opened a session: %d", got.Code)
	}
	if got := serve(m, next, http.MethodPost, "/api/auth/local", "127.0.0.1:8081", "127.0.0.1:41000", "http://127.0.0.1:8081", "", "", map[string]string{"token": key}, ""); got.Code != http.StatusForbidden {
		t.Fatalf("another port opened a session: %d", got.Code)
	}
	if got := serve(m, next, http.MethodPost, "/api/auth/local", "127.0.0.1:8080", "127.0.0.1:41000", "https://evil.example", "", "", map[string]string{"token": key}, ""); got.Code != http.StatusForbidden {
		t.Fatalf("a foreign origin opened a session: %d", got.Code)
	}
	if got := serve(m, next, http.MethodPost, "/api/auth/local", "127.0.0.1:8080", "127.0.0.1:41000", "", "", "", map[string]string{"token": key}, ""); got.Code != http.StatusForbidden {
		t.Fatalf("a request without origin opened a session: %d", got.Code)
	}
	if got := serve(m, next, http.MethodGet, "/api/auth/local", "127.0.0.1:8080", "127.0.0.1:41000", "http://127.0.0.1:8080", "", "", nil, ""); got.Code != http.StatusForbidden {
		t.Fatalf("the wrong method opened a session: %d", got.Code)
	}
}

func TestWorkspaceCredentialStaysApartFromTheCLI(t *testing.T) {
	key := workspaceKey("a")
	m, _ := credentialManager(t, key)
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusAccepted) })

	// The credential of the workspace never opens a CLI request.
	if got := serve(m, next, http.MethodGet, "/api/work", "127.0.0.1:8080", "127.0.0.1:41000", "http://127.0.0.1:8080", "", key, nil, ""); got.Code != http.StatusUnauthorized {
		t.Fatalf("the workspace credential was accepted as the CLI bearer: %d", got.Code)
	}
	// The CLI bearer stays a CLI bearer and never opens a browser session.
	if got := serve(m, next, http.MethodGet, "/api/work", "127.0.0.1:8080", "127.0.0.1:41000", "http://127.0.0.1:8080", "", m.Token(), nil, ""); got.Code != http.StatusAccepted {
		t.Fatalf("the CLI bearer lost its access: %d", got.Code)
	}
	login := serve(m, next, http.MethodPost, "/api/auth/local", "127.0.0.1:8080", "127.0.0.1:41000", "http://127.0.0.1:8080", "", m.Token(), map[string]string{"token": m.Token()}, "")
	if login.Code != http.StatusUnauthorized || len(login.Result().Cookies()) != 0 {
		t.Fatalf("the CLI bearer opened a browser session: %d", login.Code)
	}
}

func TestOneUseBootstrapSurvivesTheWorkspaceCredential(t *testing.T) {
	key := workspaceKey("a")
	m, _ := credentialManager(t, key)
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusAccepted) })

	bootstrap := m.Bootstrap()
	if got := serve(m, next, http.MethodPost, "/api/auth/local", "127.0.0.1:8080", "127.0.0.1:41000", "http://127.0.0.1:8080", "", "", map[string]string{"token": bootstrap}, ""); got.Code != http.StatusOK {
		t.Fatalf("the bootstrap token was refused: %d", got.Code)
	}
	if got := serve(m, next, http.MethodPost, "/api/auth/local", "127.0.0.1:8080", "127.0.0.1:41000", "http://127.0.0.1:8080", "", "", map[string]string{"token": bootstrap}, ""); got.Code != http.StatusUnauthorized {
		t.Fatalf("the bootstrap token was replayed: %d", got.Code)
	}
	// Without a workspace credential the bootstrap still works exactly once.
	plain, _ := newTestManager(t)
	token := plain.Bootstrap()
	if got := serve(plain, next, http.MethodPost, "/api/auth/local", "127.0.0.1:8080", "127.0.0.1:41000", "http://127.0.0.1:8080", "", "", map[string]string{"token": token}, ""); got.Code != http.StatusOK {
		t.Fatalf("the bootstrap token was refused without a workspace credential: %d", got.Code)
	}
	if got := serve(plain, next, http.MethodPost, "/api/auth/local", "127.0.0.1:8080", "127.0.0.1:41000", "http://127.0.0.1:8080", "", "", map[string]string{"token": key}, ""); got.Code != http.StatusUnauthorized {
		t.Fatalf("a key was accepted without a workspace credential: %d", got.Code)
	}
}
