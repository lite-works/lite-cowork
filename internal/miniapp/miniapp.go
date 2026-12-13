// Package miniapp implements signed, offline mini app packages.
package miniapp

import (
	"archive/zip"
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"
)

// PublicKeyHex is the Ed25519 package verification key. Release builds set it
// with -ldflags "-X lile/internal/miniapp.PublicKeyHex=<hex public key>".
var PublicKeyHex string

const (
	MaxArchiveSize  = 96 << 20
	MaxExpandedSize = 200 << 20
	manifestName    = "manifest.json"
	signatureName   = "signature.ed25519"
)

var (
	idPattern      = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)
	versionPattern = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)
)

// Manifest describes an installable mini app. Localized strings use en and
// zh keys; English name is mandatory for catalog display and fallback.
type Manifest struct {
	ID           string            `json:"id"`
	Version      string            `json:"version"`
	Name         map[string]string `json:"name"`
	Description  map[string]string `json:"description"`
	Permissions  []string          `json:"permissions,omitempty"`
	AllowedHosts []string          `json:"allowedHosts,omitempty"`
}

var validPermissions = map[string]bool{"storage": true, "request": true, "ai": true, "documents": true, "clipboard": true, "openExternal": true}

type archiveEntry struct {
	name string
	data []byte
}

// Pack builds a signed zip from root. The root manifest.json is deliberately
// ignored; the supplied manifest is the only manifest included in the package.
func Pack(root string, manifest Manifest, key ed25519.PrivateKey) ([]byte, error) {
	if len(key) != ed25519.PrivateKeySize {
		return nil, errors.New("invalid Ed25519 private key")
	}
	if err := validateManifest(manifest); err != nil {
		return nil, err
	}
	entries, err := packageEntries(root, manifest, false)
	if err != nil {
		return nil, err
	}
	digest := packageDigest(entries)
	sig := ed25519.Sign(key, digest[:])

	var out bytes.Buffer
	z := zip.NewWriter(&out)
	for _, e := range entries {
		h := &zip.FileHeader{Name: e.name, Method: zip.Deflate}
		h.SetMode(0o644)
		w, err := z.CreateHeader(h)
		if err != nil {
			return nil, err
		}
		if _, err := w.Write(e.data); err != nil {
			return nil, err
		}
	}
	h := &zip.FileHeader{Name: signatureName, Method: zip.Store}
	h.SetMode(0o644)
	w, err := z.CreateHeader(h)
	if err != nil {
		return nil, err
	}
	if _, err = w.Write(sig); err != nil {
		return nil, err
	}
	if err = z.Close(); err != nil {
		return nil, err
	}
	if out.Len() > MaxArchiveSize {
		return nil, fmt.Errorf("package archive exceeds size limit of %d bytes", MaxArchiveSize)
	}
	return out.Bytes(), nil
}

