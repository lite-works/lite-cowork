package server

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func accessRequest(t *testing.T, a *App, method, target string, payload any) *httptest.ResponseRecorder {
	t.Helper()
	var body strings.Reader
	if payload == nil {
		body = *strings.NewReader("")
	} else {
		encoded, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		body = *strings.NewReader(string(encoded))
	}
	r := httptest.NewRequest(method, target, &body)
	w := httptest.NewRecorder()
	if err := a.accessHTTP(w, r); err != nil {
		respond(w, nil, err)
	}
	return w
}

func TestAccessModeDefaultsAndPersistsAcrossRestart(t *testing.T) {
	state := filepath.Join(t.TempDir(), "state")
	a, err := Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := a.mode(); got != "ask" {
		t.Fatalf("default mode=%q", got)
	}
	get := accessRequest(t, a, http.MethodGet, "/api/access", nil)
	if get.Code != http.StatusOK || !strings.Contains(get.Body.String(), `"mode":"ask"`) {
		t.Fatalf("GET mode=%d %s", get.Code, get.Body)
	}
	post := accessRequest(t, a, http.MethodPost, "/api/access", map[string]string{"mode": "auto"})
	if post.Code != http.StatusOK || a.mode() != "auto" {
		t.Fatalf("POST mode=%d %s persisted=%s", post.Code, post.Body, a.mode())
	}
	invalid := accessRequest(t, a, http.MethodPost, "/api/access", map[string]string{"mode": "always"})
	if invalid.Code != http.StatusBadRequest || a.mode() != "auto" {
		t.Fatalf("invalid mode=%d %s persisted=%s", invalid.Code, invalid.Body, a.mode())
	}
	a.Close()
	b, err := Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if got := b.mode(); got != "auto" {
		t.Fatalf("mode after restart=%q", got)
	}
}

func TestWriteHTTPAskConfirmationHashAndAtomicSave(t *testing.T) {
	a, err := Open(filepath.Join(t.TempDir(), "state"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	root := filepath.Join(t.TempDir(), "project")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "notes.txt"), []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	p, err := a.add(root)
	if err != nil {
		t.Fatal(err)
	}
	query := url.Values{"workspace": {p.ID}, "path": {"notes.txt"}}
	endpoint := "/api/file?" + query.Encode()
	oldHash := sha256Hex([]byte("old"))
	call := func(confirm, hash, content string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPut, endpoint, strings.NewReader(content))
		r.Header.Set("X-Original-SHA256", hash)
		if confirm != "" {
			r.Header.Set("X-Confirm-Write", confirm)
		}
		w := httptest.NewRecorder()
		if err := a.writeHTTP(w, r); err != nil {
			respond(w, nil, err)
		}
		return w
	}
	missing := call("", oldHash, "new")
	if missing.Code != http.StatusBadRequest || !strings.Contains(missing.Body.String(), "confirmation") {
		t.Fatalf("missing confirmation=%d %s", missing.Code, missing.Body)
	}
	assertContents(t, filepath.Join(root, "notes.txt"), "old")
	saved := call("yes", oldHash, "new")
	if saved.Code != http.StatusOK || !strings.Contains(saved.Body.String(), sha256Hex([]byte("new"))) {
		t.Fatalf("save=%d %s", saved.Code, saved.Body)
	}
	assertContents(t, filepath.Join(root, "notes.txt"), "new")
	stale := call("yes", oldHash, "overwrite")
	if stale.Code != http.StatusBadRequest || !strings.Contains(stale.Body.String(), "changed since") {
		t.Fatalf("stale overwrite=%d %s", stale.Code, stale.Body)
	}
	assertContents(t, filepath.Join(root, "notes.txt"), "new")
}

func TestWriteHTTPAutomaticModeStillChecksCurrentHash(t *testing.T) {
	a, err := Open(filepath.Join(t.TempDir(), "state"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	if _, err := a.db.Exec(`CREATE TABLE access_settings (key TEXT PRIMARY KEY, mode TEXT NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	if _, err := a.db.Exec(`INSERT INTO access_settings(key,mode) VALUES('mode','auto')`); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(t.TempDir(), "project")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "file.txt"), []byte("before"), 0600); err != nil {
		t.Fatal(err)
	}
	p, err := a.add(root)
	if err != nil {
		t.Fatal(err)
	}
	target := "/api/file?" + url.Values{"workspace": {p.ID}, "path": {"file.txt"}}.Encode()
	r := httptest.NewRequest(http.MethodPut, target, strings.NewReader("after"))
	r.Header.Set("X-Original-SHA256", sha256Hex([]byte("before")))
	w := httptest.NewRecorder()
	if err := a.writeHTTP(w, r); err != nil {
		respond(w, nil, err)
	}
	if w.Code != http.StatusOK {
		t.Fatalf("automatic save=%d %s", w.Code, w.Body)
	}
	assertContents(t, filepath.Join(root, "file.txt"), "after")
}

func sha256Hex(data []byte) string { sum := sha256.Sum256(data); return hex.EncodeToString(sum[:]) }

func assertContents(t *testing.T, path, want string) {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != want {
		t.Fatalf("%s=%q, want %q", path, b, want)
	}
}
