package main

import (
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lile/internal/provider"
	"lile/internal/server"
)

// unusedPort returns a port that no host answers on, so the doctor does not
// read the state of a running host.
func unusedPort(t *testing.T) int {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	return port
}

func TestDevelopmentMCPRefusesBrowserFallbackWithoutNativeHost(t *testing.T) {
	for _, executable := range []string{"", t.TempDir() + `\missing-lile-browser.exe`} {
		err := launchDesktopWindow(executable, "http://127.0.0.1:17841/api/desktop", true)
		if err == nil || !strings.Contains(err.Error(), "native WebView2 host") || !strings.Contains(err.Error(), "fallback is disabled") && !strings.Contains(err.Error(), "is missing") {
			t.Fatalf("missing native host must fail before any browser fallback, executable=%q error=%v", executable, err)
		}
	}
}

func TestPreferredEngineFollowsTheSavedDestination(t *testing.T) {
	dir := t.TempDir()
	if got := preferredEngine(dir); got != "" {
		t.Fatalf("without saved settings the default engine stays claude, got %q", got)
	}
	store := provider.NewStore(dir)
	if err := store.Save(provider.Config{
		Provider: provider.ProviderOpenRouter,
		Model:    provider.DefaultOpenRouterModel,
		Remember: true,
		Key:      "sk-or-v1-test",
	}); err != nil {
		t.Fatal(err)
	}
	if got := preferredEngine(dir); got != "" {
		t.Fatalf("the standard destination serves every agent, got %q", got)
	}
	if err := store.Save(provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  "https://api.openai.com/v1",
		Protocol: provider.ProtocolResponses,
		Model:    "gpt-4o-mini",
		Remember: true,
		Key:      "sk-test",
	}); err != nil {
		t.Fatal(err)
	}
	if got := preferredEngine(dir); got != provider.EngineCodex {
		t.Fatalf("a responses destination serves codex only, got %q", got)
	}
	if err := store.Save(provider.Config{
		Provider: provider.ProviderAnthropic,
		BaseURL:  "https://api.anthropic.com/v1",
		Protocol: provider.ProtocolMessages,
		Model:    "claude-sonnet-4",
		Auth:     provider.AuthXAPIKey,
		Remember: true,
		Key:      "sk-test",
	}); err != nil {
		t.Fatal(err)
	}
	if got := preferredEngine(dir); got != provider.EngineClaude {
		t.Fatalf("a messages destination serves claude only, got %q", got)
	}
	if err := store.Save(provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  "https://api.openai.com/v1",
		Protocol: provider.ProtocolChat,
		Model:    "gpt-4o-mini",
		Remember: true,
		Key:      "sk-test",
	}); err != nil {
		t.Fatal(err)
	}
	if got := preferredEngine(dir); got != provider.EngineCodex {
		t.Fatalf("a chat destination of the openai service serves codex only, got %q", got)
	}
}

func TestDoctorReportSeparatesPersistedAndSessionState(t *testing.T) {
	dir := t.TempDir()
	report := doctorReport(dir, unusedPort(t))
	if report["key"] != false || report["configured"] != false {
		t.Fatalf("an empty profile has no credential: %v", report)
	}
	if report["persisted"] != false || report["session"] != false {
		t.Fatalf("an empty profile has no saved settings: %v", report)
	}
	if report["legacyKey"] != false {
		t.Fatalf("an empty profile has no legacy credential: %v", report)
	}
	if report["model"] != server.Model {
		t.Fatalf("without settings the default model is reported: %v", report)
	}

	store := provider.NewStore(dir)
	if err := store.Save(provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  "https://api.openai.com/v1",
		Protocol: provider.ProtocolResponses,
		Model:    "gpt-4o-mini",
		Remember: true,
		Key:      "sk-test",
	}); err != nil {
		t.Fatal(err)
	}
	report = doctorReport(dir, unusedPort(t))
	if report["provider"] != provider.ProviderOpenAI {
		t.Fatalf("the saved provider is reported: %v", report)
	}
	if report["model"] != "gpt-4o-mini" {
		t.Fatalf("the model of the saved destination is reported: %v", report)
	}
	if report["protocol"] != provider.ProtocolResponses {
		t.Fatalf("the protocol of the saved destination is reported: %v", report)
	}
	if report["persisted"] != true || report["session"] != true || report["key"] != true {
		t.Fatalf("a remembered credential is persisted and usable: %v", report)
	}
}

