package server

import (
	"database/sql"
	"encoding/json"
	"strings"
	"testing"

	"github.com/dop251/goja"
	"lile/internal/miniapp"
	_ "modernc.org/sqlite"
)

func TestLiteAppTextEncoderUTF8(t *testing.T) {
	vm := goja.New()
	if err := installLiteAppTextEncoder(vm); err != nil {
		t.Fatal(err)
	}
	value, err := vm.RunString(`JSON.stringify([
  Array.from(new TextEncoder().encode("A")),
  Array.from(new TextEncoder().encode("中")),
  Array.from(new TextEncoder().encode("😀")),
  Array.from(new TextEncoder().encode("\uD800"))
])`)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := value.String(), `[[65],[228,184,173],[240,159,152,128],[239,191,189]]`; got != want {
		t.Fatalf("UTF-8 encoding mismatch: got %s, want %s", got, want)
	}
}

func handlerDB(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", t.TempDir()+"/handler.sqlite")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	if _, err = db.Exec(`CREATE TABLE miniapp_storage(app_id TEXT NOT NULL,key TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(app_id,key))`); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(`INSERT INTO miniapp_storage VALUES('news','newsroom:v2:draft-index','["a"]'),('other','other:key','{"private":true}')`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func handlerTool(risk string) miniapp.MCPTool {
	return miniapp.MCPTool{Name: "draft_create", ReadOnly: risk == "read", Shape: "handler", Resource: "app.handler", Risk: risk, Fields: []string{"result"}, InputSchema: json.RawMessage(`{"type":"object","properties":{"requestId":{"type":"string"},"expectedRevision":{"type":"string"},"title":{"type":"string"}},"required":["requestId","expectedRevision","title"],"additionalProperties":false}`)}
}

