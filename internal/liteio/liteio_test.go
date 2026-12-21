package liteio

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestMain lets the test binary act as the local helper of a task.
func TestMain(m *testing.M) {
	if os.Getenv("LITEIO_FAKE_HOST") == "1" || (len(os.Args) == 2 && os.Args[1] == "host-mcp") {
		fakeHost()
		return
	}
	os.Exit(m.Run())
}

// fakeHost is a small MCP server that records the calls of a task.
func fakeHost() {
	reader := bufio.NewReader(os.Stdin)
	for {
		line, err := reader.ReadString('\n')
		if err != nil && strings.TrimSpace(line) == "" {
			return
		}
		var request map[string]any
		if json.Unmarshal([]byte(line), &request) != nil {
			return
		}
		id := request["id"]
		method, _ := request["method"].(string)
		var result any
		switch method {
		case "initialize":
			result = map[string]any{"protocolVersion": "2025-06-18",
				"capabilities": map[string]any{"tools": map[string]any{}}}
		case "tools/call":
			params, _ := request["params"].(map[string]any)
			name, _ := params["name"].(string)
			args, _ := params["arguments"].(map[string]any)
			recordCall(name, args)
			switch name {
			case "observe":
				result = map[string]any{"content": []any{map[string]any{
					"type": "text", "text": `{"text":"button Save","truncated":false}`}}}
			case "verify":
				result = map[string]any{"content": []any{map[string]any{
					"type": "text", "text": `{"verified":true,"truncated":false}`}}}
			case "host_authorize":
				if _, ok := args["consent"]; ok {
					return
				}
				dir := os.Getenv("LITE_IO_HOST_CONSENT_DIR")
				args["request_id"] = "fixture"
				if writeJSON(filepath.Join(dir, "request-fixture.json"), args) != nil {
					return
				}
				deadline := time.Now().Add(5 * time.Second)
				for {
					var reply map[string]string
					data, _ := os.ReadFile(filepath.Join(dir, "response-fixture.json"))
					if json.Unmarshal(data, &reply) == nil && reply["decision"] == "allow" && reply["request_id"] == "fixture" {
						break
					}
					if time.Now().After(deadline) {
						return
					}
					time.Sleep(time.Millisecond * 10)
				}
				result = map[string]any{"content": []any{map[string]any{
					"type": "text", "text": `{"ticket":"SECRET-TICKET","observation":{"text":"button Save"}}`}}}
			case "act":
				result = map[string]any{"content": []any{map[string]any{
					"type": "text", "text": `{"dispatched":true}`}}}
			default:
				result = map[string]any{"content": []any{map[string]any{
					"type": "text", "text": `{"error":"unknown_tool"}`}}, "isError": true}
			}
		default:
			result = map[string]any{}
		}
		answer, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "result": result})
		fmt.Printf("%s\n", answer)
	}
}

var (
	callsMu sync.Mutex
	calls   []map[string]any
)

func recordCall(name string, args map[string]any) {
	callsMu.Lock()
	calls = append(calls, map[string]any{"name": name, "args": args})
	callsMu.Unlock()
}

func recorded() []map[string]any {
	callsMu.Lock()
	defer callsMu.Unlock()
	return append([]map[string]any(nil), calls...)
}

// packageArchive builds a preview package with one payload file.
func packageArchive(t *testing.T, version string, payload []byte, undeclared map[string][]byte) (string, string) {
	t.Helper()
	files := map[string][]byte{
		"bin/lite-io.exe":       payload,
		"PACKAGE-MANIFEST.json": []byte(fmt.Sprintf(`{"version":%q,"candidate_sha":"abc"}`, version)),
	}
	sums := []string{}
	for name, data := range files {
		digest := sha256.Sum256(data)
		sums = append(sums, fmt.Sprintf("%s  %s", hex.EncodeToString(digest[:]), name))
	}
	files["security/SHA256SUMS.txt"] = []byte(strings.Join(sums, "\n") + "\n")
	for name, data := range undeclared {
		files[name] = data
	}
	var buffer bytes.Buffer
	writer := zip.NewWriter(&buffer)
	for name, data := range files {
		f, err := writer.Create(name)
		if err != nil {
			t.Fatalf("create %s: %v", name, err)
		}
		if _, err = f.Write(data); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("close archive: %v", err)
	}
	path := filepath.Join(t.TempDir(), "lite-io-preview.zip")
	if err := os.WriteFile(path, buffer.Bytes(), 0600); err != nil {
		t.Fatalf("write archive: %v", err)
	}
	digest := sha256.Sum256(buffer.Bytes())
	return path, hex.EncodeToString(digest[:])
}

