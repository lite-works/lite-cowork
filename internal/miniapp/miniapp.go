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
	"image/png"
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

// PublicKeyEnv names the environment variable that carries the same key for
// a host that was not built with one. An unconfigured host verifies no
// package at all.
const PublicKeyEnv = "LITEAPP_PUBLIC_KEY_HEX"

// TrustedKeyHex returns the configured publisher key. The release build
// injects the key with -ldflags and a local host may set the environment
// variable. Without either source no package can be verified.
func TrustedKeyHex() string {
	key := strings.TrimSpace(PublicKeyHex)
	if key == "" {
		key = strings.TrimSpace(os.Getenv(PublicKeyEnv))
	}
	if len(key) != ed25519.PublicKeySize*2 {
		return ""
	}
	return key
}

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
	Icon          string            `json:"icon,omitempty"`
	FormatVersion int               `json:"formatVersion,omitempty"`
	SDKVersion    string            `json:"sdkVersion,omitempty"`
	ID            string            `json:"id"`
	Version       string            `json:"version"`
	Name          map[string]string `json:"name"`
	Description   map[string]string `json:"description"`
	Permissions   []string          `json:"permissions,omitempty"`
	AllowedHosts  []string          `json:"allowedHosts,omitempty"`
	MCP           *MCPManifest      `json:"mcp,omitempty"`
}

type MCPManifest struct {
	Tools []MCPTool `json:"tools"`
}
type MCPTool struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	ReadOnly    bool            `json:"readOnly"`
	Resource    string          `json:"resource,omitempty"`
	Shape       string          `json:"shape,omitempty"`
	Risk        string          `json:"risk,omitempty"`
	Fields      []string        `json:"fields,omitempty"`
	InputSchema json.RawMessage `json:"inputSchema"`
}

var validPermissions = map[string]bool{"storage": true, "request": true, "ai": true, "base": true, "documents": true, "clipboard": true, "openExternal": true, "mcp": true}

type archiveEntry struct {
	name string
	data []byte
}

func IconPNG(m Manifest, files map[string][]byte) ([]byte, error) {
	if m.Icon == "" {
		return nil, nil
	}
	b := files["dist/"+m.Icon]
	if len(b) == 0 || len(b) > 512<<10 {
		return nil, errors.New("missing or oversized PNG icon")
	}
	config, e := png.DecodeConfig(bytes.NewReader(b))
	if e != nil || config.Width > 1024 || config.Height > 1024 {
		return nil, errors.New("invalid PNG dimensions")
	}
	if _, e = png.Decode(bytes.NewReader(b)); e != nil {
		return nil, e
	}
	return b, nil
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
		if !installed && manifest.FormatVersion == 1 {
			lower := strings.ToLower(name)
			if strings.HasSuffix(lower, ".map") || strings.HasSuffix(lower, ".ts") || strings.HasSuffix(lower, ".tsx") || strings.HasSuffix(lower, ".key") || strings.HasSuffix(lower, ".pem") || strings.HasPrefix(strings.ToLower(filepath.Base(name)), ".env") {
				return errors.New("development or private file in release package")
			}
		}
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

// openArchive authenticates a signed package and returns its manifest and
// its verified members. It never touches the file system, so the same checks
// apply to a package that is only inspected.
func openArchive(data []byte) (Manifest, []archiveEntry, error) {
	var zero Manifest
	if len(data) > MaxArchiveSize {
		return zero, nil, fmt.Errorf("package archive exceeds size limit of %d bytes", MaxArchiveSize)
	}
	pubBytes, err := hex.DecodeString(TrustedKeyHex())
	if err != nil || len(pubBytes) != ed25519.PublicKeySize {
		return zero, nil, errors.New("trusted mini app public key is not configured")
	}
	reader, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return zero, nil, fmt.Errorf("read package archive: %w", err)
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
			return zero, nil, err
		}
		if f.FileInfo().Mode()&os.ModeSymlink != 0 || (!f.FileInfo().IsDir() && !f.Mode().IsRegular()) {
			return zero, nil, fmt.Errorf("links and special files are not allowed: %s", name)
		}
		if err := registerName(seen, name); err != nil {
			return zero, nil, err
		}
		if f.FileInfo().IsDir() {
			continue
		}
		if f.UncompressedSize64 > MaxExpandedSize || expanded+f.UncompressedSize64 > MaxExpandedSize {
			return zero, nil, fmt.Errorf("package exceeds expanded size limit of %d bytes", MaxExpandedSize)
		}
		if f.UncompressedSize64 > uint64(MaxExpandedSize) {
			return zero, nil, errors.New("package member exceeds size limit")
		}
		r, err := f.Open()
		if err != nil {
			return zero, nil, fmt.Errorf("open package member %s: %w", name, err)
		}
		b, readErr := io.ReadAll(io.LimitReader(r, int64(MaxExpandedSize)+1))
		closeErr := r.Close()
		if readErr != nil {
			return zero, nil, fmt.Errorf("read package member %s: %w", name, readErr)
		}
		if closeErr != nil {
			return zero, nil, closeErr
		}
		if uint64(len(b)) != f.UncompressedSize64 {
			return zero, nil, fmt.Errorf("invalid size for package member %s", name)
		}
		expanded += uint64(len(b))
		if name == signatureName {
			signature = b
			continue
		}
		if name == manifestName {
			if err := decodeManifest(b, &manifest); err != nil {
				return zero, nil, err
			}
			haveManifest = true
		}
		entries = append(entries, archiveEntry{name: name, data: b})
	}
	if !haveManifest || len(signature) != ed25519.SignatureSize {
		return zero, nil, errors.New("package is missing manifest or valid signature")
	}
	if err := validateManifest(manifest); err != nil {
		return zero, nil, err
	}
	for _, e := range entries {
		if e.name != manifestName {
			if err := validatePackagePath(manifest.ID, manifest.Version, e.name); err != nil {
				return zero, nil, err
			}
		}
	}
	if err := validateOrderingRuntimeFiles(manifest.ID, manifest.Version, entries); err != nil {
		return zero, nil, err
	}
	if len(entries) < 2 {
		return zero, nil, errors.New("package must include at least one app file")
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].name < entries[j].name })
	digest := packageDigest(entries)
	if !ed25519.Verify(ed25519.PublicKey(pubBytes), digest[:], signature) {
		return zero, nil, errors.New("mini app package signature verification failed")
	}
	return manifest, entries, nil
}

