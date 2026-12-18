// Package workspace provides a bounded, filesystem-safe workspace snapshot
// and reviewed change application layer.
package workspace

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

const (
	maxFiles        = 20000
	maxFileBytes    = 64 << 20
	maxTotalBytes   = 256 << 20
	privateDirMode  = 0700
	privateFileMode = 0600
)

var errUnsafePath = errors.New("unsafe workspace path")

// Change describes one reviewed file change. Hashes are lowercase SHA-256
// hex strings; the absent side of an addition or deletion is empty.
type Change struct {
	Path    string `json:"path"`
	Kind    string `json:"kind"`
	OldHash string `json:"oldHash,omitempty"`
	NewHash string `json:"newHash,omitempty"`
}

type mutation struct {
	path, full     string
	kind           string
	data, original []byte
	mode           fs.FileMode
	existed        bool
}

// Allowed reports whether path is a portable, relative slash path that may be
// exposed or exported. It intentionally rejects Windows device names and
// alternate data stream syntax even when called on a non-Windows host.
func Allowed(path string) bool {
	if path == "" || strings.Contains(path, `\`) || strings.HasPrefix(path, "/") || strings.Contains(path, "\x00") {
		return false
	}
	for _, part := range strings.Split(path, "/") {
		if !safeSegment(part) {
			return false
		}
		if excludedSegment(part) {
			return false
		}
	}
	return true
}

func safeSegment(s string) bool {
	if s == "" || s == "." || s == ".." || strings.HasSuffix(s, ".") || strings.HasSuffix(s, " ") {
		return false
	}
	for _, r := range s {
		if r < 32 || strings.ContainsRune(`<>:"|?*`, r) {
			return false
		}
	}
	base := strings.ToUpper(strings.SplitN(s, ".", 2)[0])
	switch base {
	case "CON", "PRN", "AUX", "NUL", "CLOCK$", "CONIN$", "CONOUT$":
		return false
	}
	if len(base) == 4 && (strings.HasPrefix(base, "COM") || strings.HasPrefix(base, "LPT")) && base[3] >= '1' && base[3] <= '9' {
		return false
	}
	// Windows also recognizes superscript 1, 2 and 3 as device suffixes.
	if len([]rune(base)) == 4 {
		r := []rune(base)
		if (string(r[:3]) == "COM" || string(r[:3]) == "LPT") && (r[3] == '¹' || r[3] == '²' || r[3] == '³') {
			return false
		}
	}
	return true
}

func excludedSegment(s string) bool {
	key := strings.ToLower(strings.TrimRight(s, " ."))
	if key == "miniapps" || key == "lite-cowork-apps" || strings.HasSuffix(key, ".liteapp") || strings.HasSuffix(key, ".lileapp") {
		return true
	}
	lower := strings.ToLower(s)
	if strings.HasSuffix(lower, ".dpapi") || strings.HasSuffix(lower, ".recovery.json") {
		return true
	}
	switch lower {
	case "local.token", ".npmrc", ".pypirc", ".netrc", "_netrc", "credentials", "credentials.json", "auth.json", ".git-credentials", ".docker", ".kube", ".gnupg", ".gcloud":
		return true
	}
	// The provider credential file and its atomic-write temporaries live in the
	// data directory, which a user may select as their workspace root.
	if lower == "provider.json" {
		return true
	}
	if strings.HasPrefix(lower, ".provider-") {
		return true
	}
	if lower == ".git" || lower == ".svn" || lower == ".hg" || lower == ".bzr" {
		return true
	}
	if lower == "node_modules" || lower == "vendor" || lower == "__pycache__" || lower == ".venv" || lower == "venv" || lower == "dist" || lower == "build" || lower == "target" {
		return true
	}
	if lower == ".ssh" || lower == "ssh" || lower == ".aws" || lower == ".azure" || lower == ".config" || lower == ".codex" || lower == ".claude" {
		return true
	}
	if lower == "agents.md" || lower == "claude.md" || lower == "codex.md" {
		return true
	}
	if strings.HasPrefix(lower, ".env") {
		return true
	}
	if lower == "id_rsa" || lower == "id_ed25519" || lower == "id_ecdsa" || lower == "id_dsa" || lower == "known_hosts" || lower == "authorized_keys" {
		return true
	}
	if strings.HasSuffix(lower, ".pem") || strings.HasSuffix(lower, ".key") || strings.HasSuffix(lower, ".p12") || strings.HasSuffix(lower, ".pfx") {
		return true
	}
	return false
}

