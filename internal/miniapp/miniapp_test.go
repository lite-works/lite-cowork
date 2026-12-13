package miniapp

import (
	"archive/zip"
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"testing"
)

func testKey(t *testing.T) (ed25519.PublicKey, ed25519.PrivateKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return pub, priv
}

func validManifest(id string) Manifest {
	return Manifest{ID: id, Version: "1.2.3", Name: map[string]string{"en": "Example", "zh": "示例"}, Description: map[string]string{"en": "A demo", "zh": "演示"}}
}

func TestPackExtractStaticApp(t *testing.T) {
	pub, priv := testKey(t)
	old := PublicKeyHex
	PublicKeyHex = fmtHex(pub)
	t.Cleanup(func() { PublicKeyHex = old })
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "dist", "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "dist", "index.html"), []byte("<h1>hello</h1>"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "dist", "assets", "app.js"), []byte("console.log('hi')"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "manifest.json"), []byte("ignored"), 0o644); err != nil {
		t.Fatal(err)
	}
	data, err := Pack(root, validManifest("sample-app"), priv)
	if err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(t.TempDir(), "installed")
	manifest, err := Extract(data, dest)
	if err != nil {
		t.Fatal(err)
	}
	if manifest.ID != "sample-app" {
		t.Fatalf("unexpected manifest: %#v", manifest)
	}
	got, err := os.ReadFile(filepath.Join(dest, "dist", "index.html"))
	if err != nil || string(got) != "<h1>hello</h1>" {
		t.Fatalf("extracted payload = %q, err=%v", got, err)
	}
	if _, err := os.Stat(filepath.Join(dest, "manifest.json")); err != nil {
		t.Fatal("manifest was not extracted", err)
	}
}