// installFake installs a package that holds the test binary as its program.
func installFake(t *testing.T, manager *Manager, version string) string {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatalf("executable: %v", err)
	}
	payload, err := os.ReadFile(self)
	if err != nil {
		t.Fatalf("read executable: %v", err)
	}
	path, digest := packageArchive(t, version, payload, nil)
	status, err := manager.Install(path, digest)
	if err != nil {
		t.Fatalf("install: %v", err)
	}
	if !status.Installed || status.Version != version {
		t.Fatalf("status = %+v", status)
	}
	return digest
}

func TestInstallNeedsThePinnedDigest(t *testing.T) {
	manager := New(t.TempDir())
	path, digest := packageArchive(t, "0.1.0", []byte("payload"), nil)
	if _, err := manager.Install(path, strings.Repeat("a", 64)); err == nil {
		t.Fatal("a wrong digest was accepted")
	}
	status, err := manager.Install(path, digest)
	if err != nil {
		t.Fatalf("install: %v", err)
	}
	if !status.Installed || status.Version != "0.1.0" {
		t.Fatalf("status = %+v", status)
	}
}

func TestInstallRefusesAnUnverifiedPayload(t *testing.T) {
	manager := New(t.TempDir())
	// The archive holds a file the hash list does not declare.
	extra := map[string][]byte{"docs/readme.md": []byte("hello")}
	path, digest := packageArchive(t, "0.1.0", []byte("payload"), extra)
	if _, err := manager.Install(path, digest); err == nil {
		t.Fatal("an undeclared file was accepted")
	}
}

func TestInstallRefusesAnUnsafeArchive(t *testing.T) {
	manager := New(t.TempDir())
	var buffer bytes.Buffer
	writer := zip.NewWriter(&buffer)
	f, err := writer.Create("../escape.txt")
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	_, _ = f.Write([]byte("no"))
	_ = writer.Close()
	path := filepath.Join(t.TempDir(), "bad.zip")
	if err = os.WriteFile(path, buffer.Bytes(), 0600); err != nil {
		t.Fatalf("write: %v", err)
	}
	digest := sha256.Sum256(buffer.Bytes())
	if _, err = manager.Install(path, hex.EncodeToString(digest[:])); err == nil {
		t.Fatal("an unsafe archive was accepted")
	}
}

func TestInstallDetectsAnExistingVersion(t *testing.T) {
	manager := New(t.TempDir())
	path, digest := packageArchive(t, "0.1.0", []byte("payload"), nil)
	if _, err := manager.Install(path, digest); err != nil {
		t.Fatalf("install: %v", err)
	}
	status, err := manager.Install(path, digest)
	if err != nil {
		t.Fatalf("install: %v", err)
	}
	if status.Issue == "" {
		t.Fatal("the repeated install was not reported")
	}
}

func TestRepairRestoresTheFiles(t *testing.T) {
	manager := New(t.TempDir())
	installFake(t, manager, "0.1.0")
	cur, ok := manager.loadInstall()
	if !ok {
		t.Fatal("the installation was not recorded")
	}
	program := filepath.Join(cur.Path, "bin", "lite-io.exe")
	if err := os.Remove(program); err != nil {
		t.Fatalf("remove: %v", err)
	}
	status, err := manager.Repair()
	if err != nil {
		t.Fatalf("repair: %v", err)
	}
	if !status.Installed {
		t.Fatalf("status = %+v", status)
	}
	cur, _ = manager.loadInstall()
	if _, err := os.Stat(filepath.Join(cur.Path, "bin", "lite-io.exe")); err != nil {
		t.Fatalf("the program was not restored: %v", err)
	}
}