// Snapshot copies the approved regular files below root into a new private
// base directory. base must not already exist and must be outside root.
func Snapshot(root, base string) error {
	rootAbs, err := canonicalRoot(root)
	if err != nil {
		return err
	}
	baseAbs, err := canonicalTarget(base)
	if err != nil {
		return err
	}
	baseAbs = filepath.Clean(baseAbs)
	if within(rootAbs, baseAbs) || within(baseAbs, rootAbs) {
		return fmt.Errorf("snapshot base and workspace must be separate: %w", errUnsafePath)
	}
	if _, err := os.Lstat(baseAbs); err == nil {
		return fmt.Errorf("snapshot base already exists: %w", fs.ErrExist)
	} else if !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(baseAbs), privateDirMode); err != nil {
		return err
	}
	if err := os.Mkdir(baseAbs, privateDirMode); err != nil {
		return err
	}
	created := true
	defer func() {
		if created {
			_ = os.RemoveAll(baseAbs)
		}
	}()
	count, total := 0, int64(0)
	err = walkFiles(rootAbs, func(rel string, info fs.FileInfo) error {
		count++
		if count > maxFiles {
			return fmt.Errorf("workspace has more than %d approved files", maxFiles)
		}
		if info.Size() > maxFileBytes {
			return fmt.Errorf("workspace file %q exceeds %d bytes", rel, maxFileBytes)
		}
		total += info.Size()
		if total > maxTotalBytes {
			return fmt.Errorf("workspace exceeds %d bytes", maxTotalBytes)
		}
		src := filepath.Join(rootAbs, filepath.FromSlash(rel))
		in, err := os.Open(src)
		if err != nil {
			return err
		}
		dst := filepath.Join(baseAbs, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(dst), privateDirMode); err != nil {
			_ = in.Close()
			return err
		}
		out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, privateFileMode)
		if err != nil {
			_ = in.Close()
			return err
		}
		n, copyErr := io.Copy(out, io.LimitReader(in, maxFileBytes+1))
		closeInErr := in.Close()
		if copyErr == nil && n != info.Size() {
			copyErr = fmt.Errorf("workspace changed while snapshotting: %s", rel)
		}
		if copyErr == nil && n > maxFileBytes {
			copyErr = fmt.Errorf("workspace file %q exceeds %d bytes", rel, maxFileBytes)
		}
		if copyErr == nil {
			copyErr = out.Sync()
		}
		closeOutErr := out.Close()
		if copyErr != nil {
			_ = os.Remove(dst)
			return copyErr
		}
		if closeInErr != nil {
			_ = os.Remove(dst)
			return closeInErr
		}
		if closeOutErr != nil {
			_ = os.Remove(dst)
			return closeOutErr
		}
		return nil
	})
	if err != nil {
		return err
	}
	created = false
	return nil
}

// List returns sorted approved regular file paths relative to root.
func List(root string) ([]string, error) {
	rootAbs, err := canonicalRoot(root)
	if err != nil {
		return nil, err
	}
	var paths []string
	err = walkFiles(rootAbs, func(rel string, _ fs.FileInfo) error { paths = append(paths, rel); return nil })
	sort.Strings(paths)
	return paths, err
}

// Read returns the bytes of one approved regular file.
func Read(root, path string) ([]byte, error) {
	if !Allowed(path) {
		return nil, errUnsafePath
	}
	rootAbs, err := canonicalRoot(root)
	if err != nil {
		return nil, err
	}
	full, err := checkedPath(rootAbs, path)
	if err != nil {
		return nil, err
	}
	if err := ensureParents(rootAbs, filepath.Dir(full)); err != nil {
		return nil, err
	}
	info, err := os.Lstat(full)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > maxFileBytes {
		return nil, fmt.Errorf("not an approved regular file: %s", path)
	}
	return os.ReadFile(full)
}

// Add creates a new approved file and refuses to replace an existing path.
func Add(root, path string, data []byte) error {
	if !Allowed(path) {
		return errUnsafePath
	}
	if len(data) > maxFileBytes {
		return fmt.Errorf("file exceeds %d bytes", maxFileBytes)
	}
	rootAbs, err := canonicalRoot(root)
	if err != nil {
		return err
	}
	full, err := checkedPath(rootAbs, path)
	if err != nil {
		return err
	}
	parent := filepath.Dir(full)
	if err := makeParents(rootAbs, parent); err != nil {
		return err
	}
	if err := ensureParents(rootAbs, parent); err != nil {
		return err
	}
	return writeExclusive(full, data, privateFileMode)
}

