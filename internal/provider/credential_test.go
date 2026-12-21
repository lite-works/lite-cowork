package provider

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func savedKey(marker string) string {
	return "sk-or-v1-" + strings.Repeat(marker, 64)
}

func TestMatchesSavedCredentialNeedsTheRememberedKey(t *testing.T) {
	dir := t.TempDir()
	store := NewStore(dir)
	key := savedKey("a")
	other := savedKey("b")

	if store.MatchesSavedCredential(key) {
		t.Fatal("a key matched without saved settings")
	}
	if err := store.Save(Config{Provider: ProviderOpenRouter, Model: DefaultOpenRouterModel, Key: key}); err != nil {
		t.Fatal(err)
	}
	if store.MatchesSavedCredential(key) {
		t.Fatal("a key that is not remembered matched")
	}
	if err := store.Save(Config{Provider: ProviderOpenRouter, Model: DefaultOpenRouterModel, Remember: true, Key: key}); err != nil {
		t.Fatal(err)
	}
	if !store.MatchesSavedCredential(key) {
		t.Fatal("the remembered key did not match")
	}

	// A rotated credential replaces the old one at once.
	if err := store.Save(Config{Provider: ProviderOpenRouter, Model: DefaultOpenRouterModel, Remember: true, Key: other}); err != nil {
		t.Fatal(err)
	}
	if store.MatchesSavedCredential(key) {
		t.Fatal("a rotated credential still matched")
	}
	if !store.MatchesSavedCredential(other) {
		t.Fatal("the current credential did not match")
	}

	// Forgetting the credential again takes effect without a restart.
	if err := store.Save(Config{Provider: ProviderOpenRouter, Model: DefaultOpenRouterModel, Key: other}); err != nil {
		t.Fatal(err)
	}
	if store.MatchesSavedCredential(other) {
		t.Fatal("a forgotten credential still matched")
	}

	// A cleared workspace holds no credential.
	if err := store.Save(Config{Provider: ProviderOpenRouter, Model: DefaultOpenRouterModel, Remember: true, Key: other}); err != nil {
		t.Fatal(err)
	}
	if err := store.Clear(); err != nil {
		t.Fatal(err)
	}
	if store.MatchesSavedCredential(other) {
		t.Fatal("a revoked credential still matched")
	}
}

func TestMatchesSavedCredentialRefusesEveryOtherShape(t *testing.T) {
	dir := t.TempDir()
	store := NewStore(dir)
	key := savedKey("a")
	if err := store.Save(Config{Provider: ProviderOpenRouter, Model: DefaultOpenRouterModel, Remember: true, Key: key}); err != nil {
		t.Fatal(err)
	}
	refused := []string{
		"",
		"sk-short",
		"sk-",
		"pk-or-v1-" + strings.Repeat("b", 64),
		"sk-or-v1-" + strings.Repeat("*", 12),
		"sk-or-v1-" + strings.Repeat("\u2022", 12),
		"sk-or-v1 " + strings.Repeat("c", 64),
		"sk-or-v1-" + strings.Repeat("d", 600),
		"sk-or-v1-" + strings.Repeat("e", 63),
	}
	for _, value := range refused {
		if store.MatchesSavedCredential(value) {
			t.Fatalf("a value of another shape matched: %q", value)
		}
	}
	if !store.MatchesSavedCredential("  " + key + "  ") {
		t.Fatal("the remembered key did not match")
	}
}

func TestMatchesSavedCredentialIgnoresTheEnvironment(t *testing.T) {
	dir := t.TempDir()
	store := NewStore(dir)
	key := savedKey("a")
	t.Setenv("OPENROUTER_API_KEY", key)
	t.Setenv("OPENAI_API_KEY", key)
	t.Setenv("ANTHROPIC_API_KEY", key)
	if store.MatchesSavedCredential(key) {
		t.Fatal("a key of the environment matched")
	}
	if err := store.Save(Config{Provider: ProviderOpenRouter, Model: DefaultOpenRouterModel, Remember: true, Key: key}); err != nil {
		t.Fatal(err)
	}
	if !store.MatchesSavedCredential(key) {
		t.Fatal("the remembered key did not match")
	}
}

func TestMatchesSavedCredentialLeavesTheSettingsUntouched(t *testing.T) {
	dir := t.TempDir()
	store := NewStore(dir)
	key := savedKey("a")
	if err := store.Save(Config{Provider: ProviderOpenRouter, Model: DefaultOpenRouterModel, Remember: true, Key: key}); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, settingsFileName)
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	store.MatchesSavedCredential(key)
	store.MatchesSavedCredential(savedKey("b"))
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(before) != string(after) {
		t.Fatal("the saved settings changed while a credential was checked")
	}
}

func TestMatchesSavedCredentialFailsClosedOnDamagedSettings(t *testing.T) {
	dir := t.TempDir()
	store := NewStore(dir)
	key := savedKey("a")
	if err := store.Save(Config{Provider: ProviderOpenRouter, Model: DefaultOpenRouterModel, Remember: true, Key: key}); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, settingsFileName)
	if err := os.WriteFile(path, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if store.MatchesSavedCredential(key) {
		t.Fatal("damaged settings matched a credential")
	}
}