func TestRollbackAndUninstall(t *testing.T) {
	manager := New(t.TempDir())
	installFake(t, manager, "0.1.0")
	path, digest := packageArchive(t, "0.2.0", []byte("payload"), nil)
	if _, err := manager.Install(path, digest); err != nil {
		t.Fatalf("install: %v", err)
	}
	status := manager.Status()
	if !status.CanRollback {
		t.Fatalf("status = %+v", status)
	}
	status, err := manager.Rollback()
	if err != nil {
		t.Fatalf("rollback: %v", err)
	}
	if status.Version != "0.1.0" {
		t.Fatalf("version = %s", status.Version)
	}
	if status.CanRollback {
		t.Fatalf("status = %+v", status)
	}
	status, err = manager.Uninstall()
	if err != nil {
		t.Fatalf("uninstall: %v", err)
	}
	if status.Installed {
		t.Fatalf("status = %+v", status)
	}
	if _, err := os.Stat(filepath.Join(manager.Root(), "versions")); err == nil {
		t.Fatal("the owned files were kept")
	}
}

func TestConfigureKeepsAMissingDependencyOff(t *testing.T) {
	manager := New(t.TempDir())
	installFake(t, manager, "0.1.0")
	t.Setenv("LITE_IO_CUA", filepath.Join(t.TempDir(), "missing-driver.exe"))
	status, err := manager.Configure(true, false)
	if err != nil {
		t.Fatalf("configure: %v", err)
	}
	if status.Computer {
		t.Fatal("a surface without its dependency was enabled")
	}
	if status.ComputerIssue == "" {
		t.Fatal("the missing dependency was not reported")
	}
}

func TestConsentGatesOneAction(t *testing.T) {
	manager := New(t.TempDir())
	t.Setenv("LITEIO_FAKE_HOST", "1")
	t.Setenv("LITE_IO_CUA", writeFile(t, "driver.exe"))
	installFake(t, manager, "0.1.0")
	if _, err := manager.Configure(true, false); err != nil {
		t.Fatalf("configure: %v", err)
	}
	target, err := encodeTarget(map[string]any{
		"surface": "desktop", "pid": 42, "window": 99, "label": "Editor",
	})
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	broker, err := NewBroker(context.Background(), manager, "task-1",
		Selection{Desktop: target}, func(string, string) {})
	if err != nil {
		t.Fatalf("broker: %v", err)
	}
	defer broker.Close()
	done := make(chan []byte, 1)
	go func() {
		code, body := broker.Handle("/lite-io/act", []byte(
			`{"surface":"desktop","action":"click","target":"button Save"}`))
		if code != 200 {
			done <- []byte(fmt.Sprintf("code %d: %s", code, body))
			return
		}
		done <- body
	}()
	pending := waitPending(t, manager)
	if pending.Task != "task-1" || pending.Action != "click" || pending.Target != "button Save" {
		t.Fatalf("pending = %+v", pending)
	}
	if err = manager.Approve(pending.ID); err != nil {
		t.Fatalf("approve: %v", err)
	}
	body := <-done
	if !strings.Contains(string(body), `"dispatched":true`) {
		t.Fatalf("body = %s", body)
	}
	if strings.Contains(string(body), "SECRET-TICKET") {
		t.Fatalf("the ticket reached the model: %s", body)
	}
	// The decision is consumed, so a replay never reaches a second action.
	if err = manager.Approve(pending.ID); err == nil {
		t.Fatal("the approval was replayed")
	}
	// The task may not approve anything itself.
	if code, _ := broker.Handle("/lite-io/approve", []byte(`{"id":"x"}`)); code != 404 {
		t.Fatalf("code = %d", code)
	}
}

