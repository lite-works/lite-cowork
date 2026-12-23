// Package liteio manages the optional Lite IO capability of a Lite Cowork
// host: the local installation, the enabled surfaces, the local targets and
// the per task broker that lets an agent observe a target and request one
// confirmed action.
//
// The capability is off until the user installs a reviewed local package and
// enables a surface. Every action of a task needs a local decision and is
// consumed by that decision, so one approval never covers two actions.
package liteio

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
)

// Selection holds the opaque target identifiers the user chose for one task.
type Selection struct {
	Desktop string `json:"desktop,omitempty"`
	Browser string `json:"browser,omitempty"`
}

// Empty reports whether the task asked for no target at all.
func (s Selection) Empty() bool { return s.Desktop == "" && s.Browser == "" }

// Approval is one action waiting for a local decision.
type Approval struct {
	ID      string `json:"id"`
	Task    string `json:"task"`
	Surface string `json:"surface"`
	Context string `json:"context"`
	Target  string `json:"target"`
	Action  string `json:"action"`
	Value   string `json:"value,omitempty"`
}

// Status is the state of the optional capability.
type Status struct {
	Installed     bool       `json:"installed"`
	Version       string     `json:"version"`
	Computer      bool       `json:"computer"`
	Browser       bool       `json:"browser"`
	ComputerIssue string     `json:"computerIssue,omitempty"`
	BrowserIssue  string     `json:"browserIssue,omitempty"`
	Issue         string     `json:"issue,omitempty"`
	CanRollback   bool       `json:"canRollback,omitempty"`
	Pending       []Approval `json:"pending,omitempty"`
}

// pendingAction is one approval that waits for the local decision.
type pendingAction struct {
	approval Approval
	decision chan bool
}

// Manager owns the local state of the capability and the pending approvals.
type Manager struct {
	mu      sync.Mutex
	dir     string
	pending map[string]*pendingAction
	active  map[string]context.CancelFunc
}

// New returns the manager of the capability. The state lives in its own
// folder inside the application data, so a task never writes outside it.
func New(dir string) *Manager {
	return &Manager{dir: filepath.Join(dir, "lite-io"), pending: map[string]*pendingAction{}, active: map[string]context.CancelFunc{}}
}

// Root returns the folder that holds the installed capability.
func (m *Manager) Root() string { return m.dir }

// config is the saved choice of the user.
type config struct {
	Computer bool `json:"computer"`
	Browser  bool `json:"browser"`
}

// install is the pointer to the active version.
type install struct {
	Version     string `json:"version"`
	SHA256      string `json:"sha256"`
	Path        string `json:"path"`
	Previous    string `json:"previous,omitempty"`
	InstalledAt string `json:"installedAt,omitempty"`
}

func (m *Manager) configPath() string  { return filepath.Join(m.dir, "config.json") }
func (m *Manager) currentPath() string { return filepath.Join(m.dir, "current.json") }

func (m *Manager) loadConfig() config {
	var c config
	b, err := os.ReadFile(m.configPath())
	if err == nil {
		_ = jsonUnmarshal(b, &c)
	}
	return c
}

func (m *Manager) saveConfig(c config) error {
	if err := os.MkdirAll(m.dir, 0700); err != nil {
		return err
	}
	return writeJSON(m.configPath(), c)
}

func (m *Manager) loadInstall() (install, bool) {
	var i install
	b, err := os.ReadFile(m.currentPath())
	if err != nil {
		return i, false
	}
	if jsonUnmarshal(b, &i) != nil || filepath.Dir(i.Path) != filepath.Join(m.dir, "versions") || len(i.SHA256) != 64 || strings.ContainsAny(i.Version, `/\:`) {
		return install{}, false
	}
	return i, true
}

func (m *Manager) saveInstall(i install) error {
	if err := os.MkdirAll(m.dir, 0700); err != nil {
		return err
	}
	return writeJSON(m.currentPath(), i)
}

// Status reports the state of the capability and the pending approvals.
func (m *Manager) Status() Status {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.statusLocked()
}

func (m *Manager) statusLocked() Status {
	var s Status
	cfg := m.loadConfig()
	if cur, ok := m.loadInstall(); ok {
		s.Installed = true
		s.Version = cur.Version
		s.CanRollback = cur.Previous != "" && dirExists(cur.Previous)
	}
	computer, computerIssue := computerAvailable()
	browser, browserIssue := browserAvailable()
	s.ComputerIssue = computerIssue
	s.BrowserIssue = browserIssue
	s.Computer = s.Installed && cfg.Computer && computer
	s.Browser = s.Installed && cfg.Browser && browser
	if s.Installed {
		s.Issue = m.installIssue()
	}
	s.Pending = m.pendingLocked()
	return s
}

// pendingLocked lists the approvals waiting for a local decision.
func (m *Manager) pendingLocked() []Approval {
	list := []Approval{}
	for _, p := range m.pending {
		list = append(list, p.approval)
	}
	sortApprovals(list)
	return list
}

// installIssue reports why the active installation is not usable.
func (m *Manager) installIssue() string {
	cur, ok := m.loadInstall()
	if !ok {
		return ""
	}
	if !dirExists(cur.Path) {
		return "the installed Lite IO files are missing. Use Repair to restore them."
	}
	if _, err := os.Stat(filepath.Join(cur.Path, "bin", "lite-io.exe")); err != nil {
		if _, err := os.Stat(filepath.Join(cur.Path, "bin", "lite-io")); err != nil {
			return "the installed Lite IO program is missing. Use Repair to restore it."
		}
	}
	return ""
}

