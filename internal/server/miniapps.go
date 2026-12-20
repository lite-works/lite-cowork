package server

import (
	"encoding/base64"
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

func (a *App) miniappsRoot() string         { return appsRoot() }
func (a *App) miniappRoot(id string) string { return filepath.Join(a.miniappsRoot(), id) }

func validMiniappID(id string) bool { return miniappIDPattern.MatchString(id) }

func (a *App) miniappHTTP(w http.ResponseWriter, r *http.Request) error {
	if !pairing.IsLocal(r) {
		http.Error(w, "local access required", http.StatusForbidden)
		return nil
	}
	if r.URL.Path == "/api/miniapps/inspect" && r.Method == "POST" {
		return a.installMiniapp(w, r)
	}
	if r.Method == "GET" && strings.HasPrefix(r.URL.Path, "/api/miniapps/icon/") {
		id := strings.TrimPrefix(r.URL.Path, "/api/miniapps/icon/")
		if !validMiniappID(id) {
			http.NotFound(w, r)
			return nil
		}
		b, e := os.ReadFile(filepath.Join(a.miniappRoot(id), ".icon.png"))
		if e != nil || len(b) > 512<<10 {
			http.NotFound(w, r)
			return nil
		}
		w.Header().Set("Content-Type", "image/png")
		w.Write(b)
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
		return a.removeMiniapp(w, r, id)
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
		return errors.New("upload a signed .liteapp package as application/octet-stream")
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
	if r.URL.Path == "/api/miniapps/inspect" {
		m, files, err := miniapp.Verify(data)
		respond(w, previewManifest(m, files), err)
		return nil
	}
	manifest, err := a.installPackage(data)
	respond(w, manifest, err)
	return nil
}

func (a *App) installPackage(data []byte) (miniapp.Manifest, error) {
	return a.stagePackage(data, true)
}

func (a *App) stagePackage(data []byte, replace bool) (miniapp.Manifest, error) {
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
	manifest, files, err := miniapp.Verify(data)
	if err == nil {
		err = os.WriteFile(filepath.Join(temp, "package.liteapp"), data, 0600)
	}
	if err != nil {
		return zero, err
	}
	if manifest.Icon != "" {
		icon, e := miniapp.IconPNG(manifest, files)
		if e != nil {
			return zero, e
		}
		if e = os.WriteFile(filepath.Join(temp, ".icon.png"), icon, 0600); e != nil {
			return zero, e
		}
	}
	encoded, err := json.Marshal(manifest)
	if err != nil {
		return zero, err
	}
	if err = os.WriteFile(filepath.Join(temp, ".lile-manifest.json"), encoded, 0600); err != nil {
		return zero, err
	}
	if replace {
		err = replaceMiniappDir(base, temp, manifest.ID)
	} else {
		// Never replace a package that another host installed during startup.
		err = os.Rename(temp, filepath.Join(base, manifest.ID))
	}
	if err != nil {
		return zero, err
	}
	a.stopSessions(manifest.ID)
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

func (a *App) removeMiniapp(w http.ResponseWriter, r *http.Request, id string) error {
	a.miniappsMu.Lock()
	a.stopSessions(id)
	defer a.miniappsMu.Unlock()
	root := a.miniappRoot(id)
	manifest, err := readInstalledManifest(root)
	if err != nil || manifest.ID != id {
		http.NotFound(w, r)
		return nil
	}
	if err = os.RemoveAll(root); err != nil {
		return err
	}
	respond(w, object{"ok": true}, nil)
	return nil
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

func previewManifest(m miniapp.Manifest, files map[string][]byte) miniapp.Manifest {
	if m.Icon != "" {
		m.Icon = "data:image/png;base64," + base64.StdEncoding.EncodeToString(files["dist/"+m.Icon])
	}
	return m
}
