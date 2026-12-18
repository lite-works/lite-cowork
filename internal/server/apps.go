package server

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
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
