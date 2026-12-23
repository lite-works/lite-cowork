package liteio

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestUniquePageMatchBindsPageIDURLAndOrigin(t *testing.T) {
	page := map[string]any{"id": float64(3), "url": "https://example.test/login?next=/home"}
	if !uniquePageMatch([]map[string]any{page}, 3, "https://example.test/login?next=/home", "https://example.test") {
		t.Fatal("exact selected page was rejected")
	}
	if uniquePageMatch([]map[string]any{page}, 3, "https://example.test/other", "https://example.test") {
		t.Fatal("same-origin URL change was accepted")
	}
	if uniquePageMatch([]map[string]any{page, page}, 3, "https://example.test/login?next=/home", "https://example.test") {
		t.Fatal("ambiguous page ID and URL were accepted")
	}
	redirected := map[string]any{"id": float64(3), "url": "https://example.test/home"}
	if !uniquePageMatchScope([]map[string]any{redirected}, 3, "https://example.test/login", "https://example.test", true) {
		t.Fatal("same-origin page path change after approved login was rejected")
	}
	if uniquePageMatchScope([]map[string]any{map[string]any{"id": float64(3), "url": "https://other.test/home"}}, 3, "https://example.test/login", "https://example.test", true) {
		t.Fatal("cross-origin login redirect was accepted")
	}
}

func TestNeedsLoginInspectsStructuredContent(t *testing.T) {
	result := map[string]any{"content": []any{}, "structuredContent": map[string]any{"fields": []any{map[string]any{"type": "password"}}}}
	if !NeedsLogin(result) {
		t.Fatal("credential field in structured MCP output was not detected")
	}
}

func TestChromeCLIUsesPinnedPackageBinAndRejectsEscape(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime", "native-tools")
	packageRoot := filepath.Join(root, "chrome-devtools", "node_modules", "chrome-devtools-mcp")
	entry := filepath.Join(packageRoot, "out", "bin", "cli.js")
	if err := os.MkdirAll(filepath.Dir(entry), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(entry, []byte("// probe"), 0600); err != nil {
		t.Fatal(err)
	}
	metadata := `{"name":"chrome-devtools-mcp","version":"1.17.0","bin":{"chrome-devtools-mcp":"./out/bin/cli.js"}}`
	if err := os.WriteFile(filepath.Join(packageRoot, "package.json"), []byte(metadata), 0600); err != nil {
		t.Fatal(err)
	}
	got, err := chromeCLI(root)
	if err != nil || got != entry {
		t.Fatalf("resolved entry = %q, %v", got, err)
	}
	metadata = `{"name":"chrome-devtools-mcp","version":"1.17.0","bin":{"chrome-devtools-mcp":"../../../../escape.js"}}`
	if err := os.WriteFile(filepath.Join(packageRoot, "package.json"), []byte(metadata), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := chromeCLI(root); err == nil {
		t.Fatal("package entry escape was accepted")
	}
}

func TestRealChromePackageBinResolvesWithoutLaunchingChrome(t *testing.T) {
	packageRoot := os.Getenv("LC_NATIVE_PROBE_CHROME_PACKAGE")
	if packageRoot == "" {
		t.Skip("real Chrome MCP package path not supplied")
	}
	data, err := os.ReadFile(filepath.Join(packageRoot, "package.json"))
	if err != nil {
		t.Fatal(err)
	}
	var pkg struct {
		Bin map[string]string `json:"bin"`
	}
	if err := json.Unmarshal(data, &pkg); err != nil {
		t.Fatal(err)
	}
	rel := pkg.Bin["chrome-devtools-mcp"]
	if rel == "" {
		t.Fatal("real package has no chrome-devtools-mcp bin")
	}
	root := t.TempDir()
	dstPackage := filepath.Join(root, "chrome-devtools", "node_modules", "chrome-devtools-mcp")
	entrySource := filepath.Join(packageRoot, filepath.Clean(rel))
	entryDest := filepath.Join(dstPackage, filepath.Clean(rel))
	if err := os.MkdirAll(filepath.Dir(entryDest), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dstPackage, "package.json"), data, 0600); err != nil {
		t.Fatal(err)
	}
	entryData, err := os.ReadFile(entrySource)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(entryDest, entryData, 0600); err != nil {
		t.Fatal(err)
	}
	entry, err := chromeCLI(root)
	if err != nil {
		t.Fatal(err)
	}
	rel, err = filepath.Rel(dstPackage, entry)
	if err != nil || !filepath.IsAbs(entry) || rel == ".." || len(rel) > 3 && rel[:3] == ".."+string(filepath.Separator) {
		t.Fatalf("package bin did not resolve under the package: %q", entry)
	}
}

func TestOriginRejectsEmbeddedUserCredentials(t *testing.T) {
	for _, raw := range []string{"https://user:secret@example.test/path", "http://@example.test/", "file:///tmp/private"} {
		if got := originOf(raw); got != "" {
			t.Errorf("originOf(%q) = %q", raw, got)
		}
	}
	if got := originOf("https://example.test:8443/path"); got != "https://example.test:8443" {
		t.Fatalf("valid origin = %q", got)
	}
}