// Request registers one approval and waits for the local decision. The
// caller may only wait for the decision of the approval it registered.
func (m *Manager) Request(approval Approval) (<-chan bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.pending == nil {
		m.pending = map[string]*pendingAction{}
	}
	if _, exists := m.pending[approval.ID]; exists {
		return nil, errors.New("the approval already exists")
	}
	action := &pendingAction{approval: approval, decision: make(chan bool, 1)}
	m.pending[approval.ID] = action
	return action.decision, nil
}

// Decide resolves one approval. A decision is consumed, so a replay of the
// same identifier never reaches a second action.
func (m *Manager) Decide(id string, approved bool) error {
	m.mu.Lock()
	action, ok := m.pending[id]
	if ok {
		delete(m.pending, id)
	}
	m.mu.Unlock()
	if !ok {
		return errors.New("the approval is no longer waiting")
	}
	action.decision <- approved
	return nil
}

// Approve allows one pending action.
func (m *Manager) Approve(id string) error { return m.Decide(id, true) }

// Deny refuses one pending action.
func (m *Manager) Deny(id string) error { return m.Decide(id, false) }

// Release removes the approvals of one task, so a cancelled task never
// leaves a decision waiting for the user.
func (m *Manager) Release(task string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.active, task)
	for id, action := range m.pending {
		if action.approval.Task == task {
			delete(m.pending, id)
			action.decision <- false
		}
	}
}

// RegisterTask binds a cancel function to one active task for approval cleanup.
func (m *Manager) RegisterTask(task string, cancel context.CancelFunc) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.active == nil {
		m.active = map[string]context.CancelFunc{}
	}
	m.active[task] = cancel
}

// Wait blocks until the local decision of one approval arrives.
func (m *Manager) Wait(ctx context.Context, decision <-chan bool) (bool, error) {
	select {
	case approved := <-decision:
		return approved, nil
	case <-ctx.Done():
		return false, ctx.Err()
	}
}

// Configure saves the surfaces the user enabled.
func (m *Manager) Configure(computer, browser bool) (Status, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	cur, ok := m.loadInstall()
	if !ok {
		return m.statusLocked(), errors.New("install Lite IO before enabling a surface")
	}
	cfg := m.loadConfig()
	// A surface whose dependency is missing stays off. The status carries
	// the reason, so the panel can show it next to the switch.
	if computer {
		if available, _ := computerAvailable(); available {
			cfg.Computer = true
		}
	} else {
		cfg.Computer = false
	}
	if browser {
		if available, _ := browserAvailable(); available {
			cfg.Browser = true
		}
	} else {
		cfg.Browser = false
	}
	if !computer || !browser {
		m.revokeLocked()
	}
	if err := m.saveConfig(cfg); err != nil {
		return m.statusLocked(), err
	}
	_ = cur
	return m.statusLocked(), nil
}

// Check re-reads the local state without changing it.
func (m *Manager) Check() (Status, error) {
	return m.Status(), nil
}

// computerAvailable reports whether the desktop driver can be used.
func computerAvailable() (bool, string) {
	if path := os.Getenv("LITE_IO_CUA"); path != "" {
		if fileExists(path) {
			return true, ""
		}
		return false, "the Cua Driver path is not usable"
	}
	if _, err := exec.LookPath("cua-driver"); err == nil {
		return true, ""
	}
	return false, "Cua Driver is not installed. Install it and run Check again."
}

// browserAvailable reports whether the browser driver can be used.
func browserAvailable() (bool, string) {
	if _, err := exec.LookPath("node"); err != nil {
		return false, "Node.js is not installed. Install Node.js and run Check again."
	}
	if !chromeInstalled() {
		return false, "Chrome is not installed on this PC."
	}
	return true, ""
}

// chromeInstalled looks for a local Chrome program.
func chromeInstalled() bool {
	paths := []string{
		filepath.Join(os.Getenv("ProgramFiles"), "Google", "Chrome", "Application", "chrome.exe"),
		filepath.Join(os.Getenv("ProgramFiles(x86)"), "Google", "Chrome", "Application", "chrome.exe"),
		filepath.Join(os.Getenv("LOCALAPPDATA"), "Google", "Chrome", "Application", "chrome.exe"),
	}
	for _, p := range paths {
		if p != "" && fileExists(p) {
			return true
		}
	}
	return false
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func dirExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}

// hostProgram returns the installed Lite IO program of the active version.
func (m *Manager) hostProgram() (string, error) {
	cur, ok := m.loadInstall()
	if !ok {
		return "", errors.New("Lite IO is not installed")
	}
	for _, name := range []string{"lite-io.exe", "lite-io"} {
		p := filepath.Join(cur.Path, "bin", name)
		if fileExists(p) {
			return p, nil
		}
	}
	return "", errors.New("the installed Lite IO program is missing. Use Repair to restore it.")
}

// Program returns the installed Lite IO program of the active version.
func (m *Manager) Program() (string, error) { return m.hostProgram() }

func sortApprovals(list []Approval) {
	for i := 1; i < len(list); i++ {
		for j := i; j > 0 && list[j].ID < list[j-1].ID; j-- {
			list[j], list[j-1] = list[j-1], list[j]
		}
	}
}

// Revocation also stops commands already waiting on a user decision.
func (m *Manager) revokeLocked() {
	for _, cancel := range m.active {
		cancel()
	}
	for id, action := range m.pending {
		delete(m.pending, id)
		action.decision <- false
	}
}
