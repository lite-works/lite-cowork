package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"lile/internal/miniapp"
	"lile/internal/pairing"
)

const maxMiniappUpload = 96 << 20

var miniappIDPattern = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)
var legacyOrdering = regexp.MustCompile(`^0\.[012]\.`)

func (a *App) miniappsRoot() string         { return filepath.Join(a.dir, "miniapps") }
func (a *App) miniappRoot(id string) string { return filepath.Join(a.miniappsRoot(), id) }

func validMiniappID(id string) bool { return miniappIDPattern.MatchString(id) }

func (a *App) miniappHTTP(w http.ResponseWriter, r *http.Request) error {
	if !pairing.IsLocal(r) {
		http.Error(w, "local access required", http.StatusForbidden)
		return nil
	}
	switch r.URL.Path {
	case "/api/miniapps":
		switch r.Method {
		case http.MethodGet:
			apps, err := a.listMiniapps()
			respond(w, object{"apps": apps}, err)
			return nil
		case http.MethodPost:
			return a.installMiniapp(w, r)
		default:
			w.Header().Set("Allow", "GET, POST")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return nil
		}
	default:
		id := strings.TrimPrefix(r.URL.Path, "/api/miniapps/")
		if r.Method != http.MethodDelete || id == "" || strings.Contains(id, "/") || !validMiniappID(id) {
			http.NotFound(w, r)
			return nil
		}
		return a.removeMiniapp(w, id)
	}
}

func (a *App) listMiniapps() ([]miniapp.Manifest, error) {
	a.miniappsMu.Lock()
	defer a.miniappsMu.Unlock()
	apps := []miniapp.Manifest{}
	root := a.miniappsRoot()
	entries, err := os.ReadDir(root)
	if errors.Is(err, os.ErrNotExist) {
		return apps, nil
	}
	if err != nil {
		return nil, err
	}
	for _, entry := range entries {
		if !entry.IsDir() || !validMiniappID(entry.Name()) {
			continue
		}
		manifest, err := readInstalledManifest(filepath.Join(root, entry.Name()))
		if err != nil || manifest.ID != entry.Name() {
			continue
		}
		apps = append(apps, manifest)
	}
	return apps, nil
}

func readInstalledManifest(root string) (miniapp.Manifest, error) {
	var m miniapp.Manifest
	info, err := os.Lstat(root)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return m, errors.New("mini app directory is unavailable")
	}
	b, err := os.ReadFile(filepath.Join(root, ".lile-manifest.json"))
	if err != nil {
		return m, err
	}
	err = json.Unmarshal(b, &m)
	if err == nil {
		err = miniapp.ValidateManifest(m)
	}
	return m, err
}

func (a *App) installMiniapp(w http.ResponseWriter, r *http.Request) error {
	if r.Header.Get("Content-Type") != "application/octet-stream" {
		return errors.New("upload a signed .lileapp package as application/octet-stream")
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxMiniappUpload)
	data, err := io.ReadAll(r.Body)
	if err != nil {
		return err
	}
	if len(data) == 0 || len(data) > maxMiniappUpload {
		return errors.New("package must be between 1 byte and 96 MiB")
	}

	a.miniappsMu.Lock()
	defer a.miniappsMu.Unlock()
	manifest, err := a.installPackage(data, false)
	respond(w, manifest, err)
	return nil
}