// Replace atomically saves bytes to an existing approved regular file only
// when its current SHA-256 still matches expectedHash.
func Replace(root, path string, data []byte, expectedHash string) error {
	if !Allowed(path) {
		return errUnsafePath
	}
	if len(data) > maxFileBytes {
		return fmt.Errorf("file exceeds %d bytes", maxFileBytes)
	}
	if len(expectedHash) != sha256.Size*2 {
		return errors.New("invalid original SHA-256")
	}
	if _, err := hex.DecodeString(expectedHash); err != nil {
		return errors.New("invalid original SHA-256")
	}
	rootAbs, err := canonicalRoot(root)
	if err != nil {
		return err
	}
	full, err := checkedPath(rootAbs, path)
	if err != nil {
		return err
	}
	if err := ensureParents(rootAbs, filepath.Dir(full)); err != nil {
		return err
	}
	info, err := os.Lstat(full)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("not an approved regular file: %s", path)
	}
	original, err := os.ReadFile(full)
	if err != nil {
		return err
	}
	if hash(original) != strings.ToLower(expectedHash) {
		return errors.New("file changed since it was read; reload before saving")
	}
	// Check the target and its parents again immediately before the atomic
	// same-directory rename. A symlink at the final path is never followed.
	if err := ensureParents(rootAbs, filepath.Dir(full)); err != nil {
		return err
	}
	info, err = os.Lstat(full)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("not an approved regular file: %s", path)
	}
	current, err := os.ReadFile(full)
	if err != nil {
		return err
	}
	if hash(current) != strings.ToLower(expectedHash) {
		return errors.New("file changed since it was read; reload before saving")
	}
	return replaceFile(full, data, info.Mode().Perm())
}