func TestOrderingPayloadAllowlist(t *testing.T) {
	_, key := testKey(t)
	root := t.TempDir()
	files := map[string]string{
		"service.mjs": "service", "pdf.worker.mjs": "pdf",
		"workers/Dockerfile": "FROM node", "workers/forecast.py": "pass",
		"workers/ocr.py": "pass", "workers/requirements.txt": "numpy",
		"dist/index.html": "ui",
	}
	for name, content := range files {
		path := filepath.Join(root, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := Pack(root, validManifest("ordering"), key); err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{"node.exe", "NODE-LICENSE.txt", "workers/lile-worker.exe", "workers/unlisted.py"} {
		path := filepath.Join(root, filepath.FromSlash(forbidden))
		if err := os.WriteFile(path, []byte("forbidden"), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := Pack(root, validManifest("ordering"), key); err == nil {
			t.Fatalf("Pack accepted forbidden path %s", forbidden)
		}
		if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
	}
}

func TestOrderingBundledRuntimeIsOptionalVersionedPair(t *testing.T) {
	pub, key := testKey(t)
	old := PublicKeyHex
	PublicKeyHex = fmtHex(pub)
	t.Cleanup(func() { PublicKeyHex = old })

	for _, version := range []string{"0.3.0", "0.3.1"} {
		root := t.TempDir()
		_ = os.Mkdir(filepath.Join(root, "dist"), 0o755)
		_ = os.WriteFile(filepath.Join(root, "dist", "index.html"), []byte("ui"), 0o644)
		m := validManifest("ordering")
		m.Version = version
		if _, err := Pack(root, m, key); err != nil {
			t.Fatalf("thin Ordering %s package rejected: %v", version, err)
		}
	}

	root := t.TempDir()
	_ = os.MkdirAll(filepath.Join(root, "dist"), 0o755)
	_ = os.WriteFile(filepath.Join(root, "dist", "index.html"), []byte("ui"), 0o644)
	_ = os.Mkdir(filepath.Join(root, "runtime"), 0o755)
	_ = os.WriteFile(filepath.Join(root, "runtime", "node.exe"), []byte("node"), 0o644)
	_ = os.WriteFile(filepath.Join(root, "runtime", "NODE-LICENSE.txt"), []byte("license"), 0o644)
	m := validManifest("ordering")
	m.Version = "0.3.1"
	data, err := Pack(root, m, key)
	if err != nil {
		t.Fatalf("complete 0.3.1 runtime pair rejected: %v", err)
	}
	dest := filepath.Join(t.TempDir(), "installed")
	if _, err := Extract(data, dest); err != nil {
		t.Fatalf("signed complete runtime package failed extraction: %v", err)
	}

	for _, tc := range []struct {
		name    string
		version string
		files   map[string][]byte
	}{
		{"node without license", "0.3.1", map[string][]byte{"dist/index.html": []byte("ui"), "runtime/node.exe": []byte("node")}},
		{"license without node", "0.3.1", map[string][]byte{"dist/index.html": []byte("ui"), "runtime/NODE-LICENSE.txt": []byte("license")}},
		{"pair in 0.3.0", "0.3.0", map[string][]byte{"dist/index.html": []byte("ui"), "runtime/node.exe": []byte("node"), "runtime/NODE-LICENSE.txt": []byte("license")}},
	} {
		badManifest := validManifest("ordering")
		badManifest.Version = tc.version
		bad := signedArchive(t, key, badManifest, tc.files)
		if _, err := Extract(bad, filepath.Join(t.TempDir(), tc.name)); err == nil {
			t.Errorf("Extract accepted %s", tc.name)
		}
	}
}

func TestVerifyLegacyOrderingRejectsModifiedOrMalformedInstalledTree(t *testing.T) {
	pub, key := testKey(t)
	old := PublicKeyHex
	PublicKeyHex = fmtHex(pub)
	t.Cleanup(func() { PublicKeyHex = old })

	root := t.TempDir()
	manifest := validManifest("ordering")
	manifest.Version = "0.3.0"
	manifestBytes, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, manifestName), manifestBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "dist"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "dist", "index.html"), []byte("modified"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := VerifyLegacyOrdering(root); err == nil {
		t.Fatal("unsigned installed tree unexpectedly verified")
	}
	entries, err := packageEntries(root, manifest, false)
	if err != nil {
		t.Fatal(err)
	}
	digest := packageDigest(entries)
	original := legacyOrderingSignatures
	t.Cleanup(func() { legacyOrderingSignatures = original })
	legacyOrderingSignatures = []string{hex.EncodeToString(ed25519.Sign(key, digest[:]))}
	if err := os.WriteFile(filepath.Join(root, ".lile-manifest.json"), manifestBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := VerifyLegacyOrdering(root); err != nil {
		t.Fatalf("authentic prior installation rejected: %v", err)
	}
	if err := os.WriteFile(filepath.Join(root, ".lile-manifest.json"), []byte("different"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := VerifyLegacyOrdering(root); err == nil {
		t.Fatal("different sidecar manifest unexpectedly ignored")
	}
	if err := os.Remove(filepath.Join(root, ".lile-manifest.json")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "runtime-node.exe"), []byte("unexpected"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := VerifyLegacyOrdering(root); err == nil {
		t.Fatal("out-of-allowlist file unexpectedly accepted")
	}
}

func TestManifestCapabilityDeclarations(t *testing.T) {
	m := validManifest("sample-app")
	m.Permissions = []string{"storage", "request", "ai", "documents", "clipboard", "openExternal"}
	m.AllowedHosts = []string{"api.example.com"}
	if err := ValidateManifest(m); err != nil {
		t.Fatalf("valid capabilities rejected: %v", err)
	}
	for _, tc := range []struct{ permission, host string }{
		{"unknown", "api.example.com"}, {"storage", "bad host"}, {"storage", "127.0.0.1"}, {"request", "-bad.example"},
	} {
		bad := validManifest("sample-app")
		bad.Permissions = []string{tc.permission}
		bad.AllowedHosts = []string{tc.host}
		if err := ValidateManifest(bad); err == nil {
			t.Errorf("invalid declaration accepted: %#v", tc)
		}
	}
}

func TestExtractRejectsUntrustedTamperedAndUnsafePackages(t *testing.T) {
	pub, key := testKey(t)
	otherPub, _ := testKey(t)
	old := PublicKeyHex
	PublicKeyHex = fmtHex(pub)
	t.Cleanup(func() { PublicKeyHex = old })
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "dist"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "dist", "index.html"), []byte("original"), 0o644); err != nil {
		t.Fatal(err)
	}
	data, err := Pack(root, validManifest("sample"), key)
	if err != nil {
		t.Fatal(err)
	}
	tampered := append([]byte(nil), data...)
	// A valid but different archive signed by the trusted key is used below for
	// unsafe-path validation; changing compressed bytes checks authenticity.
	if len(tampered) < 80 {
		t.Fatal("unexpectedly short test archive")
	}
	tampered[len(tampered)/2] ^= 0x40
	dest := filepath.Join(t.TempDir(), "tampered")
	if _, err := Extract(tampered, dest); err == nil {
		t.Fatal("tampered package unexpectedly verified")
	}
	if _, err := os.Stat(dest); !os.IsNotExist(err) {
		t.Fatalf("invalid package touched destination: %v", err)
	}
	PublicKeyHex = fmtHex(otherPub)
	if _, err := Extract(data, filepath.Join(t.TempDir(), "untrusted")); err == nil {
		t.Fatal("package signed by another key unexpectedly verified")
	}
	PublicKeyHex = fmtHex(pub)
	unsafe := signedArchive(t, key, validManifest("sample"), map[string][]byte{"../escape": []byte("bad"), "dist/index.html": []byte("ui")})
	if _, err := Extract(unsafe, filepath.Join(t.TempDir(), "unsafe")); err == nil {
		t.Fatal("signed traversal path unexpectedly accepted")
	}
}

func TestExtractRequiresEmptyDestinationAndRejectsDuplicateCaseFold(t *testing.T) {
	pub, key := testKey(t)
	old := PublicKeyHex
	PublicKeyHex = fmtHex(pub)
	t.Cleanup(func() { PublicKeyHex = old })
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "dist"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "dist", "index.html"), []byte("ui"), 0o644); err != nil {
		t.Fatal(err)
	}
	data, err := Pack(root, validManifest("sample"), key)
	if err != nil {
		t.Fatal(err)
	}
	dest := t.TempDir()
	_ = os.WriteFile(filepath.Join(dest, "existing"), []byte("keep"), 0o600)
	if _, err := Extract(data, dest); err == nil {
		t.Fatal("non-empty destination was accepted")
	}
	dup := signedArchive(t, key, validManifest("sample"), map[string][]byte{"dist/index.html": []byte("a"), "DIST/index.html": []byte("b")})
	if _, err := Extract(dup, filepath.Join(t.TempDir(), "dup")); err == nil {
		t.Fatal("case-insensitive duplicate paths were accepted")
	}
}

func TestExtractRejectsZipLinkHazards(t *testing.T) {
	var out bytes.Buffer
	w := zip.NewWriter(&out)
	h := &zip.FileHeader{Name: "dist/link", Method: zip.Store}
	h.SetMode(os.ModeSymlink | 0o777)
	f, err := w.CreateHeader(h)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Write([]byte("../../outside")); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	pub, _ := testKey(t)
	old := PublicKeyHex
	PublicKeyHex = fmtHex(pub)
	t.Cleanup(func() { PublicKeyHex = old })
	if _, err := Extract(out.Bytes(), filepath.Join(t.TempDir(), "link")); err == nil {
		t.Fatal("symbolic link entry was accepted")
	}
}

func signedArchive(t *testing.T, key ed25519.PrivateKey, m Manifest, files map[string][]byte) []byte {
	t.Helper()
	manifestBytes, _ := json.Marshal(m)
	entries := []archiveEntry{{name: manifestName, data: manifestBytes}}
	for name, data := range files {
		entries = append(entries, archiveEntry{name: name, data: data})
	}
	sortEntries(entries)
	digest := packageDigest(entries)
	sig := ed25519.Sign(key, digest[:])
	var out bytes.Buffer
	w := zip.NewWriter(&out)
	for _, e := range entries {
		f, err := w.Create(e.name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.Write(e.data); err != nil {
			t.Fatal(err)
		}
	}
	f, err := w.Create(signatureName)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Write(sig); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func sortEntries(entries []archiveEntry) {
	sort.Slice(entries, func(i, j int) bool { return entries[i].name < entries[j].name })
}

func fmtHex(b []byte) string { return hex.EncodeToString(b) }
