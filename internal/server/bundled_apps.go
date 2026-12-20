package server

import (
	"errors"
	"os"
	"path/filepath"

	"lile/internal/miniapp"
)

// Only private installers opt in. Loose files beside a public build are ignored.
var bundledLiteApps string

func (a *App) seedLiteApps(dir string) error {
	a.miniappsMu.Lock()
	defer a.miniappsMu.Unlock()
	var failures []error
	for _, pkg := range miniapp.BundledPackages() {
		if err := a.seedLiteApp(dir, pkg); err != nil {
			failures = append(failures, err)
		}
	}
	return errors.Join(failures...)
}

func (a *App) seedLiteApp(dir string, pkg miniapp.BundledPackage) error {
	base := a.miniappsRoot()
	if !filepath.IsAbs(base) {
		return errors.New("missing local app data directory")
	}
	// Keep the marker outside the app so an explicit removal survives restart.
	marker := filepath.Join(base, ".seeded-"+pkg.ID)
	if _, err := os.Lstat(marker); !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if _, err := os.Lstat(a.miniappRoot(pkg.ID)); errors.Is(err, os.ErrNotExist) {
		data, err := pkg.Read(dir)
		if err != nil {
			return err
		}
		if _, err = a.stagePackage(data, false); err != nil {
			return err
		}
	} else if err != nil {
		return err
	}
	file, err := os.OpenFile(marker, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if errors.Is(err, os.ErrExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return file.Close()
}
