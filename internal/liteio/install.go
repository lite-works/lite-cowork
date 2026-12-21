package liteio

import (
	"archive/zip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

const (
	// The archive is a local preview package. Its size is bounded so a
	// wrong path never fills the disk.
	maxArchive = 512 << 20
	// The extracted payload is bounded as well.
	maxPayload = 1 << 30
	maxFile    = 256 << 20
	maxEntries = 50000
)

func jsonUnmarshal(b []byte, v any) error { return json.Unmarshal(b, v) }

// readInstall reads the identity of one installed version.
func readInstall(path string) (install, bool) {
	var i install
	b, err := os.ReadFile(path)
	if err != nil || jsonUnmarshal(b, &i) != nil {
		return i, false
	}
	return i, true
}

func writeJSON(path string, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	return os.WriteFile(path, b, 0600)
}

// digestOf returns the sha256 of a file.
func digestOf(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err = io.Copy(h, io.LimitReader(f, maxArchive+1)); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// safeName rejects every archive name that would write outside the target.
func safeName(name string) (string, error) {
	name = strings.ReplaceAll(name, "\\", "/")
	name = strings.TrimPrefix(name, "./")
	if name == "" {
		return "", errors.New("the archive holds an empty name")
	}
	if strings.HasPrefix(name, "/") || strings.Contains(name, ":") {
		return "", fmt.Errorf("the archive holds an absolute path: %s", name)
	}
	parts := strings.Split(name, "/")
	for _, p := range parts {
		if p == ".." || p == "" {
			return "", fmt.Errorf("the archive holds an unsafe path: %s", name)
		}
	}
	return filepath.Join(parts...), nil
}

// extract unpacks an archive into a fresh folder. Only regular files and
// folders are written, so a link never leaves the target.
func extract(archive, target string) error {
	r, err := zip.OpenReader(archive)
	if err != nil {
		return err
	}
	defer r.Close()
	if len(r.File) > maxEntries {
		return errors.New("the archive holds too many entries")
	}
	if err = os.MkdirAll(target, 0700); err != nil {
		return err
	}
	var total int64
	for _, f := range r.File {
		rel, err := safeName(f.Name)
		if err != nil {
			return err
		}
		dest := filepath.Join(target, rel)
		if !strings.HasPrefix(dest, target+string(os.PathSeparator)) {
			return fmt.Errorf("the archive holds an unsafe path: %s", f.Name)
		}
		mode := f.Mode()
		if mode&os.ModeSymlink != 0 {
			return fmt.Errorf("the archive holds a link: %s", f.Name)
		}
		if f.FileInfo().IsDir() {
			if err = os.MkdirAll(dest, 0700); err != nil {
				return err
			}
			continue
		}
		if !mode.IsRegular() {
			return fmt.Errorf("the archive holds an unsupported entry: %s", f.Name)
		}
		if f.UncompressedSize64 > maxFile {
			return fmt.Errorf("the archive holds a large file: %s", f.Name)
		}
		if total+int64(f.UncompressedSize64) > maxPayload {
			return errors.New("the archive expands beyond the size limit")
		}
		total += int64(f.UncompressedSize64)
		if err = os.MkdirAll(filepath.Dir(dest), 0700); err != nil {
			return err
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		out, err := os.OpenFile(dest, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			rc.Close()
			return err
		}
		_, err = io.Copy(out, io.LimitReader(rc, maxFile+1))
		rc.Close()
		if err == nil {
			err = out.Close()
		} else {
			out.Close()
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// payloadHashes reads the hash list of the package.
func payloadHashes(root string) (map[string]string, error) {
	sums := filepath.Join(root, "security", "SHA256SUMS.txt")
	b, err := os.ReadFile(sums)
	if err != nil {
		return nil, errors.New("the package holds no hash list")
	}
	list := map[string]string{}
	for _, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, "  ", 2)
		if len(parts) != 2 {
			return nil, errors.New("the package hash list is malformed")
		}
		name := strings.ReplaceAll(strings.TrimSpace(parts[1]), "\\", "/")
		if _, err := safeName(name); err != nil {
			return nil, err
		}
		list[name] = strings.ToLower(strings.TrimSpace(parts[0]))
	}
	if len(list) == 0 {
		return nil, errors.New("the package hash list is empty")
	}
	return list, nil
}

// verifyPayload checks every listed file and refuses a file that the package
// did not declare.
func verifyPayload(root string) error {
	list, err := payloadHashes(root)
	if err != nil {
		return err
	}
	for name, want := range list {
		path := filepath.Join(root, filepath.FromSlash(name))
		if !fileExists(path) {
			return fmt.Errorf("the package is missing %s", name)
		}
		got, err := digestOf(path)
		if err != nil {
			return err
		}
		if got != want {
			return fmt.Errorf("the package file %s does not match its hash", name)
		}
	}
	extra := []string{}
	err = filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if rel == "security/SHA256SUMS.txt" {
			return nil
		}
		if _, ok := list[rel]; !ok {
			extra = append(extra, rel)
		}
		return nil
	})
	if err != nil {
		return err
	}
	if len(extra) > 0 {
		sort.Strings(extra)
		return fmt.Errorf("the package holds undeclared files: %s", strings.Join(extra, ", "))
	}
	return nil
}

// packageRoot finds the folder that holds the payload of the archive.
func packageRoot(stage string) (string, error) {
	entries, err := os.ReadDir(stage)
	if err != nil {
		return "", err
	}
	if len(entries) == 1 && entries[0].IsDir() {
		return filepath.Join(stage, entries[0].Name()), nil
	}
	return stage, nil
}

// manifest is the identity of the package.
type manifest struct {
	Version      string `json:"version"`
	CandidateSHA string `json:"candidate_sha"`
}

// Install unpacks a reviewed local preview package. The archive must be a
// local file the user selected and the digest must match the pinned value.
func (m *Manager) Install(path, sha string) (Status, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.revokeLocked()
	if !filepath.IsAbs(strings.TrimSpace(path)) || strings.HasPrefix(strings.TrimSpace(path), `\\`) {
		return m.statusLocked(), errors.New("choose an absolute local archive")
	}
	abs, err := filepath.Abs(strings.TrimSpace(path))
	if err != nil {
		return m.statusLocked(), errors.New("choose a local preview archive")
	}
	if !filepath.IsAbs(abs) {
		return m.statusLocked(), errors.New("choose an absolute local preview archive")
	}
	sha = strings.ToLower(strings.TrimSpace(sha))
	if len(sha) != 64 {
		return m.statusLocked(), errors.New("enter the sha256 digest of the archive")
	}
	if _, err = hex.DecodeString(sha); err != nil {
		return m.statusLocked(), errors.New("the sha256 digest is malformed")
	}
	info, err := os.Stat(abs)
	if err != nil || !info.Mode().IsRegular() {
		return m.statusLocked(), errors.New("the preview archive was not found")
	}
	if info.Size() > maxArchive {
		return m.statusLocked(), errors.New("the preview archive is too large")
	}
	got, err := digestOf(abs)
	if err != nil {
		return m.statusLocked(), err
	}
	if got != sha {
		return m.statusLocked(), errors.New("the archive does not match the pinned digest")
	}
	if cur, ok := m.loadInstall(); ok && cur.SHA256 == sha && cur.Version != "" {
		s := m.statusLocked()
		s.Issue = "Lite IO is already installed. Use Repair to restore the files."
		return s, nil
	}
	if err = os.MkdirAll(m.dir, 0700); err != nil {
		return m.statusLocked(), err
	}
	stage, err := os.MkdirTemp(m.dir, "stage-")
	if err != nil {
		return m.statusLocked(), err
	}
	defer os.RemoveAll(stage)
	if err = extract(abs, stage); err != nil {
		return m.statusLocked(), fmt.Errorf("the archive cannot be unpacked: %w", err)
	}
	root, err := packageRoot(stage)
	if err != nil {
		return m.statusLocked(), err
	}
	if err = verifyPayload(root); err != nil {
		return m.statusLocked(), fmt.Errorf("the package cannot be verified: %w", err)
	}
	// The package must hold the program of the capability.
	found := false
	for _, name := range []string{"bin/lite-io.exe", "bin/lite-io"} {
		if fileExists(filepath.Join(root, filepath.FromSlash(name))) {
			found = true
			break
		}
	}
	if !found {
		return m.statusLocked(), errors.New("the package holds no Lite IO program")
	}
	var man manifest
	b, err := os.ReadFile(filepath.Join(root, "PACKAGE-MANIFEST.json"))
	if err != nil {
		return m.statusLocked(), errors.New("the package holds no manifest")
	}
	if err = jsonUnmarshal(b, &man); err != nil || man.Version == "" {
		return m.statusLocked(), errors.New("the package manifest is malformed")
	}
	if strings.ContainsAny(man.Version, `/\:`) {
		return m.statusLocked(), errors.New("the package version is malformed")
	}
	short := sha[:12]
	folder := filepath.Join(m.dir, "versions", man.Version+"+"+short)
	if err = os.MkdirAll(folder, 0700); err != nil {
		return m.statusLocked(), err
	}
	if err = copyTree(root, folder); err != nil {
		return m.statusLocked(), err
	}
	// The archive is kept beside the payload, so a repair never needs a
	// second download and never trusts an unpinned file.
	if err = copyFile(abs, filepath.Join(folder, "package.zip")); err != nil {
		return m.statusLocked(), err
	}
	if err = writeJSON(filepath.Join(folder, "install-state.json"),
		install{Version: man.Version, SHA256: sha, Path: folder}); err != nil {
		return m.statusLocked(), err
	}
	cur, _ := m.loadInstall()
	previous := cur.Path
	if cur.Path == folder {
		previous = cur.Previous
	}
	if err = m.saveInstall(install{Version: man.Version, SHA256: sha,
		Path: folder, Previous: previous, InstalledAt: now()}); err != nil {
		return m.statusLocked(), err
	}
	s := m.statusLocked()
	s.Issue = ""
	return s, nil
}

// Repair restores the active version from the pinned archive. A failed
// repair keeps the previous pointer usable.
func (m *Manager) Repair() (Status, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.revokeLocked()
	cur, ok := m.loadInstall()
	if !ok {
		return m.statusLocked(), errors.New("Lite IO is not installed")
	}
	archive := filepath.Join(cur.Path, "package.zip")
	if !fileExists(archive) {
		return m.statusLocked(), errors.New("the pinned archive is missing. Install the package again.")
	}
	digest, err := digestOf(archive)
	if err != nil {
		return m.statusLocked(), err
	}
	if digest != cur.SHA256 {
		return m.statusLocked(), errors.New("the pinned archive does not match its digest")
	}
	if err = os.MkdirAll(m.dir, 0700); err != nil {
		return m.statusLocked(), err
	}
	stage, err := os.MkdirTemp(m.dir, "repair-")
	if err != nil {
		return m.statusLocked(), err
	}
	defer os.RemoveAll(stage)
	if err = extract(archive, stage); err != nil {
		return m.statusLocked(), err
	}
	root, err := packageRoot(stage)
	if err != nil {
		return m.statusLocked(), err
	}
	if err = verifyPayload(root); err != nil {
		return m.statusLocked(), err
	}
	folder, err := os.MkdirTemp(filepath.Join(m.dir, "versions"), "repair-")
	if err != nil {
		return m.statusLocked(), err
	}
	if err = os.MkdirAll(folder, 0700); err != nil {
		return m.statusLocked(), err
	}
	if err = copyTree(root, folder); err != nil {
		return m.statusLocked(), err
	}
	if err = copyFile(archive, filepath.Join(folder, "package.zip")); err != nil {
		return m.statusLocked(), err
	}
	if err = writeJSON(filepath.Join(folder, "install-state.json"),
		install{Version: cur.Version, SHA256: cur.SHA256, Path: folder}); err != nil {
		return m.statusLocked(), err
	}
	previous := cur.Previous
	if previous == folder {
		previous = ""
	}
	if err = m.saveInstall(install{Version: cur.Version, SHA256: cur.SHA256,
		Path: folder, Previous: previous, InstalledAt: now()}); err != nil {
		return m.statusLocked(), err
	}
	s := m.statusLocked()
	s.Issue = ""
	return s, nil
}

// Rollback activates the retained previous version.
func (m *Manager) Rollback() (Status, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.revokeLocked()
	cur, ok := m.loadInstall()
	if !ok {
		return m.statusLocked(), errors.New("Lite IO is not installed")
	}
	if filepath.Dir(cur.Previous) != filepath.Join(m.dir, "versions") || !dirExists(cur.Previous) {
		return m.statusLocked(), errors.New("there is no previous version to restore")
	}
	previous := cur.Previous
	restored := install{Version: cur.Version, SHA256: cur.SHA256,
		Path: previous, InstalledAt: cur.InstalledAt}
	if state, ok := readInstall(filepath.Join(previous, "install-state.json")); ok {
		restored.Version = state.Version
		restored.SHA256 = state.SHA256
	}
	if err := m.saveInstall(restored); err != nil {
		return m.statusLocked(), err
	}
	s := m.statusLocked()
	s.Issue = ""
	return s, nil
}

// Uninstall removes the files the host owns. Nothing else is touched.
func (m *Manager) Uninstall() (Status, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.revokeLocked()
	cur, ok := m.loadInstall()
	if ok {
		for _, folder := range ownedFolders(m.dir, cur) {
			if err := os.RemoveAll(folder); err != nil {
				return m.statusLocked(), err
			}
		}
	}
	// The version folder is empty now, so the host removes it as well.
	_ = os.Remove(filepath.Join(m.dir, "versions"))
	if err := os.Remove(m.currentPath()); err != nil && !os.IsNotExist(err) {
		return m.statusLocked(), err
	}
	if err := os.Remove(m.configPath()); err != nil && !os.IsNotExist(err) {
		return m.statusLocked(), err
	}
	s := m.statusLocked()
	s.Issue = ""
	return s, nil
}

// ownedFolders lists the version folders the host created.
func ownedFolders(root string, cur install) []string {
	list := []string{}
	versions := filepath.Join(root, "versions")
	entries, err := os.ReadDir(versions)
	if err != nil {
		return list
	}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		folder := filepath.Join(versions, e.Name())
		if state, ok := readInstall(filepath.Join(folder, "install-state.json")); ok && state.Path == folder {
			list = append(list, folder)
		}
	}
	return list
}

// copyTree copies the verified payload into the version folder.
func copyTree(src, dst string) error {
	return filepath.Walk(src, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		if info.IsDir() {
			return os.MkdirAll(target, 0700)
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("the package holds an unsupported file: %s", rel)
		}
		return copyFile(path, target)
	})
}

// copyFile copies one file and keeps it private.
func copyFile(src, dst string) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0700); err != nil {
		return err
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	if _, err = io.Copy(out, io.LimitReader(in, maxFile+1)); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}
