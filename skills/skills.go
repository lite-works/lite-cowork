// Package skills manages embedded and user-imported agent skills.
package skills

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
)

// Skill describes an available skill. The JSON field names are part of the UI API.
type Skill struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Enabled     bool   `json:"enabled"`
}

//go:embed builtin/*
var builtins embed.FS

var safeName = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$`)
var secretContent = []*regexp.Regexp{
	regexp.MustCompile(`(?i)-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----`),
	regexp.MustCompile(`\bAKIA[0-9A-Z]{16}\b`),
	regexp.MustCompile(`\bgh[pousr]_[A-Za-z0-9_]{30,}\b`),
	regexp.MustCompile(`(?i)\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*["']?[A-Za-z0-9_./+\-=]{16,}`),
}

var setMu sync.Mutex

const (
	stateFile = ".lile-skills.json"
	maxFile   = 4 << 20
)

// ImportPreview is the safety summary shown before a user confirms an import.
// Fingerprint binds confirmation to the exact validated file tree.
type ImportPreview struct {
	Name        string `json:"name"`
	SourceName  string `json:"sourceName"`
	Description string `json:"description"`
	FileCount   int    `json:"fileCount"`
	TotalBytes  int64  `json:"totalBytes"`
	Fingerprint string `json:"fingerprint"`
}

// List returns built-in and imported skills sorted by name. New skills are enabled
// unless their state was explicitly changed with Set.
func List(dir string) ([]Skill, error) {
	entries, err := collect(dir)
	if err != nil {
		return nil, err
	}
	state, err := readState(dir)
	if err != nil {
		return nil, err
	}
	result := make([]Skill, 0, len(entries))
	for _, s := range entries {
		if enabled, ok := state[s.Name]; ok {
			s.Enabled = enabled
		}
		result = append(result, s)
	}
	sort.Slice(result, func(i, j int) bool { return result[i].Name < result[j].Name })
	return result, nil
}

// Import copies a skill directory into dir. The source must contain SKILL.md.
// Symbolic links, unsafe path names and likely credentials are rejected.
func Import(dir, path string) error {
	_, err := ImportSkill(dir, path)
	return err
}

// ImportSkill copies a skill directory into dir and returns the imported
// skill name, which is the lowercased folder name of the source directory.
func ImportSkill(dir, path string) (string, error) {
	return importSkill(dir, path, "")
}

// InspectImport validates a source skill without writing to the skill store.
func InspectImport(path string) (ImportPreview, error) {
	var preview ImportPreview
	if strings.TrimSpace(path) == "" {
		return preview, errors.New("skill source is required")
	}
	info, err := os.Lstat(path)
	if err != nil {
		return preview, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return preview, errors.New("skill source must be a real directory")
	}
	name := strings.ToLower(filepath.Base(filepath.Clean(path)))
	if !validName(name) {
		return preview, fmt.Errorf("invalid skill name %q", name)
	}
	if isBuiltin(name) {
		return preview, fmt.Errorf("skill %q is built in and cannot be replaced", name)
	}
	files, err := inspectTree(path)
	if err != nil {
		return preview, err
	}
	readme, ok := files["SKILL.md"]
	if !ok {
		return preview, errors.New("skill folder must contain SKILL.md")
	}
	description, err := parseDescription(readme)
	if err != nil {
		return preview, err
	}
	preview = ImportPreview{Name: name, SourceName: filepath.Base(filepath.Clean(path)), Description: description, FileCount: len(files), Fingerprint: fingerprintFiles(files)}
	for _, data := range files {
		preview.TotalBytes += int64(len(data))
	}
	return preview, nil
}

// ImportReviewedSkill imports only the exact validated tree the user reviewed.
func ImportReviewedSkill(dir, path, fingerprint string) (string, error) {
	if len(fingerprint) != sha256.Size*2 {
		return "", errors.New("review fingerprint is required")
	}
	return importSkill(dir, path, fingerprint)
}

func importSkill(dir, path, expectedFingerprint string) (string, error) {
	if strings.TrimSpace(dir) == "" {
		return "", errors.New("skills directory is required")
	}
	info, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return "", errors.New("skill source must be a real directory")
	}
	name := strings.ToLower(filepath.Base(filepath.Clean(path)))
	if !validName(name) {
		return "", fmt.Errorf("invalid skill name %q", name)
	}
	if isBuiltin(name) {
		return "", fmt.Errorf("skill %q is built in and cannot be replaced", name)
	}
	files, err := inspectTree(path)
	if err != nil {
		return "", err
	}
	if _, ok := files["SKILL.md"]; !ok {
		return "", errors.New("skill folder must contain SKILL.md")
	}
	if _, err := parseDescription(files["SKILL.md"]); err != nil {
		return "", err
	}
	if expectedFingerprint != "" && fingerprintFiles(files) != expectedFingerprint {
		return "", errors.New("skill changed after review; inspect the source again")
	}

	if err := ensureStore(dir); err != nil {
		return "", err
	}
	target := filepath.Join(dir, name)
	if _, err := os.Lstat(target); err == nil {
		return "", fmt.Errorf("skill %q already exists", name)
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	if err := os.Mkdir(target, 0755); err != nil {
		return "", err
	}
	ok := false
	defer func() {
		if !ok {
			_ = os.RemoveAll(target)
		}
	}()
	for rel, data := range files {
		to := filepath.Join(target, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(to), 0755); err != nil {
			return "", err
		}
		if err := os.WriteFile(to, data, 0644); err != nil {
			return "", err
		}
	}
	ok = true
	return name, nil
}