// Diff returns the sorted reviewed changes from base to stage.
func Diff(base, stage string) ([]Change, error) {
	baseAbs, err := canonicalRoot(base)
	if err != nil {
		return nil, err
	}
	stageAbs, err := canonicalRoot(stage)
	if err != nil {
		return nil, err
	}
	old, err := fileHashes(baseAbs)
	if err != nil {
		return nil, err
	}
	newer, err := fileHashes(stageAbs)
	if err != nil {
		return nil, err
	}
	keys := make(map[string]struct{}, len(old)+len(newer))
	for p := range old {
		keys[p] = struct{}{}
	}
	for p := range newer {
		keys[p] = struct{}{}
	}
	paths := make([]string, 0, len(keys))
	for p := range keys {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	changes := make([]Change, 0)
	for _, p := range paths {
		a, aok := old[p]
		b, bok := newer[p]
		if aok && bok && a == b {
			continue
		}
		c := Change{Path: p}
		switch {
		case !aok:
			c.Kind = "added"
			c.NewHash = b
		case !bok:
			c.Kind = "deleted"
			c.OldHash = a
		default:
			c.Kind = "modified"
			c.OldHash = a
			c.NewHash = b
		}
		changes = append(changes, c)
	}
	return changes, nil
}

// Apply validates the exact reviewed diff, all original files against base,
// and all staged bytes before making changes. It restores touched files if a
// later filesystem operation fails.
func Apply(root, base, stage string, changes []Change) error {
	rootAbs, err := canonicalRoot(root)
	if err != nil {
		return err
	}
	baseAbs, err := canonicalRoot(base)
	if err != nil {
		return err
	}
	stageAbs, err := canonicalRoot(stage)
	if err != nil {
		return err
	}
	baseHashes, err := fileHashes(baseAbs)
	if err != nil {
		return err
	}
	currentHashes, err := fileHashes(rootAbs)
	if err != nil {
		return err
	}
	if !sameHashes(baseHashes, currentHashes) {
		return errors.New("workspace changed since review; refusing stale apply")
	}
	expected, err := Diff(baseAbs, stageAbs)
	if err != nil {
		return err
	}
	if !sameChanges(expected, changes) {
		return errors.New("reviewed changes do not match staged bytes")
	}

	ops := make([]mutation, 0, len(changes))
	for _, c := range changes {
		if !Allowed(c.Path) {
			return errUnsafePath
		}
		full, err := checkedPath(rootAbs, c.Path)
		if err != nil {
			return err
		}
		m := mutation{path: c.Path, full: full, kind: c.Kind}
		if c.Kind == "modified" || c.Kind == "deleted" {
			m.original, err = os.ReadFile(full)
			if err != nil {
				return err
			}
			if hash(m.original) != c.OldHash {
				return fmt.Errorf("original file changed after review: %s", c.Path)
			}
			info, err := os.Lstat(full)
			if err != nil {
				return err
			}
			if !info.Mode().IsRegular() {
				return fmt.Errorf("unsafe original file: %s", c.Path)
			}
			m.mode, m.existed = info.Mode().Perm(), true
		}
		if c.Kind == "added" || c.Kind == "modified" {
			m.data, err = os.ReadFile(filepath.Join(stageAbs, filepath.FromSlash(c.Path)))
			if err != nil {
				return err
			}
			if len(m.data) > maxFileBytes || hash(m.data) != c.NewHash {
				return fmt.Errorf("staged file changed after review: %s", c.Path)
			}
		}
		ops = append(ops, m)
	}
	// Recheck every path before any write to catch links introduced while staging.
	for _, op := range ops {
		var parentErr error
		if op.kind == "added" {
			parentErr = checkParents(rootAbs, filepath.Dir(op.full))
		} else {
			parentErr = ensureParents(rootAbs, filepath.Dir(op.full))
		}
		if parentErr != nil {
			return parentErr
		}
		info, err := os.Lstat(op.full)
		if op.existed {
			if err != nil || !info.Mode().IsRegular() {
				return fmt.Errorf("original path changed after review: %s", op.path)
			}
		} else if err == nil || !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("new path already exists or is unsafe: %s", op.path)
		}
	}
	for i, op := range ops {
		if op.kind != "deleted" {
			continue
		}
		if err := ensureParents(rootAbs, filepath.Dir(op.full)); err != nil {
			return rollback(ops[:i], err)
		}
		if err := os.Remove(op.full); err != nil {
			return rollback(ops[:i], err)
		}
	}
	for _, op := range ops {
		if op.kind == "deleted" {
			continue
		}
		if err := makeParents(rootAbs, filepath.Dir(op.full)); err != nil {
			return rollback(ops, err)
		}
		if err := replaceFile(op.full, op.data, op.mode); err != nil {
			return rollback(ops, err)
		}
	}
	return nil
}

func rollback(ops []mutation, cause error) error {
	var restoreErr error
	for _, op := range ops {
		if !op.existed {
			_ = os.Remove(op.full)
			continue
		}
		if err := ensureParentsForRollback(op.full); err != nil {
			restoreErr = errors.Join(restoreErr, err)
			continue
		}
		if err := replaceFile(op.full, op.original, op.mode); err != nil {
			restoreErr = errors.Join(restoreErr, err)
		}
	}
	if restoreErr != nil {
		return fmt.Errorf("apply failed (%v), rollback failed (%v)", cause, restoreErr)
	}
	return cause
}

func canonicalRoot(root string) (string, error) {
	abs, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", err
	}
	for _, part := range strings.Split(filepath.ToSlash(resolved), "/") {
		if strings.EqualFold(part, "lite-cowork-apps") || strings.EqualFold(part, "miniapps") {
			return "", fmt.Errorf("protected app directory")
		}
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		return "", fmt.Errorf("workspace root is not a directory")
	}
	return filepath.Clean(resolved), nil
}

func canonicalTarget(target string) (string, error) {
	abs, err := filepath.Abs(target)
	if err != nil {
		return "", err
	}
	abs = filepath.Clean(abs)
	probe := abs
	var tail []string
	for {
		_, err = os.Lstat(probe)
		if err == nil {
			break
		}
		if !errors.Is(err, fs.ErrNotExist) {
			return "", err
		}
		parent := filepath.Dir(probe)
		if parent == probe {
			return "", err
		}
		tail = append(tail, filepath.Base(probe))
		probe = parent
	}
	resolved, err := filepath.EvalSymlinks(probe)
	if err != nil {
		return "", err
	}
	for i := len(tail) - 1; i >= 0; i-- {
		resolved = filepath.Join(resolved, tail[i])
	}
	return filepath.Clean(resolved), nil
}