func TestDeniedActionIsNotApplied(t *testing.T) {
	callsMu.Lock()
	calls = nil
	callsMu.Unlock()
	manager := New(t.TempDir())
	t.Setenv("LITEIO_FAKE_HOST", "1")
	t.Setenv("LITE_IO_CUA", writeFile(t, "driver.exe"))
	installFake(t, manager, "0.1.0")
	if _, err := manager.Configure(true, false); err != nil {
		t.Fatalf("configure: %v", err)
	}
	target, _ := encodeTarget(map[string]any{
		"surface": "desktop", "pid": 42, "window": 99, "label": "Editor",
	})
	broker, err := NewBroker(context.Background(), manager, "task-2",
		Selection{Desktop: target}, func(string, string) {})
	if err != nil {
		t.Fatalf("broker: %v", err)
	}
	defer broker.Close()
	done := make(chan int, 1)
	go func() {
		code, _ := broker.Handle("/lite-io/act", []byte(
			`{"surface":"desktop","action":"click","target":"button Save"}`))
		done <- code
	}()
	pending := waitPending(t, manager)
	if err = manager.Deny(pending.ID); err != nil {
		t.Fatalf("deny: %v", err)
	}
	if code := <-done; code != 403 {
		t.Fatalf("code = %d", code)
	}
	for _, call := range recorded() {
		if call["name"] == "act" {
			t.Fatal("the action ran without a decision")
		}
	}
}

func TestTaskMayOnlyUseAnEnabledSurface(t *testing.T) {
	manager := New(t.TempDir())
	t.Setenv("LITE_IO_CUA", writeFile(t, "driver.exe"))
	installFake(t, manager, "0.1.0")
	target, _ := encodeTarget(map[string]any{
		"surface": "desktop", "pid": 42, "window": 99, "label": "Editor",
	})
	if _, err := NewBroker(context.Background(), manager, "task-3",
		Selection{Desktop: target}, func(string, string) {}); err == nil {
		t.Fatal("a task started with an off surface")
	}
}

func TestTargetIdentifiersStayLocal(t *testing.T) {
	id, err := encodeTarget(map[string]any{
		"surface": "browser", "page": 7, "origin": "https://example.org", "label": "Docs",
	})
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	if strings.Contains(id, "example.org") {
		t.Fatalf("the identifier leaks the address: %s", id)
	}
	env, err := targetEnv(Selection{Browser: id})
	if err != nil {
		t.Fatalf("env: %v", err)
	}
	if env["LITE_IO_ORIGIN"] != "https://example.org" || env["LITE_IO_PAGE_ID"] != "7" {
		t.Fatalf("env = %v", env)
	}
	if env["LITE_IO_CHROME"] != "auto" {
		t.Fatalf("env = %v", env)
	}
	hostile, _ := encodeTarget(map[string]any{
		"surface": "browser", "page": 7, "origin": "https://example.org/evil",
	})
	if _, err = targetEnv(Selection{Browser: hostile}); err == nil {
		t.Fatal("an origin with a path was accepted")
	}
}

func TestDesktopTargetsAreEnumerated(t *testing.T) {
	targets, err := desktopTargets()
	if err != nil {
		t.Skipf("the window list is not available here: %v", err)
	}
	for _, target := range targets {
		decoded, err := decodeTarget(target.ID)
		if err != nil {
			t.Fatalf("decode: %v", err)
		}
		if decoded["surface"] != "desktop" {
			t.Fatalf("decoded = %v", decoded)
		}
	}
}

// waitPending waits for the approval of one action.
func waitPending(t *testing.T, manager *Manager) Approval {
	t.Helper()
	for i := 0; i < 200; i++ {
		status := manager.Status()
		if len(status.Pending) > 0 {
			return status.Pending[0]
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("no approval was shown to the user")
	return Approval{}
}

// writeFile returns the path of a local file.
func writeFile(t *testing.T, name string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, []byte("x"), 0600); err != nil {
		t.Fatalf("write: %v", err)
	}
	return path
}

func TestBrowserControlUsesExactLiveState(t *testing.T) {
	const name = `textbox "Browser input"`
	for _, suffix := range []string{"", ` value="old"`, ` focusable focused value="previous result"`} {
		line := name + suffix
		for _, request := range []string{name, line} {
			if got, err := browserControl("  uid=2_4 "+line, request); err != nil || got != line {
				t.Fatalf("%q: %q %v", request, got, err)
			}
		}
	}
	for _, snapshot := range []string{`uid=2_4 textbox "Browser input 2"`, "uid=2_4 " + name + "\nuid=2_5 " + name + ` value="other"`, "uid=2_4 " + name + " disabled"} {
		if _, err := browserControl(snapshot, name); err == nil {
			t.Fatal("accepted wrong or ambiguous control")
		}
	}
}