func fingerprintFiles(files map[string][]byte) string {
	names := make([]string, 0, len(files))
	for name := range files {
		names = append(names, name)
	}
	sort.Strings(names)
	h := sha256.New()
	for _, name := range names {
		_, _ = h.Write([]byte(name))
		_, _ = h.Write([]byte{0})
		_, _ = h.Write(files[name])
		_, _ = h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))
}

// Set persists the enabled state for an installed or built-in skill.
func Set(dir, name string, enabled bool) error {
	setMu.Lock()
	defer setMu.Unlock()
	if !validName(name) {
		return fmt.Errorf("invalid skill name %q", name)
	}
	entries, err := collect(dir)
	if err != nil {
		return err
	}
	found := false
	for _, s := range entries {
		if s.Name == name {
			found = true
			break
		}
	}
	if !found {
		return fmt.Errorf("skill %q not found", name)
	}
	if err := ensureStore(dir); err != nil {
		return err
	}
	state, err := readState(dir)
	if err != nil {
		return err
	}
	state[name] = enabled
	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".lile-skills-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(append(data, '\n')); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, filepath.Join(dir, stateFile)); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}

// Prepare copies an enabled skill to a new absolute destination directory and
// returns a prompt instructing the CLI to use its mounted copy at /opt/skill.
// An empty name means no skill was selected and has no filesystem side effect.
func Prepare(dir, name, dest string) (string, error) {
	if name == "" {
		return "", nil
	}
	if !validName(name) {
		return "", fmt.Errorf("invalid skill name %q", name)
	}
	if !filepath.IsAbs(dest) {
		return "", errors.New("skill destination must be an absolute path")
	}
	listed, err := List(dir)
	if err != nil {
		return "", err
	}
	var selected Skill
	found := false
	for _, s := range listed {
		if s.Name == name {
			selected, found = s, true
			break
		}
	}
	if !found {
		return "", fmt.Errorf("skill %q not found", name)
	}
	if !selected.Enabled {
		return "", fmt.Errorf("skill %q is disabled", name)
	}
	files, err := skillFiles(dir, name)
	if err != nil {
		return "", err
	}
	if err := os.Mkdir(dest, 0755); err != nil {
		if errors.Is(err, os.ErrExist) {
			return "", errors.New("skill destination must be a new empty directory")
		}
		return "", err
	}
	complete := false
	defer func() {
		if !complete {
			_ = os.RemoveAll(dest)
		}
	}()
	for rel, data := range files {
		to := filepath.Join(dest, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(to), 0755); err != nil {
			return "", err
		}
		if err := os.WriteFile(to, data, 0644); err != nil {
			return "", err
		}
	}
	complete = true
	readme, ok := files["SKILL.md"]
	if !ok {
		return "", errors.New("selected skill is missing SKILL.md")
	}
	return "Use the selected skill below. Its bundled files are available at /opt/skill; run scripts from /opt/skill/scripts.\n\n" + string(readme), nil
}

func collect(dir string) ([]Skill, error) {
	var result []Skill
	names := map[string]bool{}
	entries, err := builtins.ReadDir("builtin")
	if err != nil {
		return nil, err
	}
	for _, entry := range entries {
		if !entry.IsDir() || !validName(entry.Name()) {
			continue
		}
		data, err := builtins.ReadFile("builtin/" + entry.Name() + "/SKILL.md")
		if err != nil {
			return nil, fmt.Errorf("read built-in %q: %w", entry.Name(), err)
		}
		description, err := parseDescription(data)
		if err != nil {
			return nil, fmt.Errorf("built-in %q: %w", entry.Name(), err)
		}
		result = append(result, Skill{Name: entry.Name(), Description: description, Enabled: true})
		names[entry.Name()] = true
	}
	if dir == "" {
		return result, nil
	}
	info, err := os.Lstat(dir)
	if errors.Is(err, os.ErrNotExist) {
		return result, nil
	}
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return nil, errors.New("skills store must be a real directory")
	}
	children, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	for _, child := range children {
		if !child.IsDir() {
			continue
		}
		name := child.Name()
		if !validName(name) || names[name] {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, name, "SKILL.md"))
		if err != nil {
			continue
		}
		description, err := parseDescription(data)
		if err != nil {
			continue
		}
		// Don't list an unsafe tree that cannot be safely prepared.
		if _, err := inspectTree(filepath.Join(dir, name)); err != nil {
			continue
		}
		result = append(result, Skill{Name: name, Description: description, Enabled: true})
		names[name] = true
	}
	return result, nil
}

