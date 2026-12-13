package server

import (
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"

	"lile/internal/miniapp"
)

func packageFixture(t *testing.T, key ed25519.PrivateKey, version, marker string) []byte {
	t.Helper()
	root := t.TempDir()
	for name, value := range map[string]string{
		"dist/index.html":    "<!doctype html><title>" + marker + "</title>",
		"service.mjs":        "// " + marker,
		"workers/Dockerfile": "FROM scratch\n# " + marker,
	} {
		path := filepath.Join(root, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	data, err := miniapp.Pack(root, miniapp.Manifest{
		ID: "ordering", Version: version,
		Name:        map[string]string{"en": "Ordering", "zh": "订单"},
		Description: map[string]string{"en": "Order reports", "zh": "订单报告"},
	}, key)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func rawMiniappRequest(t *testing.T, h http.Handler, method, target string, body []byte) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, target, strings.NewReader(string(body)))
	req.RemoteAddr = "127.0.0.1:43210"
	req.Host = "127.0.0.1"
	req.Header.Set("Content-Type", "application/octet-stream")
	res := httptest.NewRecorder()
	h.ServeHTTP(res, req)
	return res
}

func TestMiniappInstallUpdateStaticAndRemovePreservesData(t *testing.T) {
	seed := make([]byte, ed25519.SeedSize)
	for i := range seed {
		seed[i] = byte(i + 1)
	}
	key := ed25519.NewKeyFromSeed(seed)
	oldKey := miniapp.PublicKeyHex
	miniapp.PublicKeyHex = hex.EncodeToString(key.Public().(ed25519.PublicKey))
	t.Cleanup(func() { miniapp.PublicKeyHex = oldKey })

	a, state, h := testApp(t)
	a.ordering.runtime = runtimeFixture(t)
	dataDir := filepath.Join(state, "ordering")
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(dataDir, "user-data.txt")
	if err := os.WriteFile(sentinel, []byte("preserve"), 0600); err != nil {
		t.Fatal(err)
	}

	first := packageFixture(t, key, "1.0.0", "first")
	withoutNode, _, _ := testApp(t)
	withoutNode.ordering.runtime.legacyDir = t.TempDir()
	if _, err := withoutNode.installPackage(first, false); err == nil {
		t.Fatal("thin package installed without a usable runtime")
	}
	if res := rawMiniappRequest(t, h, http.MethodPost, "/api/miniapps", first); res.Code != http.StatusOK {
		t.Fatalf("first install = %d %s", res.Code, res.Body)
	}
	installed := filepath.Join(state, "miniapps", "ordering")
	if got, err := os.ReadFile(filepath.Join(installed, "service.mjs")); err != nil || !strings.Contains(string(got), "first") {
		t.Fatalf("first package missing: %q, %v", got, err)
	}
	static := request(t, h, http.MethodGet, "/ordering/", nil)
	if static.Code != http.StatusOK || !strings.Contains(static.Body.String(), "first") {
		t.Fatalf("ordering alias = %d %s", static.Code, static.Body)
	}
	appStatic := request(t, h, http.MethodGet, "/miniapps/ordering/", nil)
	if appStatic.Code != http.StatusOK || !strings.Contains(appStatic.Body.String(), "first") {
		t.Fatalf("mini app root = %d %s", appStatic.Code, appStatic.Body)
	}

	bad := []byte("tampered package")
	if res := rawMiniappRequest(t, h, http.MethodPost, "/api/miniapps", bad); res.Code == http.StatusOK {
		t.Fatal("tampered package was accepted")
	}
	if got, err := os.ReadFile(filepath.Join(installed, "service.mjs")); err != nil || !strings.Contains(string(got), "first") {
		t.Fatalf("rejected package changed installed app: %q, %v", got, err)
	}

	second := packageFixture(t, key, "2.0.0", "second")
	if _, err := a.installPackage(second, true); err == nil {
		t.Fatal("accepted an unexpected compatibility version")
	}
	if res := rawMiniappRequest(t, h, http.MethodPost, "/api/miniapps", second); res.Code != http.StatusOK {
		t.Fatalf("update = %d %s", res.Code, res.Body)
	}
	if got, err := os.ReadFile(filepath.Join(installed, "service.mjs")); err != nil || !strings.Contains(string(got), "second") {
		t.Fatalf("updated package missing: %q, %v", got, err)
	}
	if err := a.upgradeOrdering(t.TempDir()); err != nil {
		t.Fatalf("attempted to migrate a newer app: %v", err)
	}
	var list struct {
		Apps []miniapp.Manifest `json:"apps"`
	}
	if res := request(t, h, http.MethodGet, "/api/miniapps", nil); res.Code != http.StatusOK || json.Unmarshal(res.Body.Bytes(), &list) != nil || len(list.Apps) != 1 || list.Apps[0].Version != "2.0.0" {
		t.Fatalf("list = %d %s", res.Code, res.Body)
	}
	if res := request(t, h, http.MethodDelete, "/api/miniapps/ordering", nil); res.Code != http.StatusOK || !strings.Contains(res.Body.String(), `"ok":true`) {
		t.Fatalf("remove = %d %s", res.Code, res.Body)
	}
	if _, err := os.Stat(installed); !os.IsNotExist(err) {
		t.Fatalf("package remains after removal: %v", err)
	}
	if got, err := os.ReadFile(sentinel); err != nil || string(got) != "preserve" {
		t.Fatalf("Ordering user data changed: %q, %v", got, err)
	}
	if res := request(t, h, http.MethodGet, "/ordering/", nil); res.Code != http.StatusNotFound {
		t.Fatalf("removed Ordering static alias = %d", res.Code)
	}
}

func TestMiniappAPIRejectsNonLocalAndOversizedPackages(t *testing.T) {
	_, _, h := testApp(t)
	req := httptest.NewRequest(http.MethodGet, "/api/miniapps", nil)
	req.RemoteAddr = "192.0.2.5:9000"
	req.Host = "127.0.0.1"
	res := httptest.NewRecorder()
	h.ServeHTTP(res, req)
	if res.Code != http.StatusForbidden {
		t.Fatalf("remote miniapp list = %d %s", res.Code, res.Body)
	}

	large := make([]byte, maxMiniappUpload+1)
	if got := rawMiniappRequest(t, h, http.MethodPost, "/api/miniapps", large); got.Code == http.StatusOK {
		t.Fatal("oversized package was accepted")
	}
}

func TestMiniappListHasEmptyApps(t *testing.T) {
	_, _, h := testApp(t)
	res := request(t, h, http.MethodGet, "/api/miniapps", nil)
	if res.Code != http.StatusOK || !strings.Contains(res.Body.String(), `"apps":[]`) {
		t.Fatalf("empty list = %d %s", res.Code, res.Body)
	}
}

func TestMiniappCapabilityStoragePermissionAndPersistence(t *testing.T) {
	a, state, h := testApp(t)
	manifest := miniapp.Manifest{ID: "storage-probe", Version: "1.0.0", Name: map[string]string{"en": "Storage Probe"}, Permissions: []string{"storage"}}
	root := filepath.Join(state, "miniapps", manifest.ID)
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(manifest)
	if err := os.WriteFile(filepath.Join(root, ".lile-manifest.json"), b, 0600); err != nil {
		t.Fatal(err)
	}
	set := request(t, h, http.MethodPost, "/api/app-bridge/storage-probe", map[string]any{"method": "storage.set", "key": "probe", "value": map[string]any{"count": 7}})
	if set.Code != http.StatusOK || !strings.Contains(set.Body.String(), `"value":true`) {
		t.Fatalf("storage.set = %d %s", set.Code, set.Body)
	}
	get := request(t, h, http.MethodPost, "/api/app-bridge/storage-probe", map[string]any{"method": "storage.get", "key": "probe"})
	if get.Code != http.StatusOK || !strings.Contains(get.Body.String(), `"count":7`) {
		t.Fatalf("storage.get = %d %s", get.Code, get.Body)
	}
	missing := request(t, h, http.MethodPost, "/api/app-bridge/storage-probe", map[string]any{"method": "storage.get", "key": "missing"})
	if missing.Code != http.StatusOK || !strings.Contains(missing.Body.String(), `"value":null`) {
		t.Fatalf("missing storage.get = %d %s", missing.Code, missing.Body)
	}
	uninstalled := request(t, h, http.MethodPost, "/api/app-bridge/not-installed", map[string]any{"method": "storage.get", "key": "probe"})
	if uninstalled.Code != http.StatusNotFound {
		t.Fatalf("uninstalled bridge app = %d %s", uninstalled.Code, uninstalled.Body)
	}
	other := miniapp.Manifest{ID: "storage-other", Version: "1.0.0", Name: map[string]string{"en": "Other"}, Permissions: []string{"storage"}}
	otherRoot := filepath.Join(state, "miniapps", other.ID)
	if err := os.MkdirAll(otherRoot, 0700); err != nil {
		t.Fatal(err)
	}
	otherBytes, _ := json.Marshal(other)
	if err := os.WriteFile(filepath.Join(otherRoot, ".lile-manifest.json"), otherBytes, 0600); err != nil {
		t.Fatal(err)
	}
	isolated := request(t, h, http.MethodPost, "/api/app-bridge/storage-other", map[string]any{"method": "storage.get", "key": "probe"})
	if isolated.Code != http.StatusOK || !strings.Contains(isolated.Body.String(), `"value":null`) {
		t.Fatalf("cross-app storage read = %d %s", isolated.Code, isolated.Body)
	}
	denied := request(t, h, http.MethodPost, "/api/app-bridge/storage-probe", map[string]any{"method": "ai.generate", "prompt": "no"})
	if denied.Code < 400 || strings.Contains(denied.Body.String(), "OpenRouter") {
		t.Fatalf("undeclared permission not safely denied: %d %s", denied.Code, denied.Body)
	}
	a.Close()
	reopened, err := Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	persisted := request(t, reopened.Handler(fstest.MapFS{}), http.MethodPost, "/api/app-bridge/storage-probe", map[string]any{"method": "storage.get", "key": "probe"})
	if persisted.Code != http.StatusOK || !strings.Contains(persisted.Body.String(), `"count":7`) {
		t.Fatalf("persisted value = %d %s", persisted.Code, persisted.Body)
	}
}

func TestMiniappRequestCapabilityRejectsUnsafeDestinationsAndTypes(t *testing.T) {
	for _, target := range []string{
		"http://api.example.com/data", "https://sub.api.example.com/data", "https://user@api.example.com/data",
		"https://api.example.com:444/data", "https://127.0.0.1/data", "https://localhost/data",
	} {
		if _, err := miniappRequest(t.Context(), target, []string{"api.example.com"}); err == nil {
			t.Errorf("unsafe request target accepted: %s", target)
		}
	}
	for _, target := range []string{"https://api.example.com/next", "https://api.example.com/redirected"} {
		u, err := url.Parse(target)
		if err != nil || !validCapabilityURL(u, []string{"api.example.com"}) {
			t.Errorf("allowed HTTPS redirect rejected: %s", target)
		}
	}
	for _, target := range []string{"http://api.example.com/redirect", "https://other.example.com/redirect", "https://api.example.com:8443/redirect", "https://localhost/redirect"} {
		u, _ := url.Parse(target)
		if validCapabilityURL(u, []string{"api.example.com"}) {
			t.Errorf("unsafe redirect accepted: %s", target)
		}
	}
	if _, err := resolvePublic(t.Context(), "localhost"); err == nil {
		t.Fatal("loopback DNS answer accepted")
	}
	for _, contentType := range []string{"text/plain; charset=utf-8", "application/json", "application/xml", "application/rss+xml", "application/atom+xml"} {
		if !textContentType(contentType) {
			t.Errorf("text content type rejected: %s", contentType)
		}
	}
	for _, contentType := range []string{"application/octet-stream", "image/png", "application/pdf"} {
		if textContentType(contentType) {
			t.Errorf("non-text content type accepted: %s", contentType)
		}
	}
}

func TestOrderingAPIUnavailableUntilInstalled(t *testing.T) {
	_, _, h := testApp(t)
	res := request(t, h, http.MethodPost, "/api/ordering/verify", nil)
	if res.Code != http.StatusNotFound {
		t.Fatalf("uninstalled Ordering API = %d %s", res.Code, res.Body)
	}
}

func TestMiniappStaticPathRejectsTraversal(t *testing.T) {
	for _, path := range []string{"/", "/index.html", "/nested/app.js"} {
		if !safeMiniappPath(path) {
			t.Errorf("safe path rejected: %q", path)
		}
	}
	for _, path := range []string{"", "index.html", "/../outside", `/..\outside`, "/C:/outside"} {
		if safeMiniappPath(path) {
			t.Errorf("unsafe path accepted: %q", path)
		}
	}
}
