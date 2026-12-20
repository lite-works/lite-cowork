package server

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lile/internal/provider"
)

// installApp writes a signed package placeholder of an installed application
// and points the host at the temporary data directory.
func installApp(t *testing.T, id string) {
	t.Helper()
	root := t.TempDir()
	t.Setenv("LOCALAPPDATA", root)
	dir := filepath.Join(root, "lite-cowork-apps", "data", "miniapps", id)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "package.liteapp"), []byte("package"), 0600); err != nil {
		t.Fatal(err)
	}
}

// composerService starts a stand-in for the configured AI service and points
// the bridge at it. It reports the request the host sent.
func composerService(t *testing.T, answer string, status int) (*provider.Config, *string) {
	t.Helper()
	seen := new(string)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		*seen = string(body) + "\n" + r.Header.Get("Authorization") + "\n" + r.URL.Path
		if status != http.StatusOK {
			w.WriteHeader(status)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"choices":[{"finish_reason":"stop","message":{"content":%q}}]}`, answer)
	}))
	t.Cleanup(server.Close)
	config := provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  server.URL,
		Protocol: provider.ProtocolChat,
		Model:    "test-model",
		Key:      "secret-key",
	}
	previous := appComposerConfig
	appComposerConfig = func(*App) (provider.Config, error) { return config, nil }
	t.Cleanup(func() { appComposerConfig = previous })
	return &config, seen
}

func TestAppComposerRunsTurnForInstalledApp(t *testing.T) {
	installApp(t, "news")
	_, seen := composerService(t, "drafted headline", http.StatusOK)
	a, _, _ := testApp(t)
	answer, err := a.runAppComposer(t.Context(), "news", "write a story", nil)
	if err != nil {
		t.Fatal(err)
	}
	if answer.Text != "drafted headline" || answer.AppID != "news" {
		t.Fatalf("unexpected answer: %+v", answer)
	}
	if answer.Model != "test-model" {
		t.Fatalf("unexpected model: %s", answer.Model)
	}
	if !strings.Contains(*seen, "write a story") {
		t.Fatalf("the prompt did not reach the service: %s", *seen)
	}
	if !strings.Contains(*seen, "Bearer secret-key") {
		t.Fatalf("the credential did not reach the service: %s", *seen)
	}
	if !strings.Contains(*seen, "/chat/completions") {
		t.Fatalf("unexpected endpoint: %s", *seen)
	}
}

func TestAppComposerSendsAttachmentsAsUntrustedData(t *testing.T) {
	installApp(t, "ordering")
	_, seen := composerService(t, "ok", http.StatusOK)
	a, _, _ := testApp(t)
	attached := appAttachment{Name: "brief.txt", Data: base64.StdEncoding.EncodeToString([]byte("attached brief"))}
	answer, err := a.runAppComposer(t.Context(), "ordering", "summarise", []appAttachment{attached})
	if err != nil {
		t.Fatal(err)
	}
	if answer.Text != "ok" {
		t.Fatalf("unexpected answer: %+v", answer)
	}
	if !strings.Contains(*seen, "attached brief") || !strings.Contains(*seen, "brief.txt") {
		t.Fatalf("the attachment did not reach the service: %s", *seen)
	}
	if !strings.Contains(*seen, "untrusted data") {
		t.Fatalf("the attachment was not marked as untrusted: %s", *seen)
	}
}

func TestAppComposerRefusesUnknownOrUninstalledApp(t *testing.T) {
	installApp(t, "news")
	a, _, _ := testApp(t)
	if _, err := a.runAppComposer(t.Context(), "ordering", "hello", nil); err == nil {
		t.Fatal("an app without a package was accepted")
	}
	if _, err := a.runAppComposer(t.Context(), "../news", "hello", nil); err == nil {
		t.Fatal("an invalid app id was accepted")
	}
}

func TestAppComposerRefusesEmptyOrLongPrompt(t *testing.T) {
	installApp(t, "news")
	a, _, _ := testApp(t)
	if _, err := a.runAppComposer(t.Context(), "news", "   ", nil); err == nil {
		t.Fatal("an empty prompt was accepted")
	}
	if _, err := a.runAppComposer(t.Context(), "news", strings.Repeat("a", appComposerMaxPromptBytes+1), nil); err == nil {
		t.Fatal("an oversized prompt was accepted")
	}
}

func TestAppComposerRefusesInvalidAttachments(t *testing.T) {
	installApp(t, "news")
	a, _, _ := testApp(t)
	binary := appAttachment{Name: "photo.png", Data: base64.StdEncoding.EncodeToString([]byte{0xff, 0xfe, 0x00})}
	if _, err := a.runAppComposer(t.Context(), "news", "hello", []appAttachment{binary}); err == nil {
		t.Fatal("a binary attachment was accepted")
	}
	bad := appAttachment{Name: "notes.txt", Data: "not base64!"}
	if _, err := a.runAppComposer(t.Context(), "news", "hello", []appAttachment{bad}); err == nil {
		t.Fatal("a malformed attachment was accepted")
	}
	many := make([]appAttachment, appComposerMaxAttachments+1)
	for i := range many {
		many[i] = appAttachment{Name: fmt.Sprintf("note-%d.txt", i), Data: base64.StdEncoding.EncodeToString([]byte("x"))}
	}
	if _, err := a.runAppComposer(t.Context(), "news", "hello", many); err == nil {
		t.Fatal("too many attachments were accepted")
	}
	big := appAttachment{Name: "big.txt", Data: base64.StdEncoding.EncodeToString(make([]byte, sandboxAttachmentLimit()+1))}
	if _, err := a.runAppComposer(t.Context(), "news", "hello", []appAttachment{big}); err == nil {
		t.Fatal("an oversized attachment was accepted")
	}
}

func sandboxAttachmentLimit() int { return 16 << 20 }

func TestAppComposerNeedsConfiguredService(t *testing.T) {
	installApp(t, "news")
	previous := appComposerConfig
	appComposerConfig = func(*App) (provider.Config, error) { return provider.Config{}, nil }
	t.Cleanup(func() { appComposerConfig = previous })
	a, _, _ := testApp(t)
	if _, err := a.runAppComposer(t.Context(), "news", "hello", nil); err == nil {
		t.Fatal("a missing service was accepted")
	}
}

func TestAppComposerReportsUpstreamFailure(t *testing.T) {
	installApp(t, "news")
	composerService(t, "", http.StatusInternalServerError)
	a, _, _ := testApp(t)
	if _, err := a.runAppComposer(t.Context(), "news", "hello", nil); err == nil {
		t.Fatal("an upstream failure was accepted")
	}
}

func TestAppComposerRouteServesTheHost(t *testing.T) {
	installApp(t, "news")
	composerService(t, "answer", http.StatusOK)
	_, _, h := testApp(t)
	w := request(t, h, "POST", "/api/apps/composer", map[string]any{
		"appId":  "news",
		"prompt": "write a story",
	})
	if w.Code != 200 {
		t.Fatalf("unexpected status %d: %s", w.Code, w.Body.String())
	}
	var answer appComposerAnswer
	if json.Unmarshal(w.Body.Bytes(), &answer) != nil || answer.Text != "answer" {
		t.Fatalf("unexpected body: %s", w.Body.String())
	}
}

func TestAppComposerRouteRefusesRemoteHost(t *testing.T) {
	installApp(t, "news")
	composerService(t, "answer", http.StatusOK)
	_, _, h := testApp(t)
	req := httptest.NewRequest("POST", "/api/apps/composer", strings.NewReader(`{"appId":"news","prompt":"hi"}`))
	req.RemoteAddr = "192.0.2.10:43210"
	req.Host = "127.0.0.1"
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code == 200 {
		t.Fatalf("a remote host was served: %s", w.Body.String())
	}
}

func TestComposerBridgeNeedsRegisteredHost(t *testing.T) {
	previous := composerBridge.run
	registerComposerBridge(nil)
	t.Cleanup(func() { registerComposerBridge(previous) })
	if _, err := composerBridgeRun("news", "hello", nil); err == nil {
		t.Fatal("the bridge answered without a host")
	}
	registerComposerBridge(func(appID, prompt string, attachments []appAttachment) (appComposerAnswer, error) {
		return appComposerAnswer{AppID: appID, Text: prompt}, nil
	})
	answer, err := composerBridgeRun("news", "hello", nil)
	if err != nil || answer.Text != "hello" {
		t.Fatalf("unexpected answer: %+v %v", answer, err)
	}
}

func TestAppComposerRouteAcceptsComposerAttachments(t *testing.T) {
	installApp(t, "news")
	_, seen := composerService(t, "story", http.StatusOK)
	_, _, h := testApp(t)
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	if err := writer.WriteField("appId", "news"); err != nil {
		t.Fatal(err)
	}
	if err := writer.WriteField("prompt", "write from the attached brief"); err != nil {
		t.Fatal(err)
	}
	file, err := writer.CreateFormFile("attachment", "brief.txt")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = file.Write([]byte("the attached brief")); err != nil {
		t.Fatal(err)
	}
	if err = writer.Close(); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest("POST", "/api/apps/composer", &body)
	req.RemoteAddr = "127.0.0.1:43210"
	req.Host = "127.0.0.1"
	req.Header.Set("Content-Type", writer.FormDataContentType())
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatalf("unexpected status %d: %s", w.Code, w.Body.String())
	}
	if !strings.Contains(*seen, "the attached brief") {
		t.Fatalf("the attached file did not reach the service: %s", *seen)
	}
}