// The destination is kept on this computer even when the credential is not
// remembered, so the default engine follows it in any case.
func TestPreferredEngineFollowsTheSavedDestinationWithoutARememberedKey(t *testing.T) {
	dir := t.TempDir()
	store := provider.NewStore(dir)
	if err := store.Save(provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  "https://api.openai.com/v1",
		Protocol: provider.ProtocolResponses,
		Model:    "gpt-4o-mini",
		Remember: false,
		Key:      "sk-test",
	}); err != nil {
		t.Fatal(err)
	}
	if got := preferredEngine(dir); got != provider.EngineCodex {
		t.Fatalf("a destination without a remembered key still serves codex only, got %q", got)
	}
}

// A credential that is not remembered belongs to the session alone. The
// destination is still known on this computer, so the settings survive a
// restart, but no key is stored and none is reported.
func TestDoctorReportTreatsAnOptOutAsSessionOnly(t *testing.T) {
	dir := t.TempDir()
	store := provider.NewStore(dir)
	if err := store.Save(provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  "https://api.openai.com/v1",
		Protocol: provider.ProtocolResponses,
		Model:    "gpt-4o-mini",
		Remember: false,
		Key:      "sk-test",
	}); err != nil {
		t.Fatal(err)
	}
	report := doctorReport(dir, unusedPort(t))
	if report["persisted"] != false {
		t.Fatalf("a credential that was not remembered is not stored: %v", report)
	}
	if report["key"] != false {
		t.Fatalf("a credential that was not remembered is not reported: %v", report)
	}
	if report["session"] != false {
		t.Fatalf("a credential that was not remembered is gone after a restart: %v", report)
	}
	if report["configured"] != true {
		t.Fatalf("the destination stays known without a credential: %v", report)
	}
	if report["provider"] != provider.ProviderOpenAI {
		t.Fatalf("the saved destination is reported: %v", report)
	}
	if report["model"] != "gpt-4o-mini" {
		t.Fatalf("the model of the saved destination is reported: %v", report)
	}
}

// A service without a credential is usable, so the session reports it while
// no key is stored or reported.
func TestDoctorReportCountsNoAuthAsUsableWithoutAKey(t *testing.T) {
	dir := t.TempDir()
	store := provider.NewStore(dir)
	if err := store.Save(provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  "http://127.0.0.1:11434/v1",
		Protocol: provider.ProtocolResponses,
		Model:    "local-model",
		Auth:     provider.AuthBearer,
		Remember: true,
		NoAuth:   true,
	}); err != nil {
		t.Fatal(err)
	}
	report := doctorReport(dir, unusedPort(t))
	if report["key"] != false {
		t.Fatalf("a service without a credential holds no key: %v", report)
	}
	if report["persisted"] != false {
		t.Fatalf("a service without a credential stores no key: %v", report)
	}
	if report["session"] != true {
		t.Fatalf("a service without a credential is usable: %v", report)
	}
	if report["noAuth"] != true {
		t.Fatalf("the service without a credential is reported: %v", report)
	}
}

func TestDefaultWorkspaceStaysInsideLileDataDirSandbox(t *testing.T) {
	sandbox := t.TempDir()
	configured := filepath.Join(sandbox, "data")
	t.Setenv("LILE_DATA_DIR", configured)
	got, err := dataDir()
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Clean(got) != filepath.Clean(configured) {
		t.Fatalf("dataDir = %q, want %q", got, configured)
	}
	app, err := server.Open(got, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	defaultRoot := filepath.Join(sandbox, "projects")
	if info, err := os.Stat(defaultRoot); err != nil || !info.IsDir() {
		t.Fatalf("isolated default workspace was not created at %q: %v", defaultRoot, err)
	}
	if _, err := os.Stat(filepath.Join(got, "lile.sqlite")); err != nil {
		t.Fatalf("app state was not stored under LILE_DATA_DIR: %v", err)
	}
}