func TestInvokeSignedHandlerReadIsScopedAndRejectsWrites(t *testing.T) {
	db := handlerDB(t)
	storage, revision, err := appStorageSnapshot(db, "news")
	if err != nil {
		t.Fatal(err)
	}
	_ = storage
	tool := handlerTool("read")
	args := json.RawMessage(`{"requestId":"r1","expectedRevision":"` + revision + `","title":"Hello"}`)
	script := []byte(`globalThis.liteInvoke=(name,args,storage)=>({result:{ids:storage["newsroom:v2:draft-index"]}});`)
	result, err := invokeSignedHandlerWithConfirm(db, "news", "sample", script, tool, args, func() error { return nil }, func(_, _, _ string) bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(result)
	if !strings.Contains(string(encoded), `"ids":["a"]`) || strings.Contains(string(encoded), "private") {
		t.Fatalf("unexpected scoped result: %s", encoded)
	}
	badScript := []byte(`globalThis.liteInvoke=(name,args,storage)=>({result:{ok:true},writes:{"newsroom:v2:draft-index":["b"]}});`)
	if _, err = invokeSignedHandlerWithConfirm(db, "news", "sample", badScript, tool, args, func() error { return nil }, func(_, _, _ string) bool { return true }); err == nil {
		t.Fatal("read-only handler write was accepted")
	}
}

func TestInvokeSignedHandlerWriteRevisionAndIdempotency(t *testing.T) {
	db := handlerDB(t)
	_, revision, err := appStorageSnapshot(db, "news")
	if err != nil {
		t.Fatal(err)
	}
	tool := handlerTool("write")
	args := json.RawMessage(`{"requestId":"request-one","expectedRevision":"` + revision + `","title":"Draft"}`)
	script := []byte(`globalThis.liteInvoke=(name,args,storage)=>({result:{saved:args.title},writes:{"newsroom:v2:draft-index":["a","b"]}});`)
	result, err := invokeSignedHandlerWithConfirm(db, "news", "sample", script, tool, args, func() error { return nil }, func(_, _, _ string) bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(result)
	if !strings.Contains(string(encoded), "revision") || !strings.Contains(string(encoded), `"changedKeys":["newsroom:v2:draft-index"]`) {
		t.Fatalf("missing revision or metadata-only changed key: %s", encoded)
	}
	var stored string
	if err = db.QueryRow(`SELECT value FROM miniapp_storage WHERE app_id='news' AND key='newsroom:v2:draft-index'`).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored != `["a","b"]` {
		t.Fatalf("unexpected stored result %s", stored)
	}
	replayed, err := invokeSignedHandlerWithConfirm(db, "news", "sample", script, tool, args, func() error { return nil }, func(_, _, _ string) bool { return true })
	if err != nil {
		t.Fatalf("idempotent replay failed: %v", err)
	}
	replayBytes, _ := json.Marshal(replayed)
	if string(replayBytes) != string(encoded) {
		t.Fatalf("replay changed response: %s != %s", replayBytes, encoded)
	}
	stale := json.RawMessage(`{"requestId":"request-two","expectedRevision":"` + revision + `","title":"Stale"}`)
	if _, err = invokeSignedHandlerWithConfirm(db, "news", "sample", script, tool, stale, func() error { return nil }, func(_, _, _ string) bool { return true }); err == nil {
		t.Fatal("stale write was accepted")
	}
}

func TestInvokeSignedHandlerReadAfterWriteKeepsReadOnlyEnvelope(t *testing.T) {
	db := handlerDB(t)
	confirmations := 0
	confirm := func(_, _, _ string) bool { confirmations++; return true }
	readTool := miniapp.MCPTool{Name: "read_story", ReadOnly: true, Risk: "confirm", Shape: "handler", Resource: "app.handler", Fields: []string{"result"}, InputSchema: json.RawMessage(`{"type":"object","properties":{"articleId":{"type":"string"}},"required":["articleId"],"additionalProperties":false}`)}
	readArgs := json.RawMessage(`{"articleId":"synthetic-story"}`)
	readScript := []byte(`globalThis.liteInvoke=(name,args,storage)=>({result:{article:{id:args.articleId},draft:storage["newsroom:v2:draft:synthetic-story"]?JSON.parse(storage["newsroom:v2:draft:synthetic-story"]).draft:null}});`)
	initial, err := invokeSignedHandlerWithConfirm(db, "news", "sample", readScript, readTool, readArgs, func() error { return nil }, confirm)
	if err != nil {
		t.Fatalf("initial confirmed read failed: %v", err)
	}
	initialBytes, _ := json.Marshal(initial)
	var initialEnvelope map[string]json.RawMessage
	if json.Unmarshal(initialBytes, &initialEnvelope) != nil || initialEnvelope["result"] == nil || initialEnvelope["revision"] == nil || initialEnvelope["writes"] != nil {
		t.Fatalf("read-only response envelope is invalid: %s", initialBytes)
	}
	_, revision, err := appStorageSnapshot(db, "news")
	if err != nil {
		t.Fatal(err)
	}
	writeTool := miniapp.MCPTool{Name: "create_draft", ReadOnly: false, Risk: "write", Shape: "handler", Resource: "app.handler", Fields: []string{"result"}, InputSchema: json.RawMessage(`{"type":"object","properties":{"articleId":{"type":"string"},"requestId":{"type":"string"},"expectedRevision":{"type":"string"},"title":{"type":"string"}},"required":["articleId","requestId","expectedRevision","title"],"additionalProperties":false}`)}
	writeArgs := json.RawMessage(`{"articleId":"synthetic-story","requestId":"create-once","expectedRevision":"` + revision + `","title":"Synthetic title"}`)
	writeScript := []byte(`globalThis.liteInvoke=(name,args,storage)=>({result:{ok:true,articleId:args.articleId},writes:{"newsroom:v2:draft:synthetic-story":JSON.stringify({draft:{articleId:args.articleId,title:args.title,body:"Synthetic body",language:"zh-CN"},approval:null})}});`)
	if _, err = invokeSignedHandlerWithConfirm(db, "news", "sample", writeScript, writeTool, writeArgs, func() error { return nil }, confirm); err != nil {
		t.Fatalf("synthetic write failed: %v", err)
	}
	verified, err := invokeSignedHandlerWithConfirm(db, "news", "sample", readScript, readTool, readArgs, func() error { return nil }, confirm)
	if err != nil {
		t.Fatalf("confirmed read after write failed: %v", err)
	}
	verifiedBytes, _ := json.Marshal(verified)
	var verifiedEnvelope struct {
		Result struct {
			Draft struct {
				Title string `json:"title"`
				Body  string `json:"body"`
			} `json:"draft"`
		} `json:"result"`
		Revision string `json:"revision"`
	}
	if json.Unmarshal(verifiedBytes, &verifiedEnvelope) != nil || verifiedEnvelope.Result.Draft.Title != "Synthetic title" || verifiedEnvelope.Result.Draft.Body != "Synthetic body" || verifiedEnvelope.Revision == "" {
		t.Fatalf("read-after-write result/revision shape mismatch: %s", verifiedBytes)
	}
	if confirmations != 2 {
		t.Fatalf("read-only confirmed calls count=%d, want 2", confirmations)
	}
}

func TestMCPConfirmationSummaryIsLocalizedAndPayloadSafe(t *testing.T) {
	args := map[string]any{"articleId": "a1", "title": "PRIVATE TITLE", "body": "PRIVATE BODY", "apiKey": "PRIVATE KEY"}
	tests := []struct {
		name, tool, risk, wantTitle, wantImpact string
		readOnly                                bool
	}{
		{"sensitive read", "read_story", "confirm", "敏感读取", "相关敏感数据", true},
		{"review", "approve_draft", "confirm", "审核操作", "不会发布稿件", false},
		{"commit", "cellar_commit", "write", "提交操作", "不会向供应商下单", false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			display := mcpConfirmationDisplayFor("news", miniapp.MCPTool{Name: tc.tool, Risk: tc.risk, ReadOnly: tc.readOnly}, args)
			encoded, err := json.Marshal(display)
			if err != nil {
				t.Fatal(err)
			}
			text := string(encoded)
			if !strings.Contains(display.Title, tc.wantTitle) || !strings.Contains(display.Message, "文章编号：a1") || !strings.Contains(display.Message, tc.wantImpact) {
				t.Fatalf("missing localized action or object binding: %#v", display)
			}
			for _, private := range []string{"PRIVATE TITLE", "PRIVATE BODY", "PRIVATE KEY", "writes", "result"} {
				if strings.Contains(text, private) {
					t.Fatalf("confirmation exposed handler content %q: %s", private, text)
				}
			}
		})
	}
}

func TestSignedHandlerWriteDeclineLeavesStorageUnchanged(t *testing.T) {
	db := handlerDB(t)
	_, revision, err := appStorageSnapshot(db, "news")
	if err != nil {
		t.Fatal(err)
	}
	tool := handlerTool("confirm")
	args := json.RawMessage(`{"requestId":"declined-request","expectedRevision":"` + revision + `","title":"PRIVATE DRAFT"}`)
	script := []byte(`globalThis.liteInvoke=(name,args,storage)=>({result:{saved:args.title},writes:{"newsroom:v2:draft-index":["private-draft"]}});`)
	called := false
	_, err = invokeSignedHandlerWithConfirm(db, "news", "sample", script, tool, args, func() error { return nil }, func(appID, toolName, preview string) bool {
		called = true
		var display mcpConfirmationDisplay
		if json.Unmarshal([]byte(preview), &display) != nil || display.Title != "小一 · 提交操作确认" || !strings.Contains(display.Message, "News") {
			t.Fatalf("unexpected confirmation summary: %s", preview)
		}
		if strings.Contains(preview, "PRIVATE DRAFT") || strings.Contains(preview, "private-draft") || strings.Contains(preview, "writes") {
			t.Fatalf("confirmation exposed private handler content: %s", preview)
		}
		return false
	})
	if err == nil || !strings.Contains(err.Error(), "not granted") || !called {
		t.Fatalf("declined write was accepted or skipped confirmation: called=%v err=%v", called, err)
	}
	var stored string
	if err = db.QueryRow(`SELECT value FROM miniapp_storage WHERE app_id='news' AND key='newsroom:v2:draft-index'`).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored != ` ["a"]` && stored != `["a"]` {
		t.Fatalf("declined write changed storage: %s", stored)
	}
}

func TestOrdinaryWriteDoesNotRequestConfirmation(t *testing.T) {
	db := handlerDB(t)
	_, revision, err := appStorageSnapshot(db, "news")
	if err != nil {
		t.Fatal(err)
	}
	tool := handlerTool("write")
	args := json.RawMessage(`{"requestId":"ordinary-write","expectedRevision":"` + revision + `","title":"Draft"}`)
	script := []byte(`globalThis.liteInvoke=(name,args,storage)=>({result:{saved:true},writes:{"newsroom:v2:draft-index":["created"]}});`)
	called := false
	_, err = invokeSignedHandlerWithConfirm(db, "news", "sample", script, tool, args, func() error { return nil }, func(_, _, _ string) bool {
		called = true
		return false
	})
	if err != nil || called {
		t.Fatalf("ordinary write requested native confirmation: called=%v err=%v", called, err)
	}
}

func TestInvokeSignedHandlerRequiresReauthorizationAndBoundedRuntime(t *testing.T) {
	db := handlerDB(t)
	_, revision, err := appStorageSnapshot(db, "news")
	if err != nil {
		t.Fatal(err)
	}
	args := json.RawMessage(`{"requestId":"r","expectedRevision":"` + revision + `","title":"x"}`)
	if _, err = invokeSignedHandlerWithConfirm(db, "news", "sample", []byte(`globalThis.liteInvoke=(n,a,s)=>{while(true){};};`), handlerTool("write"), args, func() error { return nil }, func(_, _, _ string) bool { return true }); err == nil {
		t.Fatal("infinite handler did not time out")
	}
	if _, err = invokeSignedHandlerWithConfirm(db, "news", "sample", []byte(`globalThis.liteInvoke=(n,a,s)=>({result:{ok:true},writes:{"newsroom:v2:draft-index":["x"]}});`), handlerTool("write"), args, func() error { return sql.ErrConnDone }, func(_, _, _ string) bool { return true }); err == nil {
		t.Fatal("revoked caller was accepted")
	}
}

func TestConfirmedHandlerRechecksAuthorizationAndRevision(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mutate func(*sql.DB) error
		revoke bool
	}{
		{name: "revoked during confirmation", revoke: true},
		{name: "storage changed during confirmation", mutate: func(db *sql.DB) error {
			_, err := db.Exec(`UPDATE miniapp_storage SET value='["changed"]' WHERE app_id='news' AND key='newsroom:v2:draft-index'`)
			return err
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := handlerDB(t)
			_, revision, err := appStorageSnapshot(db, "news")
			if err != nil {
				t.Fatal(err)
			}
			tool := handlerTool("confirm")
			tool.ReadOnly = true
			args := json.RawMessage(`{"requestId":"confirm-1","expectedRevision":"` + revision + `","title":"Sensitive"}`)
			script := []byte(`globalThis.liteInvoke=(name,args,storage)=>({result:{ids:storage["newsroom:v2:draft-index"]}});`)
			authorized := true
			_, err = invokeSignedHandlerWithConfirm(db, "news", "sample", script, tool, args, func() error {
				if !authorized {
					return sql.ErrConnDone
				}
				return nil
			}, func(_, _, _ string) bool {
				if tc.revoke {
					authorized = false
				}
				if tc.mutate != nil {
					if e := tc.mutate(db); e != nil {
						t.Fatal(e)
					}
				}
				return true
			})
			if err == nil {
				t.Fatal("confirmed result returned after authorization or data changed")
			}
		})
	}
}

func TestManifestAllowsExplicitlyConfirmedReadOnlyHandler(t *testing.T) {
	manifest := miniapp.Manifest{ID: "news", Version: "1.0.0", Name: map[string]string{"en": "News"}, Permissions: []string{"storage", "mcp"}, MCP: &miniapp.MCPManifest{Tools: []miniapp.MCPTool{{Name: "read_source", ReadOnly: true, Shape: "handler", Resource: "app.handler", Risk: "confirm", Fields: []string{"result"}, InputSchema: json.RawMessage(`{"type":"object","properties":{},"additionalProperties":false}`)}}}}
	if err := miniapp.ValidateManifest(manifest); err != nil {
		t.Fatalf("confirmed read-only handler rejected: %v", err)
	}
}