func within(parent, child string) bool {
	rel, err := filepath.Rel(parent, child)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel))
}

func checkedPath(root, rel string) (string, error) {
	if !Allowed(rel) {
		return "", errUnsafePath
	}
	full := filepath.Join(root, filepath.FromSlash(rel))
	if !within(root, full) {
		return "", errUnsafePath
	}
	return full, nil
}

func walkFiles(root string, visit func(string, fs.FileInfo) error) error {
	count := 0
	var total int64
	return filepath.Walk(root, func(full string, info fs.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if full == root {
			return nil
		}
		rel, err := filepath.Rel(root, full)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if !Allowed(rel) {
			if info.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() && !info.Mode().IsRegular() {
			return nil
		}
		if info.IsDir() {
			return nil
		}
		count++
		if count > maxFiles {
			return fmt.Errorf("workspace has more than %d approved files", maxFiles)
		}
		if info.Size() > maxFileBytes {
			return fmt.Errorf("workspace file %q exceeds %d bytes", rel, maxFileBytes)
		}
		total += info.Size()
		if total > maxTotalBytes {
			return fmt.Errorf("workspace exceeds %d bytes", maxTotalBytes)
		}
		return visit(rel, info)
	})
}

func fileHashes(root string) (map[string]string, error) {
	hashes := make(map[string]string)
	err := walkFiles(root, func(rel string, info fs.FileInfo) error {
		f, err := os.Open(filepath.Join(root, filepath.FromSlash(rel)))
		if err != nil {
			return err
		}
		h := sha256.New()
		n, copyErr := io.Copy(h, io.LimitReader(f, maxFileBytes+1))
		closeErr := f.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeErr != nil {
			return closeErr
		}
		if n != info.Size() {
			return fmt.Errorf("file changed while reading: %s", rel)
		}
		hashes[rel] = hex.EncodeToString(h.Sum(nil))
		return nil
	})
	return hashes, err
}

func hash(data []byte) string { sum := sha256.Sum256(data); return hex.EncodeToString(sum[:]) }
func sameHashes(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for p, h := range a {
		if b[p] != h {
			return false
		}
	}
	return true
}
func sameChanges(a, b []Change) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func ensureParents(root, parent string) error {
	if !within(root, parent) {
		return errUnsafePath
	}
	cur := root
	rel, err := filepath.Rel(root, parent)
	if err != nil {
		return err
	}
	if rel == "." {
		return nil
	}
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		cur = filepath.Join(cur, part)
		info, err := os.Lstat(cur)
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("unsafe parent directory: %s", cur)
		}
	}
	return nil
}

func makeParents(root, parent string) error {
	if !within(root, parent) {
		return errUnsafePath
	}
	cur := root
	rel, err := filepath.Rel(root, parent)
	if err != nil {
		return err
	}
	if rel == "." {
		return nil
	}
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		cur = filepath.Join(cur, part)
		info, err := os.Lstat(cur)
		if errors.Is(err, fs.ErrNotExist) {
			if err = os.Mkdir(cur, 0700); err != nil && !errors.Is(err, fs.ErrExist) {
				return err
			}
			info, err = os.Lstat(cur)
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("unsafe parent directory: %s", cur)
		}
	}
	return nil
}

func checkParents(root, parent string) error {
	if !within(root, parent) {
		return errUnsafePath
	}
	cur := root
	rel, err := filepath.Rel(root, parent)
	if err != nil {
		return err
	}
	if rel == "." {
		return nil
	}
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		cur = filepath.Join(cur, part)
		info, err := os.Lstat(cur)
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("unsafe parent directory: %s", cur)
		}
	}
	return nil
}

func ensureParentsForRollback(path string) error {
	parent := filepath.Dir(path)
	info, err := os.Stat(parent)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errors.New("rollback parent is not a directory")
	}
	return nil
}

func writeExclusive(path string, data []byte, mode fs.FileMode) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	if _, err = f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(path)
		return err
	}
	if err = f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(path)
		return err
	}
	if err = f.Close(); err != nil {
		_ = os.Remove(path)
		return err
	}
	return nil
}

func replaceFile(path string, data []byte, mode fs.FileMode) error {
	if mode == 0 {
		mode = privateFileMode
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".workspace-tmp-")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if err = tmp.Chmod(mode); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err = tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err = tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err = tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpPath, path)
}
