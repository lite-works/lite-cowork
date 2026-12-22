package server

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"lile/internal/workspace"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

type Checkpoint struct {
	ID      string   `json:"id"`
	Created string   `json:"created"`
	Paths   []string `json:"paths"`
	Task    string   `json:"task"`
	Prompt  string   `json:"prompt"`
	Phase   string   `json:"phase"`
}
type checkpointFile struct {
	Path    string `json:"path"`
	Hash    string `json:"hash,omitempty"`
	Missing bool   `json:"missing,omitempty"`
}
type checkpointManifest struct {
	Checkpoint
	Files []checkpointFile `json:"files"`
}
type CheckpointStore struct{ root string }

func NewCheckpointStore(dataDir string) *CheckpointStore {
	return &CheckpointStore{filepath.Join(dataDir, "checkpoints")}
}
func (s *CheckpointStore) Capture(wid, root, task, prompt, phase string, paths []string) (Checkpoint, error) {
	if !checkpointSafeID(wid) {
		return Checkpoint{}, errors.New("invalid workspace id")
	}
	if err := checkpointNoOverlap(s.root, root); err != nil {
		return Checkpoint{}, err
	}
	paths, err := checkpointPaths(paths)
	if err != nil {
		return Checkpoint{}, err
	}
	id, err := checkpointNewID()
	if err != nil {
		return Checkpoint{}, err
	}
	c := Checkpoint{id, time.Now().UTC().Format(time.RFC3339Nano), paths, task, prompt, phase}
	dir := filepath.Join(s.root, wid, id)
	if err = os.MkdirAll(dir, 0700); err != nil {
		return Checkpoint{}, err
	}
	ok := false
	defer func() {
		if !ok {
			_ = os.RemoveAll(dir)
		}
	}()
	m := checkpointManifest{Checkpoint: c}
	for i, p := range paths {
		full := filepath.Join(root, filepath.FromSlash(p))
		info, e := os.Lstat(full)
		f := checkpointFile{Path: p}
		if errors.Is(e, fs.ErrNotExist) {
			f.Missing = true
		} else if e != nil {
			return Checkpoint{}, e
		} else {
			if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
				return Checkpoint{}, fmt.Errorf("checkpoint refuses non-regular path %q", p)
			}
			b, e := workspace.Read(root, p)
			if e != nil {
				return Checkpoint{}, e
			}
			h := sha256.Sum256(b)
			f.Hash = hex.EncodeToString(h[:])
			if e = os.WriteFile(filepath.Join(dir, fmt.Sprintf("%06d.bin", i)), b, 0600); e != nil {
				return Checkpoint{}, e
			}
		}
		m.Files = append(m.Files, f)
	}
	b, err := json.Marshal(m)
	if err != nil {
		return Checkpoint{}, err
	}
	if err = os.WriteFile(filepath.Join(dir, "manifest.json"), b, 0600); err != nil {
		return Checkpoint{}, err
	}
	ok = true
	return c, nil
}
func (s *CheckpointStore) List(wid string) ([]Checkpoint, error) {
	if !checkpointSafeID(wid) {
		return nil, errors.New("invalid workspace id")
	}
	es, e := os.ReadDir(filepath.Join(s.root, wid))
	if errors.Is(e, fs.ErrNotExist) {
		return []Checkpoint{}, nil
	}
	if e != nil {
		return nil, e
	}
	var out []Checkpoint
	for _, x := range es {
		if !x.IsDir() || !checkpointSafeID(x.Name()) {
			continue
		}
		c, _, e := s.load(wid, x.Name())
		if e != nil {
			return nil, e
		}
		out = append(out, c)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Created > out[j].Created })
	return out, nil
}
func (s *CheckpointStore) load(wid, id string) (Checkpoint, []checkpointFile, error) {
	if !checkpointSafeID(wid) || !checkpointSafeID(id) {
		return Checkpoint{}, nil, errors.New("invalid checkpoint id")
	}
	b, e := os.ReadFile(filepath.Join(s.root, wid, id, "manifest.json"))
	if e != nil {
		return Checkpoint{}, nil, e
	}
	var m checkpointManifest
	if json.Unmarshal(b, &m) != nil || m.ID != id || len(m.Paths) != len(m.Files) {
		return Checkpoint{}, nil, errors.New("checkpoint manifest damaged")
	}
	paths, e := checkpointPaths(m.Paths)
	if e != nil {
		return Checkpoint{}, nil, e
	}
	for i, p := range paths {
		if p != m.Files[i].Path || (!m.Files[i].Missing && len(m.Files[i].Hash) != 64) {
			return Checkpoint{}, nil, errors.New("checkpoint manifest invalid")
		}
	}
	return m.Checkpoint, m.Files, nil
}
func checkpointPaths(p []string) ([]string, error) {
	x := append([]string(nil), p...)
	sort.Strings(x)
	for i, v := range x {
		if !workspace.Allowed(v) || i > 0 && x[i-1] == v {
			return nil, errors.New("invalid or duplicate checkpoint path")
		}
	}
	return x, nil
}
func checkpointSafeID(s string) bool {
	return s != "" && s != "." && s != ".." && !strings.ContainsAny(s, "/\\:") && filepath.Base(s) == s
}
func checkpointNewID() (string, error) {
	var b [16]byte
	if _, e := rand.Read(b[:]); e != nil {
		return "", e
	}
	return hex.EncodeToString(b[:]), nil
}
func (s *CheckpointStore) Restore(wid, id, root string) (Checkpoint, error) {
	c, files, e := s.load(wid, id)
	if e != nil {
		return Checkpoint{}, e
	}
	type item struct {
		p       string
		b       []byte
		missing bool
	}
	items := make([]item, 0, len(files))
	for i, f := range files {
		full := filepath.Join(root, filepath.FromSlash(f.Path))
		inf, e := os.Lstat(full)
		if e != nil && !errors.Is(e, fs.ErrNotExist) {
			return Checkpoint{}, e
		}
		if e == nil && (!inf.Mode().IsRegular() || inf.Mode()&os.ModeSymlink != 0) {
			return Checkpoint{}, fmt.Errorf("restore refuses non-regular path %q", f.Path)
		}
		it := item{p: f.Path, missing: f.Missing}
		if !f.Missing {
			it.b, e = os.ReadFile(filepath.Join(s.root, wid, id, fmt.Sprintf("%06d.bin", i)))
			if e != nil {
				return Checkpoint{}, errors.New("checkpoint copy missing")
			}
			h := sha256.Sum256(it.b)
			if hex.EncodeToString(h[:]) != f.Hash {
				return Checkpoint{}, errors.New("checkpoint copy hash mismatch")
			}
		}
		items = append(items, it)
	}
	work, e := os.MkdirTemp("", "lite-checkpoint-restore-")
	if e != nil {
		return Checkpoint{}, e
	}
	defer os.RemoveAll(work)
	base, stage := filepath.Join(work, "base"), filepath.Join(work, "stage")
	if e = workspace.Snapshot(root, base); e != nil {
		return Checkpoint{}, e
	}
	if _, e = s.Capture(wid, base, c.Task, c.Prompt, "before_restore", c.Paths); e != nil {
		return Checkpoint{}, e
	}
	if e = workspace.Snapshot(base, stage); e != nil {
		return Checkpoint{}, e
	}
	for _, it := range items {
		full := filepath.Join(stage, filepath.FromSlash(it.p))
		if it.missing {
			if e = os.Remove(full); e != nil && !errors.Is(e, fs.ErrNotExist) {
				return Checkpoint{}, e
			}
		} else if e = checkpointWrite(stage, it.p, it.b); e != nil {
			return Checkpoint{}, e
		}
	}
	changes, e := workspace.Diff(base, stage)
	if e != nil {
		return Checkpoint{}, e
	}
	if e = workspace.Apply(root, base, stage, changes); e != nil {
		return Checkpoint{}, e
	}
	return c, nil
}

