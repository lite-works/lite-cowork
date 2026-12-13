package main

import (
	"bytes"
	"crypto/ed25519"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPublicCreatesRawPrivateKeyAndPrintsOnlyPublicKey(t *testing.T) {
	keyPath := filepath.Join(t.TempDir(), "private", "release.key")
	var stdout bytes.Buffer
	if err := run([]string{"-key", keyPath, "-public"}, &stdout); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != ed25519.PrivateKeySize {
		t.Fatalf("private key length = %d", len(got))
	}
	pub := ed25519.PrivateKey(got).Public().(ed25519.PublicKey)
	if stdout.String() != hex.EncodeToString(pub)+"\n" {
		t.Fatalf("unexpected public-key output %q", stdout.String())
	}
	stdout.Reset()
	if err := run([]string{"-key", keyPath, "-public"}, &stdout); err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(stdout.String()) != hex.EncodeToString(pub) {
		t.Fatal("existing private key did not yield the same public key")
	}
}

func TestPublicDoesNotOverwriteExistingInvalidKey(t *testing.T) {
	keyPath := filepath.Join(t.TempDir(), "release.key")
	if err := os.WriteFile(keyPath, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	var stdout bytes.Buffer
	if err := run([]string{"-key", keyPath, "-public"}, &stdout); err == nil {
		t.Fatal("invalid key file accepted")
	}
	got, err := os.ReadFile(keyPath)
	if err != nil || string(got) != "keep" {
		t.Fatalf("existing key changed: %q, %v", got, err)
	}
}
