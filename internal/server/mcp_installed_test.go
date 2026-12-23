package server

import (
	"bufio"
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lile/internal/miniapp"
)

func TestInstalledAppMCPColdStartWhitelistAndRemovalRevokes(t *testing.T) {
	root := t.TempDir()
	t.Setenv("LOCALAPPDATA", root)
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	old := miniapp.PublicKeyHex
	miniapp.PublicKeyHex = hex.EncodeToString(pub)
	t.Cleanup(func() { miniapp.PublicKeyHex = old })
	m := miniapp.Manifest{ID: "ordering", Version: "1.0.0", Name: map[string]string{"en": "Cellar"}, Permissions: []string{"storage", "mcp"}, MCP: &miniapp.MCPManifest{Tools: []miniapp.MCPTool{{Name: "orders_read", ReadOnly: true, Resource: "cellar.workspace.v1", Fields: []string{"reviewedDrafts"}, InputSchema: json.RawMessage(`{"type":"object","properties":{},"additionalProperties":false}`)}}}}
	payload := t.TempDir()
	if err = os.MkdirAll(filepath.Join(payload, "dist"), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(payload, "dist", "index.html"), []byte("<html></html>"), 0600); err != nil {
		t.Fatal(err)
	}
	pkg, err := miniapp.Pack(payload, m, key)
	if err != nil {
		t.Fatal(err)
	}
	install := filepath.Join(root, "lite-cowork-apps", "data", "miniapps", "ordering")
	if err = os.MkdirAll(install, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(install, "package.liteapp")
	if err = os.WriteFile(path, pkg, 0600); err != nil {
		t.Fatal(err)
	}
	instance := "installation-instance-one"
	if err = os.WriteFile(filepath.Join(install, ".mcp-instance"), []byte(instance), 0600); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "core")
	a, err := Open(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = a.db.Exec(`CREATE TABLE IF NOT EXISTS miniapp_storage(app_id TEXT,key TEXT,value TEXT,PRIMARY KEY(app_id,key))`); err != nil {
		t.Fatal(err)
	}
	_, err = a.db.Exec(`INSERT INTO miniapp_storage VALUES(?,?,?)`, "ordering", "cellar.workspace.v1", `{"reviewedDrafts":[{"id":"draft-1"}],"dataset":{"private":"hidden"}}`)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(pkg)
	token := strings.Repeat("a", 64)
	tokenHash := sha256.Sum256([]byte(token))
	if _, err = a.db.Exec(`INSERT INTO liteapp_mcp_authorizations(app_id,caller,token_hash,instance_id,package_sha256,access) VALUES(?,?,?,?,?,?)`, "ordering", "sample-ai", hex.EncodeToString(tokenHash[:]), instance, hex.EncodeToString(digest[:]), "read"); err != nil {
		t.Fatal(err)
	}
	a.Close()
	call := `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"orders_read"}}` + "\n"
	input := `{"jsonrpc":"2.0","id":1,"method":"initialize"}` + "\n" + call
	var output bytes.Buffer
	if err = ServeInstalledAppMCP(dir, "ordering", token, strings.NewReader(input), &output); err != nil {
		t.Fatal(err)
	}
	got := output.String()
	if !strings.Contains(got, "reviewedDrafts") || strings.Contains(got, `"dataset"`) || strings.Contains(got, "hidden") {
		t.Fatalf("unexpected filtered response: %s", got)
	}
	if err = ServeInstalledAppMCP(dir, "ordering", strings.Repeat("b", 64), strings.NewReader(input), &output); err == nil {
		t.Fatal("unregistered caller was accepted")
	}
	if err = os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err = ServeInstalledAppMCP(dir, "ordering", token, os.Stdin, os.Stdout); err == nil {
		t.Fatal("removed app unexpectedly started")
	}
	// An already-running stdio session must revoke access after package removal.
	if err = os.WriteFile(path, pkg, 0600); err != nil {
		t.Fatal(err)
	}
	reader, writer := io.Pipe()
	responseR, responseW := io.Pipe()
	done := make(chan error, 1)
	go func() { done <- ServeInstalledAppMCP(dir, "ordering", token, reader, responseW); _ = responseW.Close() }()
	_, _ = io.WriteString(writer, `{"jsonrpc":"2.0","id":1,"method":"initialize"}`+"\n")
	responseReader := bufio.NewReader(responseR)
	line, readErr := responseReader.ReadString('\n')
	if readErr != nil || !strings.Contains(line, "protocolVersion") {
		t.Fatalf("initialize response: %q %v", line, readErr)
	}
	_, _ = io.WriteString(writer, call)
	line, readErr = responseReader.ReadString('\n')
	if readErr != nil || !strings.Contains(line, "draft-1") {
		t.Fatalf("pre-removal query failed: %q %v", line, readErr)
	}
	if err = os.Remove(path); err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(writer, call)
	_ = writer.Close()
	line, readErr = responseReader.ReadString('\n')
	if err = <-done; err != nil {
		t.Fatal(err)
	}
	if readErr != nil || !strings.Contains(line, "app is no longer installed") || strings.Contains(line, "hidden") || strings.Contains(line, "draft-1") {
		t.Fatalf("live session did not revoke after removal: %s (%v)", line, readErr)
	}
	if err = os.WriteFile(path, pkg, 0600); err != nil {
		t.Fatal(err)
	}
	revokeDB, err := sql.Open("sqlite", filepath.Join(dir, "lile.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err = revokeDB.Exec(`DELETE FROM liteapp_mcp_authorizations WHERE app_id=?`, "ordering"); err != nil {
		revokeDB.Close()
		t.Fatal(err)
	}
	_ = revokeDB.Close()
	if err = ServeInstalledAppMCP(dir, "ordering", token, strings.NewReader(input), &output); err == nil {
		t.Fatal("revoked MCP access was accepted after restart")
	}
}

func TestInstalledMCPRequiresClientAndNativeConfirmationInOrder(t *testing.T) {
	t.Run("client decline stops before native confirmation", func(t *testing.T) {
		localCalls := 0
		confirm := combineMCPConfirmations(func(string, string, string) bool { return false }, func(string, string, string) bool { localCalls++; return true })
		if confirm("news", "draft_commit", "preview") {
			t.Fatal("decline was accepted")
		}
		if localCalls != 0 {
			t.Fatalf("native confirmation called after client decline: %d", localCalls)
		}
	})
	t.Run("client accept still requires native confirmation", func(t *testing.T) {
		clientCalls, localCalls := 0, 0
		confirm := combineMCPConfirmations(func(app, tool, preview string) bool {
			clientCalls++
			if app != "news" || tool != "draft_commit" || preview != "native-only preview" {
				t.Fatalf("client received unexpected context: %q %q %q", app, tool, preview)
			}
			return true
		}, func(app, tool, preview string) bool { localCalls++; return false })
		if confirm("news", "draft_commit", "native-only preview") {
			t.Fatal("client accept bypassed native rejection")
		}
		if clientCalls != 1 || localCalls != 1 {
			t.Fatalf("confirmation calls client=%d local=%d", clientCalls, localCalls)
		}
	})
}

func TestInstalledAppMCPStringListShape(t *testing.T) {
	// Exercise the generic resource shape using the same isolated signing and storage fixture.
	root := t.TempDir()
	oldLocal, oldData := os.Getenv("LOCALAPPDATA"), os.Getenv("LILE_DATA_DIR")
	t.Setenv("LOCALAPPDATA", root)
	t.Setenv("LILE_DATA_DIR", root)
	t.Cleanup(func() { _ = os.Setenv("LOCALAPPDATA", oldLocal); _ = os.Setenv("LILE_DATA_DIR", oldData) })
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	oldKey := miniapp.PublicKeyHex
	miniapp.PublicKeyHex = hex.EncodeToString(pub)
	t.Cleanup(func() { miniapp.PublicKeyHex = oldKey })
	m := miniapp.Manifest{FormatVersion: 1, SDKVersion: "1.0", ID: "ordering", Version: "1.0.0", Name: map[string]string{"en": "Test"}, Permissions: []string{"storage", "mcp"}, MCP: &miniapp.MCPManifest{Tools: []miniapp.MCPTool{{Name: "read_ids", ReadOnly: true, Resource: "newsroom:v2:draft-index", Shape: "string-list", Fields: []string{"ids"}, InputSchema: json.RawMessage(`{"type":"object","properties":{},"additionalProperties":false}`)}}}}
	payload := t.TempDir()
	if err = os.MkdirAll(filepath.Join(payload, "dist"), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(payload, "dist", "index.html"), []byte("ok"), 0600); err != nil {
		t.Fatal(err)
	}
	pkg, err := miniapp.Pack(payload, m, key)
	if err != nil {
		t.Fatal(err)
	}
	install := filepath.Join(root, "lite-cowork-apps", "data", "miniapps", "ordering")
	if err = os.MkdirAll(install, 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(install, "package.liteapp"), pkg, 0600); err != nil {
		t.Fatal(err)
	}
	instance := "installation-instance-two"
	if err = os.WriteFile(filepath.Join(install, ".mcp-instance"), []byte(instance), 0600); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", filepath.Join(root, "lile.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec(`CREATE TABLE miniapp_storage(app_id TEXT,key TEXT,value TEXT,PRIMARY KEY(app_id,key))`); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(`CREATE TABLE liteapp_mcp_authorizations(app_id TEXT NOT NULL,caller TEXT NOT NULL,token_hash TEXT NOT NULL,instance_id TEXT NOT NULL,package_sha256 TEXT NOT NULL,access TEXT NOT NULL,PRIMARY KEY(app_id,caller))`); err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(pkg)
	token := strings.Repeat("c", 64)
	tokenHash := sha256.Sum256([]byte(token))
	if _, err = db.Exec(`INSERT INTO liteapp_mcp_authorizations VALUES(?,?,?,?,?,?)`, "ordering", "sample-ai", hex.EncodeToString(tokenHash[:]), instance, hex.EncodeToString(digest[:]), "read"); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(`INSERT INTO miniapp_storage VALUES(?,?,?)`, "ordering", "newsroom:v2:draft-index", `["draft-a","draft-b"]`); err != nil {
		t.Fatal(err)
	}
	requests := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}` + "\n" + `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"read_ids","arguments":{}}}` + "\n"
	var out bytes.Buffer
	if err = ServeInstalledAppMCP(root, "ordering", token, strings.NewReader(requests), &out); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), `\"ids\":[\"draft-a\",\"draft-b\"]`) {
		t.Fatalf("unexpected string-list result: %s", out.String())
	}
}