func checkpointWrite(root, path string, data []byte) error {
	b, e := workspace.Read(root, path)
	if errors.Is(e, fs.ErrNotExist) {
		return workspace.Add(root, path, data)
	}
	if e != nil {
		return e
	}
	h := sha256.Sum256(b)
	return workspace.Replace(root, path, data, hex.EncodeToString(h[:]))
}

func checkpointNoOverlap(backup, root string) error {
	a, err := filepath.Abs(backup)
	if err != nil {
		return err
	}
	b, err := filepath.Abs(root)
	if err != nil {
		return err
	}
	a = filepath.Clean(a)
	b, err = filepath.EvalSymlinks(b)
	if err != nil {
		return err
	}
	// Resolve the deepest existing ancestor to account for symlinks without requiring the store to exist.
	probe := a
	var suffix []string
	for {
		if resolved, e := filepath.EvalSymlinks(probe); e == nil {
			for i := len(suffix) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, suffix[i])
			}
			a = filepath.Clean(resolved)
			break
		}
		parent := filepath.Dir(probe)
		if parent == probe {
			return errors.New("cannot resolve checkpoint storage")
		}
		suffix = append(suffix, filepath.Base(probe))
		probe = parent
	}
	if !strings.EqualFold(filepath.VolumeName(a), filepath.VolumeName(b)) {
		return nil
	}
	relA, err := filepath.Rel(a, b)
	if err != nil {
		return err
	}
	relB, err := filepath.Rel(b, a)
	if err != nil {
		return err
	}
	inside := func(r string) bool {
		return r == "." || (r != ".." && !strings.HasPrefix(r, ".."+string(filepath.Separator)))
	}
	if inside(relA) || inside(relB) {
		return errors.New("checkpoint storage and workspace must not overlap")
	}
	return nil
}