// Use the exact same paths, bounds, manifest serialization and sort order
// when reconstructing a previously installed package for signature checks.
func packageEntries(root string, manifest Manifest, installed bool) ([]archiveEntry, error) {
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	rootInfo, err := os.Lstat(rootAbs)
	if err != nil {
		return nil, err
	}
	if !rootInfo.IsDir() || rootInfo.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("package root must be a real directory")
	}
	manifestData, err := json.Marshal(manifest)
	if err != nil {
		return nil, fmt.Errorf("encode manifest: %w", err)
	}
	entries := []archiveEntry{{name: manifestName, data: manifestData}}
	seen := map[string]struct{}{manifestName: {}, signatureName: {}}
	var expanded int64 = int64(len(manifestData))
	err = filepath.WalkDir(rootAbs, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if path == rootAbs {
			return nil
		}
		rel, err := filepath.Rel(rootAbs, path)
		if err != nil {
			return err
		}
		name := filepath.ToSlash(rel)
		if d.Type()&os.ModeSymlink != 0 {
			return fmt.Errorf("symbolic links are not allowed: %s", name)
		}
		if d.IsDir() {
			return nil
		}
		if !d.Type().IsRegular() {
			return fmt.Errorf("non-regular package file: %s", name)
		}
		if installed && (name == manifestName || name == ".lile-manifest.json") {
			info, err := d.Info()
			if err != nil || info.Size() != int64(len(manifestData)) {
				return errors.New("installed manifest size mismatch")
			}
			content, err := os.ReadFile(path)
			if err != nil || !bytes.Equal(content, manifestData) {
				return errors.New("installed manifest content mismatch")
			}
			return nil
		}
		if !installed && (name == manifestName || name == signatureName) {
			return nil
		}
		if err := validatePackagePath(manifest.ID, manifest.Version, name); err != nil {
			return err
		}
		if err := registerName(seen, name); err != nil {
			return err
		}
		info, err := os.Stat(path)
		if err != nil {
			return err
		}
		if info.Size() < 0 || expanded+info.Size() > MaxExpandedSize {
			return fmt.Errorf("package exceeds expanded size limit of %d bytes", MaxExpandedSize)
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		expanded += int64(len(b))
		if expanded > MaxExpandedSize {
			return fmt.Errorf("package exceeds expanded size limit of %d bytes", MaxExpandedSize)
		}
		entries = append(entries, archiveEntry{name: name, data: b})
		return nil
	})
	if err != nil {
		return nil, err
	}
	if err := validateOrderingRuntimeFiles(manifest.ID, manifest.Version, entries); err != nil {
		return nil, err
	}
	if len(entries) < 2 {
		return nil, errors.New("package must include at least one app file")
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].name < entries[j].name })
	return entries, nil
}

// Extract verifies the trusted Ed25519 signature before creating any files.
// dest must be a new directory or an existing empty directory.
func Extract(data []byte, dest string) (Manifest, error) {
	var zero Manifest
	if len(data) > MaxArchiveSize {
		return zero, fmt.Errorf("package archive exceeds size limit of %d bytes", MaxArchiveSize)
	}
	pubBytes, err := hex.DecodeString(strings.TrimSpace(PublicKeyHex))
	if err != nil || len(pubBytes) != ed25519.PublicKeySize {
		return zero, errors.New("trusted mini app public key is not configured")
	}
	reader, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return zero, fmt.Errorf("read package archive: %w", err)
	}
	entries := make([]archiveEntry, 0, len(reader.File))
	seen := make(map[string]struct{}, len(reader.File))
	var signature []byte
	var expanded uint64
	var manifest Manifest
	haveManifest := false
	for _, f := range reader.File {
		name := f.Name
		if err := validateArchiveName(name, f.FileInfo().IsDir()); err != nil {
			return zero, err
		}
		if f.FileInfo().Mode()&os.ModeSymlink != 0 || (!f.FileInfo().IsDir() && !f.Mode().IsRegular()) {
			return zero, fmt.Errorf("links and special files are not allowed: %s", name)
		}
		if err := registerName(seen, name); err != nil {
			return zero, err
		}
		if f.FileInfo().IsDir() {
			continue
		}
		if f.UncompressedSize64 > MaxExpandedSize || expanded+f.UncompressedSize64 > MaxExpandedSize {
			return zero, fmt.Errorf("package exceeds expanded size limit of %d bytes", MaxExpandedSize)
		}
		if f.UncompressedSize64 > uint64(MaxExpandedSize) {
			return zero, errors.New("package member exceeds size limit")
		}
		r, err := f.Open()
		if err != nil {
			return zero, fmt.Errorf("open package member %s: %w", name, err)
		}
		b, readErr := io.ReadAll(io.LimitReader(r, int64(MaxExpandedSize)+1))
		closeErr := r.Close()
		if readErr != nil {
			return zero, fmt.Errorf("read package member %s: %w", name, readErr)
		}
		if closeErr != nil {
			return zero, closeErr
		}
		if uint64(len(b)) != f.UncompressedSize64 {
			return zero, fmt.Errorf("invalid size for package member %s", name)
		}
		expanded += uint64(len(b))
		if name == signatureName {
			signature = b
			continue
		}
		if name == manifestName {
			if err := decodeManifest(b, &manifest); err != nil {
				return zero, err
			}
			haveManifest = true
		}
		entries = append(entries, archiveEntry{name: name, data: b})
	}
	if !haveManifest || len(signature) != ed25519.SignatureSize {
		return zero, errors.New("package is missing manifest or valid signature")
	}
	if err := validateManifest(manifest); err != nil {
		return zero, err
	}
	for _, e := range entries {
		if e.name != manifestName {
			if err := validatePackagePath(manifest.ID, manifest.Version, e.name); err != nil {
				return zero, err
			}
		}
	}
	if err := validateOrderingRuntimeFiles(manifest.ID, manifest.Version, entries); err != nil {
		return zero, err
	}
	if len(entries) < 2 {
		return zero, errors.New("package must include at least one app file")
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].name < entries[j].name })
	digest := packageDigest(entries)
	if !ed25519.Verify(ed25519.PublicKey(pubBytes), digest[:], signature) {
		return zero, errors.New("mini app package signature verification failed")
	}

	// Validate the destination only after authenticating the complete package.
	created := false
	if _, err := os.Lstat(dest); errors.Is(err, os.ErrNotExist) {
		if err := os.Mkdir(dest, 0o700); err != nil {
			return zero, fmt.Errorf("create extraction directory: %w", err)
		}
		created = true
	} else if err != nil {
		return zero, err
	} else {
		info, err := os.Lstat(dest)
		if err != nil {
			return zero, err
		}
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return zero, errors.New("extraction destination must be a real directory")
		}
		children, err := os.ReadDir(dest)
		if err != nil {
			return zero, err
		}
		if len(children) != 0 {
			return zero, errors.New("extraction destination must be empty")
		}
	}
	cleanup := func() {
		if created {
			_ = os.RemoveAll(dest)
		} else {
			_ = clearDirectory(dest)
		}
	}
	for _, e := range entries {
		path := filepath.Join(dest, filepath.FromSlash(e.name))
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			cleanup()
			return zero, err
		}
		f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			cleanup()
			return zero, err
		}
		_, writeErr := f.Write(e.data)
		closeErr := f.Close()
		if writeErr != nil || closeErr != nil {
			cleanup()
			if writeErr != nil {
				return zero, writeErr
			}
			return zero, closeErr
		}
	}
	return manifest, nil
}

