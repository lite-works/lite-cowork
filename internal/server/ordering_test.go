package server

import (
	"crypto/sha256"
	"encoding/hex"
	"lile/internal/workspace"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func runtimeFixture(t *testing.T) orderingRuntime {
	t.Helper()
	root := t.TempDir()
	write := func(name string) string {
		if err := os.WriteFile(filepath.Join(root, name), []byte(name), 0600); err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256([]byte(name))
		return hex.EncodeToString(sum[:])
	}
	return orderingRuntime{root, write("node.exe"), write("NODE-LICENSE.txt")}
}

func TestOrderingRuntimeNeverFallsBackFromCorruptApp(t *testing.T) {
	rt := runtimeFixture(t)
	app := t.TempDir()
	node, err := rt.resolve(app)
	if err != nil || node != filepath.Join(rt.legacyDir, "node.exe") {
		t.Fatalf("legacy runtime: %q, %v", node, err)
	}
	dir := filepath.Join(app, "runtime")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"node.exe", "NODE-LICENSE.txt"} {
		if _, err := rt.resolve(app); err == nil {
			t.Fatal("incomplete runtime fell back to legacy")
		}
		if err := os.WriteFile(filepath.Join(dir, name), []byte(name), 0600); err != nil {
			t.Fatal(err)
		}
	}
	node, err = rt.resolve(app)
	if err != nil || node != filepath.Join(dir, "node.exe") {
		t.Fatalf("app runtime: %q, %v", node, err)
	}
	if err := os.WriteFile(node, []byte("changed"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := rt.resolve(app); err == nil {
		t.Fatal("damaged app runtime fell back to legacy")
	}
}

func TestVerifiedRuntimeChecksPinnedBytes(t *testing.T) {
	path := filepath.Join(t.TempDir(), "node.exe")
	content := []byte("pinned runtime fixture")
	if err := os.WriteFile(path, content, 0600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(content)
	if !verifiedRuntime(path, hex.EncodeToString(sum[:])) {
		t.Fatal("matching runtime hash was rejected")
	}
	if err := os.WriteFile(path, []byte("changed runtime fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	if verifiedRuntime(path, hex.EncodeToString(sum[:])) {
		t.Fatal("modified runtime passed hash verification")
	}
}

func TestApplyModesAndDowngrade(t *testing.T) {
	add := []workspace.Change{{Path: "summary.md", Kind: "added"}}
	del := []workspace.Change{{Path: "old.md", Kind: "deleted"}}
	for _, tc := range []struct {
		start, current string
		changes        []workspace.Change
		want           bool
	}{
		{"ask", "ask", add, false}, {"auto", "auto", add, true}, {"auto", "auto", del, false}, {"full", "full", del, true},
		{"full", "ask", add, false}, {"ask", "full", add, false}, {"full", "full", nil, false}, {"garbage", "garbage", add, false},
	} {
		if got := autoApply(tc.start, tc.current, tc.changes); got != tc.want {
			t.Errorf("%v = %v", tc, got)
		}
	}
}
func TestOrderingGatewayRefusesBrowserAndMissingCapability(t *testing.T) {
	h := orderingGateway(t.TempDir(), "private-fixture")
	for _, tc := range []struct {
		key, origin string
		want        int
	}{
		{"", "", 403}, {"wrong", "", 403}, {"private-fixture", "https://example.org", 403}, {"private-fixture", "", 401},
	} {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/verify", nil)
		req.Header.Set("Origin", tc.origin)
		req.Header.Set("Authorization", "Bearer "+tc.key)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != tc.want {
			t.Errorf("got %d expected %d", w.Code, tc.want)
		}
	}
}
