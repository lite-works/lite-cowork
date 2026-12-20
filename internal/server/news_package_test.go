package server

import (
	"lile/internal/automation"
	"os"
	"path/filepath"
	"testing"
)

// Exercise the actual release artifacts in an isolated manager profile.
func TestSignedDailyPackages(t *testing.T) {
	dir := os.Getenv("LITEAPP_TEST_DIST")
	if dir == "" {
		t.Skip("set LITEAPP_TEST_DIST to the signed Apps dist directory")
	}
	t.Setenv("LOCALAPPDATA", t.TempDir())
	a, _, _ := testApp(t)
	for name, id := range map[string]string{"News": "news", "Ordering": "ordering"} {
		data, err := os.ReadFile(filepath.Join(dir, name+".liteapp"))
		if err != nil {
			t.Fatal(err)
		}
		m, err := a.installPackage(data)
		if err != nil || m.ID != id {
			t.Fatalf("install %s: %v (%s)", name, err, m.ID)
		}
		t.Log(m.ID, m.Version)
	}
	d, m, err := a.automationDescriptor("news")
	if err != nil {
		t.Fatal(err)
	}
	action, ok := d.Action("daily-news")
	if !ok || action.StorageKey != "newsroom:v2" || len(d.Sources) == 0 {
		t.Fatal("missing daily news sources or draft storage")
	}
	if err := checkAutomationPermissions(m, action); err != nil {
		t.Fatal(err)
	}
	cfg := automation.ParseConfig(action, map[string]any{"region": "calgary", "count": float64(1)})
	if d.Region(cfg.Region) == "" || cfg.Count != 1 {
		t.Fatal("invalid Calgary preset")
	}
}