func skillFiles(dir, name string) (map[string][]byte, error) {
	if isBuiltin(name) {
		files := map[string][]byte{}
		root := "builtin/" + name
		err := fs.WalkDir(builtins, root, func(path string, entry fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if entry.IsDir() {
				return nil
			}
			info, err := entry.Info()
			if err != nil {
				return err
			}
			if !info.Mode().IsRegular() {
				return errors.New("built-in skill contains a non-regular file")
			}
			data, err := builtins.ReadFile(path)
			if err != nil {
				return err
			}
			rel, _ := filepath.Rel(root, path)
			files[filepath.ToSlash(rel)] = data
			return nil
		})
		return files, err
	}
	return inspectTree(filepath.Join(dir, name))
}

func inspectTree(root string) (map[string][]byte, error) {
	abs, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	baseInfo, err := os.Lstat(abs)
	if err != nil {
		return nil, err
	}
	if !baseInfo.IsDir() || baseInfo.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("skill folder must be a real directory")
	}
	files := map[string][]byte{}
	err = filepath.WalkDir(abs, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if path == abs {
			return nil
		}
		name := entry.Name()
		if name == "." || name == ".." || strings.ContainsAny(name, ":") || strings.HasPrefix(name, ".") || unsafeFileName(name) {
			return fmt.Errorf("unsafe skill path component %q", name)
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("symbolic links are not allowed in skills: %s", path)
		}
		if entry.IsDir() {
			return nil
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("non-regular skill file is not allowed: %s", path)
		}
		if info.Size() > maxFile {
			return fmt.Errorf("skill file exceeds size limit: %s", path)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		for _, pattern := range secretContent {
			if pattern.Match(data) {
				return fmt.Errorf("skill file appears to contain a credential: %s", path)
			}
		}
		rel, err := filepath.Rel(abs, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if rel == "SKILL.md" && len(data) == 0 {
			return errors.New("SKILL.md cannot be empty")
		}
		files[rel] = data
		return nil
	})
	return files, err
}

func parseDescription(data []byte) (string, error) {
	text := strings.ReplaceAll(string(data), "\r\n", "\n")
	if !strings.HasPrefix(text, "---\n") {
		return "", errors.New("SKILL.md must begin with YAML front matter")
	}
	parts := strings.SplitN(text[4:], "\n---\n", 2)
	if len(parts) != 2 {
		return "", errors.New("SKILL.md front matter is not closed")
	}
	for _, line := range strings.Split(parts[0], "\n") {
		key, value, ok := strings.Cut(line, ":")
		if ok && strings.TrimSpace(key) == "description" {
			value = strings.TrimSpace(value)
			value = strings.Trim(value, `"'`)
			if value == "" {
				break
			}
			return value, nil
		}
	}
	return "", errors.New("SKILL.md must define a description")
}

func validName(name string) bool {
	if !safeName.MatchString(name) || len(name) > 63 {
		return false
	}
	// Windows reserves these names even when followed by an extension.
	base := strings.ToUpper(strings.SplitN(name, ".", 2)[0])
	switch base {
	case "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9":
		return false
	}
	return true
}

func unsafeFileName(name string) bool {
	lower := strings.ToLower(name)
	if lower == ".env" || strings.HasPrefix(lower, ".env.") || lower == "credentials" || lower == "secrets" || lower == "id_rsa" || lower == "id_ed25519" {
		return true
	}
	for _, marker := range []string{"secret", "credential", "private-key", "private_key", "password", "token"} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

func isBuiltin(name string) bool {
	_, err := builtins.ReadFile("builtin/" + name + "/SKILL.md")
	return err == nil
}

func ensureStore(dir string) error {
	if strings.TrimSpace(dir) == "" {
		return errors.New("skills directory is required")
	}
	if err := os.MkdirAll(dir, 0755); err != nil {
		return err
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return errors.New("skills store must be a real directory")
	}
	return nil
}

func readState(dir string) (map[string]bool, error) {
	state := map[string]bool{}
	if dir == "" {
		return state, nil
	}
	path := filepath.Join(dir, stateFile)
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return state, nil
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("skill state must be a regular file")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(data, &state); err != nil {
		return nil, fmt.Errorf("read skill state: %w", err)
	}
	for name := range state {
		if !validName(name) {
			return nil, fmt.Errorf("invalid skill name in state: %q", name)
		}
	}
	return state, nil
}