// Extract verifies the trusted Ed25519 signature before creating any files.
// dest must be a new directory or an existing empty directory.
func Extract(data []byte, dest string) (Manifest, error) {
	manifest, entries, err := openArchive(data)
	if err != nil {
		return Manifest{}, err
	}
	// Validate the destination only after authenticating the complete package.
	created := false
	if _, err := os.Lstat(dest); errors.Is(err, os.ErrNotExist) {
		if err := os.Mkdir(dest, 0o700); err != nil {
			return Manifest{}, fmt.Errorf("create extraction directory: %w", err)
		}
		created = true
	} else if err != nil {
		return Manifest{}, err
	} else {
		info, err := os.Lstat(dest)
		if err != nil {
			return Manifest{}, err
		}
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return Manifest{}, errors.New("extraction destination must be a real directory")
		}
		children, err := os.ReadDir(dest)
		if err != nil {
			return Manifest{}, err
		}
		if len(children) != 0 {
			return Manifest{}, errors.New("extraction destination must be empty")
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
			return Manifest{}, err
		}
		f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			cleanup()
			return Manifest{}, err
		}
		_, writeErr := f.Write(e.data)
		closeErr := f.Close()
		if writeErr != nil || closeErr != nil {
			cleanup()
			if writeErr != nil {
				return Manifest{}, writeErr
			}
			return Manifest{}, closeErr
		}
	}
	return manifest, nil
}

// Verify authenticates a signed package and returns its manifest together with
// the verified member bytes. It applies every check that Extract applies and
// writes nothing to disk.
func Verify(data []byte) (Manifest, map[string][]byte, error) {
	manifest, entries, err := openArchive(data)
	if err != nil {
		return Manifest{}, nil, err
	}
	files := make(map[string][]byte, len(entries))
	for _, e := range entries {
		files[e.name] = e.data
	}
	if _, e := IconPNG(manifest, files); e != nil {
		return Manifest{}, nil, e
	}
	return manifest, files, nil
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
	if m.Icon != "" && (!fs.ValidPath(m.Icon) || strings.ContainsAny(m.Icon, `\:`) || !strings.HasSuffix(m.Icon, ".png")) {
		return errors.New("invalid icon path")
	}
	if (m.FormatVersion != 0 || m.SDKVersion != "") && (m.FormatVersion != 1 || m.SDKVersion != "1.0") {
		return errors.New("unsupported LiteApp format or SDK version")
	}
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
	if err := validateMCPManifest(m); err != nil {
		return err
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
