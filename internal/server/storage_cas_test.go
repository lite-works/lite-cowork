package server

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"lile/internal/miniapp"
)

func TestStorageCASRejectsStaleReadAndKeepsUnreadCompatibility(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "cas.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec(`CREATE TABLE miniapp_storage(app_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(app_id,key))`); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec("INSERT INTO miniapp_storage VALUES(?,?,?)", "cellar", "draft", `{"n":0}`); err != nil {
		t.Fatal(err)
	}
	first := &liteSession{id: "cellar"}
	stale := &liteSession{id: "cellar"}
	for _, session := range []*liteSession{first, stale} {
		var raw string
		if err = db.QueryRow("SELECT value FROM miniapp_storage WHERE app_id=? AND key=?", session.id, "draft").Scan(&raw); err != nil {
			t.Fatal(err)
		}
		session.rememberStorageRead("draft", storageDigest(raw, true))
	}
	if err = first.setStoredValueCAS(db, "draft", `{"n":1}`); err != nil {
		t.Fatalf("fresh write failed: %v", err)
	}
	if err = stale.setStoredValueCAS(db, "draft", `{"n":2}`); !errors.Is(err, errStorageConflict) {
		t.Fatalf("stale write error = %v, want conflict", err)
	}
	var got string
	if err = db.QueryRow("SELECT value FROM miniapp_storage WHERE app_id=? AND key=?", "cellar", "draft").Scan(&got); err != nil || got != `{"n":1}` {
		t.Fatalf("stored value = %s, err = %v; stale write overwrote fresh value", got, err)
	}
	// A session that never read a key retains the legacy set behavior.
	if err = (&liteSession{id: "cellar"}).setStoredValueCAS(db, "unread", `true`); err != nil {
		t.Fatalf("unread compatibility write failed: %v", err)
	}
}

func TestStorageCapabilityConflictRefreshAndWriteForCellarAndNews(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "handlers.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	a := &App{db: db}
	if _, err = db.Exec(`CREATE TABLE miniapp_storage(app_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(app_id,key))`); err != nil {
		t.Fatal(err)
	}

	call := func(t *testing.T, id, sessionKey, method, key string, value string) *httptest.ResponseRecorder {
		t.Helper()
		payload := map[string]any{"method": method, "key": key}
		if method == "storage.set" {
			payload["value"] = json.RawMessage(value)
		}
		body, marshalErr := json.Marshal(payload)
		if marshalErr != nil {
			t.Fatal(marshalErr)
		}
		r := httptest.NewRequest(http.MethodPost, "/api/app-bridge/"+id, bytes.NewReader(body))
		r.RemoteAddr = "127.0.0.1:23456"
		r.Host = "127.0.0.1"
		r.Header.Set("X-LiteApp-Session", sessionKey)
		w := httptest.NewRecorder()
		a.capabilityHTTP(w, r, id)
		return w
	}

	for _, id := range []string{"cellar", "news"} {
		t.Run(id, func(t *testing.T) {
			key := "draft"
			if id == "news" {
				key = "newsroom:v2:article-a"
			}
			if _, err := db.Exec("INSERT INTO miniapp_storage(app_id,key,value) VALUES(?,?,?) ON CONFLICT(app_id,key) DO UPDATE SET value=excluded.value", id, key, `{"revision":0}`); err != nil {
				t.Fatal(err)
			}
			first := &liteSession{id: id, manifest: miniapp.Manifest{ID: id, Permissions: []string{"storage"}}}
			stale := &liteSession{id: id, manifest: miniapp.Manifest{ID: id, Permissions: []string{"storage"}}}
			a.sessions.Store("first-"+id, first)
			a.sessions.Store("stale-"+id, stale)
			t.Cleanup(func() {
				a.sessions.Delete("first-" + id)
				a.sessions.Delete("stale-" + id)
			})
			if got := call(t, id, "first-"+id, "storage.get", key, "").Code; got != http.StatusOK {
				t.Fatalf("first read status = %d", got)
			}
			if got := call(t, id, "stale-"+id, "storage.get", key, "").Code; got != http.StatusOK {
				t.Fatalf("stale session initial read status = %d", got)
			}
			if got := call(t, id, "first-"+id, "storage.set", key, `{"revision":1}`).Code; got != http.StatusOK {
				t.Fatalf("fresh write status = %d", got)
			}
			if got := call(t, id, "stale-"+id, "storage.set", key, `{"revision":2}`).Code; got != http.StatusConflict {
				t.Fatalf("stale write status = %d, want %d", got, http.StatusConflict)
			}
			refreshed := call(t, id, "stale-"+id, "storage.get", key, "")
			if refreshed.Code != http.StatusOK || !bytes.Contains(refreshed.Body.Bytes(), []byte(`"revision":1`)) {
				t.Fatalf("refresh read = %d %s", refreshed.Code, refreshed.Body.String())
			}
			if got := call(t, id, "stale-"+id, "storage.set", key, `{"revision":2}`).Code; got != http.StatusOK {
				t.Fatalf("write after refreshed read status = %d", got)
			}
			var stored string
			if err := db.QueryRow("SELECT value FROM miniapp_storage WHERE app_id=? AND key=?", id, key).Scan(&stored); err != nil || stored != `{"revision":2}` {
				t.Fatalf("final value = %s, err = %v", stored, err)
			}
		})
	}
}

func TestNewsStorageCASPreservesDraftIndexMerge(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "news-merge.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	a := &App{db: db}
	const key = "newsroom:v2:draft-index"
	if _, err = db.Exec(`CREATE TABLE miniapp_storage(app_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(app_id,key))`); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec("INSERT INTO miniapp_storage VALUES(?,?,?)", "news", key, `["draft-1"]`); err != nil {
		t.Fatal(err)
	}
	session := &liteSession{id: "news", manifest: miniapp.Manifest{ID: "news", Permissions: []string{"storage"}}}
	a.sessions.Store("news-merge", session)
	defer a.sessions.Delete("news-merge")
	call := func(method, value string) *httptest.ResponseRecorder {
		payload := map[string]any{"method": method, "key": key}
		if method == "storage.set" {
			payload["value"] = json.RawMessage(value)
		}
		body, _ := json.Marshal(payload)
		r := httptest.NewRequest(http.MethodPost, "/api/app-bridge/news", bytes.NewReader(body))
		r.RemoteAddr = "127.0.0.1:23456"
		r.Host = "127.0.0.1"
		r.Header.Set("X-LiteApp-Session", "news-merge")
		w := httptest.NewRecorder()
		a.capabilityHTTP(w, r, "news")
		return w
	}
	if got := call("storage.get", "").Code; got != http.StatusOK {
		t.Fatalf("initial index read status = %d", got)
	}
	if _, err = mergeStoredValue(db, "news", key, json.RawMessage(`["scheduled-draft"]`)); err != nil {
		t.Fatal(err)
	}
	if got := call("storage.set", `["draft-1","ui-draft"]`).Code; got != http.StatusOK {
		t.Fatalf("stale index write status = %d", got)
	}
	var stored []string
	var raw string
	if err = db.QueryRow("SELECT value FROM miniapp_storage WHERE app_id=? AND key=?", "news", key).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal([]byte(raw), &stored); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"draft-1", "scheduled-draft", "ui-draft"} {
		found := false
		for _, got := range stored {
			if got == want {
				found = true
				break
			}
		}
		if !found {
			t.Errorf("merged draft index %v is missing %q", stored, want)
		}
	}
}
