package chatbridge

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"lile/internal/chatbridge/mockchat"
)

// bridgeServer mimics the gateway: it accepts Responses API requests from the
// Codex client, converts them to Chat Completions requests and streams the
// translated Responses events back.
type bridgeServer struct {
	upstream string
	model    string
	seen     []map[string]any
}

func (b *bridgeServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{
			"object": "list",
			"data":   []any{map[string]any{"id": b.model, "object": "model"}},
		})
		return
	}
	body, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	var decoded map[string]any
	_ = json.Unmarshal(body, &decoded)
	b.seen = append(b.seen, decoded)

	chatBody, err := Request(body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	req, err := http.NewRequest(http.MethodPost, b.upstream, bytes.NewReader(chatBody))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	flusher, _ := w.(http.Flusher)

	pr, pw := io.Pipe()
	go func() {
		defer pw.Close()
		_, _ = io.Copy(pw, resp.Body)
	}()
	if err := Translate(pr, w, b.model); err != nil {
		fmt.Fprintf(os.Stderr, "translate error: %v\n", err)
	}
	if flusher != nil {
		flusher.Flush()
	}
}

// TestCodexClientEndToEnd drives the real Codex client against the bridge and
// a deterministic mock Chat Completions upstream. No real model is contacted.
//
// The test is opt-in because it needs the Codex CLI installed:
//
//	LILE_CHATBRIDGE_E2E=1 go test ./internal/chatbridge/ -run Codex -v
func TestCodexClientEndToEnd(t *testing.T) {
	if os.Getenv("LILE_CHATBRIDGE_E2E") != "1" {
		t.Skip("set LILE_CHATBRIDGE_E2E=1 to run the Codex client end to end test")
	}
	binary, err := exec.LookPath("codex")
	if err != nil {
		t.Skipf("codex client not available: %v", err)
	}
	const finalAnswer = "The tool ran and reported hello."

	mock := mockchat.New(mockchat.Script{Text: finalAnswer})
	mockServer := httptest.NewServer(mock)
	defer mockServer.Close()

	bridge := &bridgeServer{upstream: mockServer.URL + "/chat/completions", model: "mock-model"}
	bridgeServer := httptest.NewServer(bridge)
	defer bridgeServer.Close()

	home := t.TempDir()
	config := fmt.Sprintf(`model = "mock-model"
model_provider = "bridge"
approval_policy = "never"
sandbox_mode = "danger-full-access"
check_for_update_on_startup = false
disable_response_storage = true
model_reasoning_effort = "low"

[model_providers.bridge]
name = "bridge"
base_url = %q
wire_api = "responses"
env_key = "BRIDGE_TEST_KEY"
requires_openai_auth = false
`, bridgeServer.URL+"/v1")
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(config), 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}

	work := t.TempDir()
	cmd := exec.Command(binary, "exec", "--skip-git-repo-check", "--color", "never",
		"Use the shell tool to run the command, then report the result.")
	cmd.Dir = work
	cmd.Env = append(os.Environ(),
		"CODEX_HOME="+home,
		"BRIDGE_TEST_KEY=dummy-key",
	)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	done := make(chan error, 1)
	if err := cmd.Start(); err != nil {
		t.Fatalf("start codex: %v", err)
	}
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		t.Logf("codex exit: %v", err)
	case <-time.After(180 * time.Second):
		_ = cmd.Process.Kill()
		t.Fatalf("codex timed out\nstdout:\n%s\nstderr:\n%s", stdout.String(), stderr.String())
	}

	output := stdout.String() + stderr.String()
	if dir := os.Getenv("LILE_CHATBRIDGE_E2E_DEBUG"); dir != "" {
		if err := os.MkdirAll(dir, 0o755); err == nil {
			for i, seen := range bridge.seen {
				encoded, _ := json.MarshalIndent(seen, "", "  ")
				_ = os.WriteFile(filepath.Join(dir, fmt.Sprintf("responses-%d.json", i)), encoded, 0o600)
			}
		}
	}
	if !strings.Contains(output, finalAnswer) {
		t.Fatalf("codex output missing final answer %q\nstdout:\n%s\nstderr:\n%s\nbridge requests: %d",
			finalAnswer, stdout.String(), stderr.String(), len(bridge.seen))
	}
	if len(mock.Requests()) < 2 {
		t.Fatalf("expected a tool call round trip, got %d upstream requests", len(mock.Requests()))
	}
	// The second upstream request must carry the tool result.
	found := false
	for _, message := range mock.Requests()[1].Messages() {
		if role, _ := message["role"].(string); role == "tool" {
			found = true
		}
	}
	if !found {
		t.Fatalf("tool result was not forwarded to the upstream: %+v", mock.Requests()[1].Messages())
	}
	t.Logf("codex stdout:\n%s", stdout.String())
}
