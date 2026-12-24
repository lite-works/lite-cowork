package server

import (
	"os"
	"path/filepath"
	"testing"

	"lile/internal/provider"
)

func TestValidLoopbackAITestConfig(t *testing.T) {
	base := provider.Config{Provider: provider.ProviderOpenAI, BaseURL: "http://127.0.0.1:43123/v1", Protocol: provider.ProtocolChat, Model: "synthetic-local", Auth: provider.AuthBearer, NoAuth: true}
	if !validLoopbackAITestConfig(base) {
		t.Fatal("credential-free OpenAI Chat on IPv4 loopback was rejected")
	}
	for name, mutate := range map[string]func(*provider.Config){
		"external host":       func(c *provider.Config) { c.BaseURL = "http://example.test:43123/v1" },
		"localhost alias":     func(c *provider.Config) { c.BaseURL = "http://localhost:43123/v1" },
		"TLS redirect source": func(c *provider.Config) { c.BaseURL = "https://127.0.0.1:43123/v1" },
		"query":               func(c *provider.Config) { c.BaseURL = "http://127.0.0.1:43123/v1?next=https://example.test" },
		"userinfo":            func(c *provider.Config) { c.BaseURL = "http://user@127.0.0.1:43123/v1" },
		"extra path":          func(c *provider.Config) { c.BaseURL = "http://127.0.0.1:43123/v1/other" },
		"key":                 func(c *provider.Config) { c.Key = "secret" },
		"auth enabled":        func(c *provider.Config) { c.NoAuth = false },
		"wrong provider":      func(c *provider.Config) { c.Provider = provider.ProviderAnthropic },
		"wrong protocol":      func(c *provider.Config) { c.Protocol = provider.ProtocolMessages },
	} {
		t.Run(name, func(t *testing.T) {
			candidate := base
			mutate(&candidate)
			if validLoopbackAITestConfig(candidate) {
				t.Fatalf("unsafe test configuration accepted: %+v", candidate)
			}
		})
	}
}

func TestDevAITestProfileMustBeUniqueDirectChild(t *testing.T) {
	root := filepath.Join(t.TempDir(), "cache", "lile", "dev-ai-test")
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	valid := filepath.Join(root, "case-0123456789abcdef0123456789abcdef")
	if err := os.MkdirAll(valid, 0700); err != nil {
		t.Fatal(err)
	}
	if !validDevAITestProfilePath(valid, root) {
		t.Fatal("fresh case profile was rejected")
	}
	for _, path := range []string{
		root,
		filepath.Join(root, "case-short"),
		filepath.Join(root, "nested", "case-0123456789abcdef0123456789abcdef"),
		filepath.Join(filepath.Dir(root), "data"),
	} {
		if validDevAITestProfilePath(path, root) {
			t.Fatalf("non-isolated profile accepted: %s", path)
		}
	}
}

func TestPrepareDevAITestProfileReservesFreshPathOnly(t *testing.T) {
	root := filepath.Join(t.TempDir(), "lile", "dev-ai-test")
	profile := filepath.Join(root, "case-0123456789abcdef0123456789abcdef")
	if err := prepareDevAITestProfileAt(profile, root); err != nil {
		t.Fatalf("fresh profile reservation failed: %v", err)
	}
	if info, err := os.Stat(profile); err != nil || !info.IsDir() {
		t.Fatalf("reserved profile missing or invalid: info=%v err=%v", info, err)
	}
	if err := prepareDevAITestProfileAt(profile, root); err == nil {
		t.Fatal("existing profile was reused")
	}
}

func TestLoopbackAITestSaveSettingsAndDuplicateAdmission(t *testing.T) {
	a, err := Open(t.TempDir(), func() {})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	a.devLoopbackAITest = true
	good := settingsRequest{Provider: provider.ProviderOpenAI, BaseURL: "http://127.0.0.1:43123/v1", Protocol: provider.ProtocolChat, Model: "synthetic-local", Auth: provider.AuthBearer, NoAuth: true}
	if err := a.saveSettings(good); err != nil {
		t.Fatalf("safe loopback settings rejected: %v", err)
	}
	bad := good
	bad.BaseURL = "https://api.openai.com/v1"
	if err := a.saveSettings(bad); err == nil {
		t.Fatal("external provider settings accepted in isolated loopback mode")
	}
	a.devAITestWorkspace = "synthetic-workspace"
	a.mu.Lock()
	a.running["already-running"] = func() {}
	a.mu.Unlock()
	_, err = a.startWithAttachmentLocal(Task{Intent: "ask", Workspace: a.devAITestWorkspace, Engine: "codex", Prompt: "synthetic request"}, nil, true)
	if err == nil || err.Error() != "an isolated AI test turn is already running; stop it or wait for completion" {
		t.Fatalf("duplicate admission error = %v", err)
	}
}
