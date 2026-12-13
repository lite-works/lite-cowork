//go:build windows

package vault

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

var syntheticKey = "sk-or-v1-" + strings.Repeat("ab", 32)

func TestPythonProvisionAndGoLoad(t *testing.T) {
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	cacheDir := t.TempDir()
	python := "import sys; sys.path.insert(0, 'admin'); import encrypt; " +
		"cipher, recovery = encrypt.encrypt(" +
		"'" + syntheticKey + "', ''); " +
		"encrypt.provision(sys.argv[1], cipher, '', recovery)"
	cmd := exec.Command("python", "-c", python, cacheDir)
	cmd.Dir = root
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("python admin provisioning failed: %v\n%s", err, output)
	}

	got, err := Load(cacheDir)
	if err != nil {
		t.Fatalf("Load failed: %v", err)
	}
	if got != syntheticKey {
		t.Fatal("Load returned an unexpected synthetic key")
	}
}

func TestGoImportAndLoadWithPythonCiphertext(t *testing.T) {
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	python := "import sys, json; sys.path.insert(0, 'admin'); import encrypt; " +
		"cipher, recovery = encrypt.encrypt(" +
		"'" + syntheticKey + "', ''); " +
		"print(json.dumps({'cipher': cipher, 'recovery': recovery}))"
	cmd := exec.Command("python", "-c", python)
	cmd.Dir = root
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("python admin encryption failed: %v\n%s", err, output)
	}
	var artifact struct {
		Cipher   string          `json:"cipher"`
		Recovery json.RawMessage `json:"recovery"`
	}
	if err := json.Unmarshal(output, &artifact); err != nil {
		t.Fatalf("decode Python artifact: %v", err)
	}

	cacheDir := t.TempDir()
	if err := Import(cacheDir, artifact.Cipher, "", artifact.Recovery); err != nil {
		t.Fatalf("Import failed: %v", err)
	}
	got, err := Load(cacheDir)
	if err != nil || got != syntheticKey {
		t.Fatalf("Load after Import failed: %v", err)
	}
	original, err := os.ReadFile(filepath.Join(cacheDir, "openrouter.dpapi"))
	if err != nil {
		t.Fatal(err)
	}
	if err := Import(cacheDir, artifact.Cipher, "wrong password", artifact.Recovery); err == nil {
		t.Fatal("wrong password unexpectedly succeeded")
	}
	last := "0"
	if artifact.Cipher[len(artifact.Cipher)-1] == '0' {
		last = "1"
	}
	if err := Import(cacheDir, artifact.Cipher[:len(artifact.Cipher)-1]+last, "", artifact.Recovery); err == nil {
		t.Fatal("tampered ciphertext unexpectedly succeeded")
	}
	if err := Import(cacheDir, artifact.Cipher, "", json.RawMessage(`{"version":"sk-bar-v1"}`)); err == nil {
		t.Fatal("malformed recovery data unexpectedly succeeded")
	}
	after, err := os.ReadFile(filepath.Join(cacheDir, "openrouter.dpapi"))
	if err != nil {
		t.Fatal(err)
	}
	if string(original) != string(after) {
		t.Fatal("failed imports overwrote the valid cache")
	}
}
