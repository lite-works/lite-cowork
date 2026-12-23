package server

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var devAITestProfileName = regexp.MustCompile(`^case-[a-f0-9]{32}$`)

// EnableLoopbackAITest enables a narrowly scoped app-MCP Ask path only inside
// a fresh per-case profile below the dedicated dev-ai-test data directory.
func (a *App) EnableLoopbackAITest(workspaceID string) error {
	if a.devMCP == nil || a.devMCP.workspace != workspaceID || workspaceID == "" {
		return errors.New("loopback AI test requires the matching development MCP workspace")
	}
	cache, err := os.UserCacheDir()
	if err != nil {
		return errors.New("cannot identify the isolated AI test profile root")
	}
	expectedParent := filepath.Join(cache, "lile", "dev-ai-test")
	if !validDevAITestProfilePath(a.dir, expectedParent) {
		return errors.New("loopback AI test requires a unique case profile under the dedicated dev-ai-test directory")
	}
	a.devLoopbackAITest = true
	a.devAITestWorkspace = workspaceID
	a.devMCP.mu.Lock()
	a.devMCP.loopbackAITest = true
	a.devMCP.mu.Unlock()
	return nil
}

// AddDevAITestWorkspace registers only the caller-supplied synthetic folder
// before the loopback test mode is enabled.
func (a *App) AddDevAITestWorkspace(root string) (Project, error) {
	if a.devLoopbackAITest || strings.TrimSpace(root) == "" {
		return Project{}, errors.New("a new explicit synthetic workspace is required")
	}
	return a.add(root)
}

func samePath(left, right string) bool {
	a, errA := filepath.EvalSymlinks(left)
	b, errB := filepath.EvalSymlinks(right)
	return errA == nil && errB == nil && strings.EqualFold(a, b)
}

func validDevAITestProfilePath(profile, expectedParent string) bool {
	if !devAITestProfileName.MatchString(filepath.Base(filepath.Clean(profile))) || !samePath(filepath.Dir(profile), expectedParent) {
		return false
	}
	return true
}

// PrepareDevAITestProfile atomically reserves a new case directory. It refuses
// an existing path, so a developer cannot accidentally reuse a profile that
// may contain prior settings or user data.
func PrepareDevAITestProfile(profile string) error {
	cache, err := os.UserCacheDir()
	if err != nil {
		return errors.New("cannot identify the isolated AI test profile root")
	}
	return prepareDevAITestProfileAt(profile, filepath.Join(cache, "lile", "dev-ai-test"))
}

func prepareDevAITestProfileAt(profile, root string) error {
	profile = filepath.Clean(profile)
	root = filepath.Clean(root)
	if !devAITestProfileName.MatchString(filepath.Base(profile)) || !strings.EqualFold(filepath.Dir(profile), root) {
		return errors.New("loopback AI test requires a unique case profile under the dedicated dev-ai-test directory")
	}
	if err := os.MkdirAll(root, 0700); err != nil {
		return err
	}
	if !samePath(filepath.Dir(profile), root) {
		return errors.New("isolated AI test profile parent does not resolve to the dedicated directory")
	}
	if err := os.Mkdir(profile, 0700); err != nil {
		if errors.Is(err, os.ErrExist) {
			return errors.New("isolated AI test profile already exists; choose a fresh case ID")
		}
		return err
	}
	return nil
}