func decodeManifest(data []byte, m *Manifest) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(m); err != nil {
		return fmt.Errorf("invalid manifest: %w", err)
	}
	if dec.Decode(new(any)) != io.EOF {
		return errors.New("invalid manifest: trailing data")
	}
	return nil
}

func validateManifest(m Manifest) error {
	if !idPattern.MatchString(m.ID) {
		return errors.New("manifest id must contain lowercase letters, digits, and single hyphen separators")
	}
	if !versionPattern.MatchString(m.Version) {
		return errors.New("manifest version must be semver x.y.z")
	}
	if !utf8.ValidString(m.Name["en"]) || strings.TrimSpace(m.Name["en"]) == "" {
		return errors.New("manifest must include a non-empty English name")
	}
	for _, fields := range []map[string]string{m.Name, m.Description} {
		for lang, value := range fields {
			if lang != "en" && lang != "zh" {
				return fmt.Errorf("unsupported localization key %q; use en or zh", lang)
			}
			if !utf8.ValidString(value) {
				return errors.New("manifest strings must be valid UTF-8")
			}
		}
	}
	seenPermissions := map[string]bool{}
	for _, permission := range m.Permissions {
		if !validPermissions[permission] || seenPermissions[permission] {
			return fmt.Errorf("invalid or duplicate mini app permission %q", permission)
		}
		seenPermissions[permission] = true
	}
	seenHosts := map[string]bool{}
	for _, host := range m.AllowedHosts {
		if !validDNSHost(host) || seenHosts[host] {
			return fmt.Errorf("invalid or duplicate allowed host %q", host)
		}
		seenHosts[host] = true
	}
	if len(m.AllowedHosts) > 0 && !seenPermissions["request"] {
		return errors.New("allowedHosts requires the request permission")
	}
	return nil
}

// ValidateManifest checks the same schema and capability declarations used by
// the package signer and verifier. It is also used when loading installed metadata.
func ValidateManifest(m Manifest) error { return validateManifest(m) }

