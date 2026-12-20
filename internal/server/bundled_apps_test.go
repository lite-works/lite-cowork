package server

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"lile/internal/miniapp"
)

func TestBundledAppTrustAndRemoval(t *testing.T) {
	t.Setenv("LOCALAPPDATA", t.TempDir())
	a, _, _ := testApp(t)
	dir := t.TempDir()
	pkg := miniapp.BundledPackages()[0]
	data, pub := signedPackage(t, pkg.ID, []string{"storage"})
	trustPackage(t, pub)
	write := func(b []byte) {
		if err := os.WriteFile(filepath.Join(dir, pkg.File), b, 0600); err != nil {
			t.Fatal(err)
		}
	}
	write([]byte("invalid"))
	if err := a.seedLiteApp(dir, pkg); err == nil {
		t.Fatal("invalid package accepted")
	}
	write(data)
	wrong := pkg
	wrong.ID = "ordering"
	if err := a.seedLiteApp(dir, wrong); err == nil {
		t.Fatal("wrong app accepted")
	}
	if err := a.seedLiteApp(dir, pkg); err != nil {
		t.Fatal(err)
	}
	if appHash(pkg.ID) == "" {
		t.Fatal("signed app missing")
	}
	if err := os.RemoveAll(a.miniappRoot(pkg.ID)); err != nil {
		t.Fatal(err)
	}
	if err := a.seedLiteApp(dir, pkg); err != nil {
		t.Fatal(err)
	}
	if appHash(pkg.ID) != "" {
		t.Fatal("removed app was restored")
	}
}

func TestBundledAppKeepsExistingInstall(t *testing.T) {
	t.Setenv("LOCALAPPDATA", t.TempDir())
	a, _, _ := testApp(t)
	dir := t.TempDir()
	pkg := miniapp.BundledPackages()[0]
	existing, pub := signedPackage(t, pkg.ID, []string{"storage"})
	trustPackage(t, pub)
	if _, err := a.installPackage(existing); err != nil {
		t.Fatal(err)
	}
	candidate, pub := signedPackage(t, pkg.ID, []string{"ai"})
	trustPackage(t, pub)
	if err := os.WriteFile(filepath.Join(dir, pkg.File), candidate, 0600); err != nil {
		t.Fatal(err)
	}
	if err := a.seedLiteApp(dir, pkg); err != nil {
		t.Fatal(err)
	}
	actual, err := os.ReadFile(filepath.Join(a.miniappRoot(pkg.ID), "package.liteapp"))
	if err != nil || !bytes.Equal(actual, existing) {
		t.Fatal("changed an installed package")
	}
}

func TestSignedBundleCatalog(t *testing.T) {
	dir := os.Getenv("LITEAPP_TEST_DIST")
	if dir == "" {
		t.Skip("set LITEAPP_TEST_DIST for actual signed artifacts")
	}
	t.Setenv("LOCALAPPDATA", t.TempDir())
	a, _, _ := testApp(t)
	for i := 0; i < 2; i++ {
		if err := a.seedLiteApps(dir); err != nil {
			t.Fatal(err)
		}
		if len(appCatalog()) != 2 || appHash("news") == "" || appHash("ordering") == "" {
			t.Fatal("missing bundled app")
		}
	}
}