// Run once, before the server starts accepting requests. Old installations
// kept all signed content but discarded the detached signature during extraction.
func (a *App) upgradeOrdering(compatDir string) error {
	root := a.miniappRoot("ordering")
	m, err := readInstalledManifest(root)
	if err != nil || m.ID != "ordering" || m.Version != "0.3.0" {
		return nil
	}
	if err := miniapp.VerifyLegacyOrdering(root); err != nil {
		return err
	}
	path := filepath.Join(compatDir, "Ordering.lileapp")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxMiniappUpload {
		return errors.New("missing or invalid Ordering compatibility update")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	_, err = a.installPackage(data, true)
	return err
}

// The caller holds miniappsMu or is running during single-threaded startup.
func (a *App) installPackage(data []byte, compatibilityUpdate bool) (miniapp.Manifest, error) {
	var zero miniapp.Manifest
	base := a.miniappsRoot()
	if err := os.MkdirAll(base, 0700); err != nil {
		return zero, err
	}
	baseInfo, err := os.Lstat(base)
	if err != nil || !baseInfo.IsDir() || baseInfo.Mode()&os.ModeSymlink != 0 {
		return zero, errors.New("mini app storage directory is unsafe")
	}
	temp, err := os.MkdirTemp(base, ".install-")
	if err != nil {
		return zero, err
	}
	defer os.RemoveAll(temp)
	manifest, err := miniapp.Extract(data, temp)
	if err != nil {
		return zero, err
	}
	if compatibilityUpdate && (manifest.ID != "ordering" || manifest.Version != "0.3.1") {
		return zero, errors.New("unexpected Ordering compatibility update")
	}
	if manifest.ID == "ordering" {
		node, err := a.ordering.runtime.resolve(temp)
		if err != nil {
			return zero, err
		}
		if compatibilityUpdate && filepath.Dir(node) != a.ordering.runtime.legacyDir {
			return zero, errors.New("the compatibility update must use the retained runtime")
		}
	}
	encoded, err := json.Marshal(manifest)
	if err != nil {
		return zero, err
	}
	if err = os.WriteFile(filepath.Join(temp, ".lile-manifest.json"), encoded, 0600); err != nil {
		return zero, err
	}
	if manifest.ID == "ordering" {
		a.ordering.close()
	}
	if err = replaceMiniappDir(base, temp, manifest.ID); err != nil {
		return zero, err
	}
	return manifest, nil
}

func replaceMiniappDir(base, staged, id string) error {
	if !validMiniappID(id) {
		return errors.New("invalid mini app id")
	}
	dest := filepath.Join(base, id)
	old, err := os.Lstat(dest)
	hadOld := err == nil
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err == nil && (!old.IsDir() || old.Mode()&os.ModeSymlink != 0) {
		return errors.New("existing mini app directory is unsafe")
	}
	if hadOld {
		installed, manifestErr := readInstalledManifest(dest)
		if manifestErr != nil || installed.ID != id {
			return errors.New("refusing to replace a directory not owned by an installed mini app")
		}
	}
	backup, err := os.MkdirTemp(base, ".replace-"+id+"-")
	if err != nil {
		return err
	}
	if err = os.Remove(backup); err != nil {
		return err
	}
	if hadOld {
		if err = os.Rename(dest, backup); err != nil {
			return err
		}
	}
	if err = os.Rename(staged, dest); err != nil {
		if hadOld {
			if restoreErr := os.Rename(backup, dest); restoreErr != nil {
				return errors.Join(err, fmt.Errorf("restore previous mini app: %w", restoreErr))
			}
		}
		return err
	}
	if hadOld {
		_ = os.RemoveAll(backup)
	}
	return nil
}

func (a *App) removeMiniapp(w http.ResponseWriter, id string) error {
	a.miniappsMu.Lock()
	defer a.miniappsMu.Unlock()
	root := a.miniappRoot(id)
	manifest, err := readInstalledManifest(root)
	if err != nil || manifest.ID != id {
		http.NotFound(w, nil)
		return nil
	}
	if id == "ordering" {
		a.ordering.close()
	}
	if err = os.RemoveAll(root); err != nil {
		return err
	}
	respond(w, object{"ok": true}, nil)
	return nil
}

func (a *App) miniappStatic(w http.ResponseWriter, r *http.Request, id, rest string) {
	if !pairing.IsLocal(r) || !validMiniappID(id) || !safeMiniappPath(rest) {
		http.NotFound(w, r)
		return
	}
	a.miniappsMu.Lock()
	root := a.miniappRoot(id)
	manifest, err := readInstalledManifest(root)
	a.miniappsMu.Unlock()
	if err != nil || manifest.ID != id || id == "ordering" && legacyOrdering.MatchString(manifest.Version) {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'self'")
	copy := r.Clone(r.Context())
	copy.URL.Path = rest
	http.FileServer(http.Dir(filepath.Join(root, "dist"))).ServeHTTP(w, copy)
}

func safeMiniappPath(path string) bool {
	if !strings.HasPrefix(path, "/") || strings.ContainsAny(path, `\:`) {
		return false
	}
	for _, segment := range strings.Split(path, "/") {
		if segment == "." || segment == ".." {
			return false
		}
	}
	return true
}