func validDNSHost(host string) bool {
	if host == "" || len(host) > 253 || !strings.Contains(host, ".") || strings.ToLower(host) != host || strings.HasSuffix(host, ".") || net.ParseIP(host) != nil {
		return false
	}
	for _, label := range strings.Split(host, ".") {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for _, r := range label {
			if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '-') {
				return false
			}
		}
	}
	return true
}

func validateArchiveName(name string, isDir bool) error {
	if !utf8.ValidString(name) || name == "" || strings.Contains(name, `\`) || strings.Contains(name, ":") || strings.HasPrefix(name, "/") {
		return fmt.Errorf("unsafe package path %q", name)
	}
	if isDir {
		if !strings.HasSuffix(name, "/") {
			return fmt.Errorf("invalid directory entry %q", name)
		}
		name = strings.TrimSuffix(name, "/")
	} else if strings.HasSuffix(name, "/") {
		return fmt.Errorf("invalid file entry %q", name)
	}
	if name == "" || filepath.IsAbs(name) || pathHasBadSegment(name) {
		return fmt.Errorf("unsafe package path %q", name)
	}
	return nil
}

func pathHasBadSegment(name string) bool {
	for _, part := range strings.Split(name, "/") {
		if part == "" || part == "." || part == ".." || strings.TrimRight(part, " .") != part {
			return true
		}
		for _, r := range part {
			if unicode.IsControl(r) || strings.ContainsRune(`<>:"|?*`, r) {
				return true
			}
		}
		base := strings.ToUpper(strings.SplitN(part, ".", 2)[0])
		switch base {
		case "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9":
			return true
		}
	}
	return false
}

func validatePackagePath(id, version, name string) error {
	if err := validateArchiveName(name, false); err != nil {
		return err
	}
	if strings.HasPrefix(name, "dist/") && len(name) > len("dist/") {
		return nil
	}
	if id == "ordering" {
		if version == "0.3.1" && (name == "runtime/node.exe" || name == "runtime/NODE-LICENSE.txt") {
			return nil
		}
		switch name {
		case "service.mjs", "pdf.worker.mjs":
			return nil
		}
		switch name {
		case "workers/Dockerfile", "workers/forecast.py", "workers/ocr.py", "workers/requirements.txt":
			return nil
		}
	}
	return fmt.Errorf("package file is outside the allowed app payload: %s", name)
}

func validateOrderingRuntimeFiles(id, version string, entries []archiveEntry) error {
	if id != "ordering" {
		return nil
	}
	haveNode, haveLicense := false, false
	for _, e := range entries {
		switch e.name {
		case "runtime/node.exe":
			haveNode = true
		case "runtime/NODE-LICENSE.txt":
			haveLicense = true
		}
	}
	if !haveNode && !haveLicense {
		return nil
	}
	if version != "0.3.1" {
		return errors.New("Ordering runtime files are only allowed in version 0.3.1 packages")
	}
	if !haveNode || !haveLicense {
		return errors.New("Ordering runtime package must include both runtime/node.exe and runtime/NODE-LICENSE.txt")
	}
	return nil
}

func registerName(seen map[string]struct{}, name string) error {
	key := strings.ToLower(strings.TrimSuffix(name, "/"))
	if _, ok := seen[key]; ok {
		return fmt.Errorf("duplicate package path: %s", name)
	}
	seen[key] = struct{}{}
	return nil
}

func packageDigest(entries []archiveEntry) [32]byte {
	h := sha256.New()
	_, _ = io.WriteString(h, "lile-miniapp-package-v1\x00")
	for _, e := range entries {
		_ = binary.Write(h, binary.BigEndian, uint64(len(e.name)))
		_, _ = io.WriteString(h, e.name)
		_ = binary.Write(h, binary.BigEndian, uint64(len(e.data)))
		_, _ = h.Write(e.data)
	}
	var out [32]byte
	copy(out[:], h.Sum(nil))
	return out
}

func clearDirectory(path string) error {
	children, err := os.ReadDir(path)
	if err != nil {
		return err
	}
	for _, child := range children {
		if err := os.RemoveAll(filepath.Join(path, child.Name())); err != nil {
			return err
		}
	}
	return nil
}
