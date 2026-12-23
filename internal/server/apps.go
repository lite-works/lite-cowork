package server

import (
	"crypto/rand"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

func resources(name string) string {
	exe, _ := os.Executable()
	return filepath.Join(filepath.Dir(exe), name)
}

// Discovery is local and passive. Only a user action starts the optional suite.
// The HTTP client cannot supply a path, arguments, or an executable.
func appsLauncher() string {
	root := os.Getenv("LOCALAPPDATA")
	if !filepath.IsAbs(root) {
		return ""
	}
	dir := filepath.Join(root, "Programs", "lite-cowork-apps")
	launcher := filepath.Join(dir, "lile-launcher.exe")
	st, err := os.Lstat(launcher)
	if err != nil || !st.Mode().IsRegular() {
		return ""
	}
	version, err := os.ReadFile(filepath.Join(dir, "launcher.version"))
	if err != nil || strings.TrimSpace(string(version)) != "1" {
		return ""
	}
	return launcher
}

func validPackagePath(name string) bool {
	ext := strings.ToLower(filepath.Ext(name))
	if !filepath.IsAbs(name) || strings.HasPrefix(name, `\\`) || (ext != ".liteapp" && ext != ".lileapp") {
		return false
	}
	st, e := os.Lstat(name)
	return e == nil && st.Mode().IsRegular() && st.Size() > 0 && st.Size() <= 96<<20
}

// Desktop launches stay in the workspace that authenticated the request.
// Older hosts without a manager callback may still use the companion.
func (a *App) openInstalledApp(id string) error {
	if a.OpenManager == nil {
		return openApps(id)
	}
	target, err := managerTarget(id, "")
	if err != nil {
		return err
	}
	return a.openManager(target)
}

func openApps(id string) error {
	exe := appsLauncher()
	if exe == "" {
		return errors.New("Lite Cowork Apps is unavailable")
	}
	if err := armApps(id); err != nil {
		return err
	}
	cmd := exec.Command(exe)
	cmd.Dir = filepath.Dir(exe)
	// Never let the companion inherit a development port or the core's data.
	for _, variable := range os.Environ() {
		name, _, _ := strings.Cut(variable, "=")
		if !strings.HasPrefix(strings.ToUpper(name), "LILE_") {
			cmd.Env = append(cmd.Env, variable)
		}
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	go cmd.Wait()
	return nil
}

// A single-use ticket binds a new Lite App Manager window to the requested
// application or package. The ticket lives in memory only, expires on its
// own and is consumed by the first claim, so a value that was copied out of
// the host cannot open a second window.
func (a *App) openManager(target string) error {
	if a.OpenManager == nil {
		return errors.New("Lite App Manager requires the desktop host")
	}
	ticket := rand.Text()
	a.appLaunches.Store(ticket, target)
	if err := a.OpenManager(ticket); err != nil {
		a.appLaunches.Delete(ticket)
		return err
	}
	time.AfterFunc(time.Minute, func() { a.appLaunches.Delete(ticket) })
	return nil
}

// managerTarget validates the request of the manager window. An empty target
// opens the library, an application id opens that application and a package
// path opens the review of that signed package.
func managerTarget(appID, pkg string) (string, error) {
	return managerTargetMode(appID, pkg, false)
}

func managerTargetMode(appID, pkg string, standalone bool) (string, error) {
	if pkg != "" {
		if !validPackagePath(pkg) {
			return "", errors.New("invalid LiteApp package")
		}
		return "file:" + pkg, nil
	}
	if appID != "" {
		if !appKey.MatchString(appID) {
			return "", errors.New("invalid app ID")
		}
		if appHash(appID) == "" {
			return "", errors.New("reinstall this app from its signed package")
		}
		if standalone {
			return "standalone:" + appID, nil
		}
		return appID, nil
	}
	return "", nil
}
