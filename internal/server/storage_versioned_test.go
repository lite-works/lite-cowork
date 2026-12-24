package server

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"testing"

	"lile/internal/miniapp"
)

func TestVersionedStorageCapability(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "versioned.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err = db.Exec(`CREATE TABLE miniapp_storage(app_id TEXT NOT NULL,key TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(app_id,key))`); err != nil {
		t.Fatal(err)
	}
	a := &App{db: db}
	for _, id := range []string{"news", "ordering", "denied"} {
		permissions := []string{"storage"}
		if id == "denied" {
			permissions = nil
		}
		a.sessions.Store(id, &liteSession{id: id, manifest: miniapp.Manifest{ID: id, Permissions: permissions}})
	}
	call := func(id string, payload map[string]any) *httptest.ResponseRecorder {
		raw, e := json.Marshal(payload)
		if e != nil {
			t.Fatal(e)
		}
		req := httptest.NewRequest(http.MethodPost, "/api/app-bridge/"+id, bytes.NewReader(raw))
		req.RemoteAddr = "127.0.0.1:1234"
		req.Host = "127.0.0.1"
		req.Header.Set("X-LiteApp-Session", id)
		w := httptest.NewRecorder()
		a.capabilityHTTP(w, req, id)
		return w
	}
	read := func(id, key string) (json.RawMessage, string) {
		t.Helper()
		w := call(id, map[string]any{"method": "storage.getVersioned", "key": key})
		if w.Code != http.StatusOK {
			t.Fatalf("read %s: %d %s", key, w.Code, w.Body.String())
		}
		var envelope struct {
			Value struct {
				Value   json.RawMessage `json:"value"`
				Version string          `json:"version"`
			} `json:"value"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &envelope); err != nil {
			t.Fatal(err)
		}
		return envelope.Value.Value, envelope.Value.Version
	}
	write := func(id, key, version string, value any) *httptest.ResponseRecorder {
		return call(id, map[string]any{"method": "storage.setVersioned", "key": key, "expectedVersion": version, "value": value})
	}
	const draftA = "newsroom:v2:draft:a"
	const draftB = "newsroom:v2:draft:b"
	if value, version := read("news", draftA); string(value) != "null" || version != "missing" {
		t.Fatalf("missing = %s %s", value, version)
	}
	if w := write("news", draftA, "missing", map[string]any{"title": "first"}); w.Code != 200 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	_, oldA := read("news", draftA)
	if w := write("news", draftB, "missing", map[string]any{"title": "other"}); w.Code != 200 {
		t.Fatalf("other draft: %d", w.Code)
	}
	_, oldB := read("news", draftB)
	// A separate signed MCP writer changes A. A later read must not authorize
	// a write based on the old value held by the editor.
	_, revision, err := appStorageSnapshot(db, "news")
	if err != nil {
		t.Fatal(err)
	}
	script := []byte(`globalThis.liteInvoke=(name,args,storage)=>({result:{ok:true},writes:{"newsroom:v2:draft:a":{title:"mcp"}}});`)
	args := json.RawMessage(fmt.Sprintf(`{"requestId":"mcp-update","expectedRevision":"%s","title":"mcp"}`, revision))
	if _, err = invokeSignedHandlerWithConfirm(db, "news", "test-caller", script, handlerTool("write"), args, func() error { return nil }, func(_, _, _ string) bool { return true }); err != nil {
		t.Fatal(err)
	}
	current, newA := read("news", draftA)
	if string(current) != `{"title":"mcp"}` || newA == oldA {
		t.Fatalf("MCP update not observed: %s", current)
	}
	stale := write("news", draftA, oldA, map[string]any{"title": "stale"})
	if stale.Code != http.StatusConflict || !bytes.Contains(stale.Body.Bytes(), []byte(`"code":"storage_conflict"`)) {
		t.Fatalf("stale write: %d %s", stale.Code, stale.Body.String())
	}
	// Switching selection and saving a recovered copy leaves B unchanged.
	_, _ = read("news", draftB)
	if w := write("news", "newsroom:v2:recovery:a", "missing", map[string]any{"title": "recovery"}); w.Code != 200 {
		t.Fatalf("recovery: %d", w.Code)
	}
	if _, version := read("news", draftB); version != oldB {
		t.Fatal("unrelated draft version changed")
	}
	// Two writers using one version cannot both replace the record.
	var wg sync.WaitGroup
	statuses := make(chan int, 2)
	for _, title := range []string{"one", "two"} {
		wg.Add(1)
		go func(title string) {
			defer wg.Done()
			statuses <- write("news", draftA, newA, map[string]any{"title": title}).Code
		}(title)
	}
	wg.Wait()
	close(statuses)
	success, conflict := 0, 0
	for status := range statuses {
		if status == 200 {
			success++
		} else if status == 409 {
			conflict++
		} else {
			t.Errorf("unexpected status %d", status)
		}
	}
	if success != 1 || conflict != 1 {
		t.Fatalf("concurrent writes: success=%d conflict=%d", success, conflict)
	}
	// A different app cannot see News data, and can use the same key safely.
	if value, version := read("ordering", draftA); string(value) != "null" || version != "missing" {
		t.Fatal("cross-app data exposed")
	}
	if w := write("ordering", draftA, "missing", map[string]any{"cases": 48}); w.Code != 200 {
		t.Fatalf("Cellar write: %d", w.Code)
	}
	if w := call("denied", map[string]any{"method": "storage.getVersioned", "key": draftA}); w.Code != 403 {
		t.Fatalf("permission bypass: %d", w.Code)
	}
	if w := write("news", draftA, "", true); w.Code != 403 {
		t.Fatalf("missing expected version: %d", w.Code)
	}
	if w := write("news", draftA, "invalid", true); w.Code != 403 {
		t.Fatalf("invalid version: %d", w.Code)
	}
}
