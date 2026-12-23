//go:build windows

package liteio

import (
	"os"
	"path/filepath"

	"golang.org/x/sys/windows/registry"
)

func webView2InstalledVersion() string {
	keyPath := `SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}`
	for _, item := range []struct {
		root registry.Key
		view uint32
	}{{registry.LOCAL_MACHINE, registry.WOW64_32KEY}, {registry.CURRENT_USER, registry.WOW64_32KEY}, {registry.LOCAL_MACHINE, registry.WOW64_64KEY}, {registry.CURRENT_USER, registry.WOW64_64KEY}} {
		k, err := registry.OpenKey(item.root, keyPath, registry.QUERY_VALUE|item.view)
		if err != nil {
			continue
		}
		v, _, err := k.GetStringValue("pv")
		_ = k.Close()
		if err == nil && v != "" && v != "0.0.0.0" {
			return v
		}
	}
	return ""
}
func wsl2Status() string {
	root := os.Getenv("SystemRoot")
	if root == "" {
		return "unknown"
	}
	if _, err := os.Stat(filepath.Join(root, "System32", "wsl.exe")); err != nil {
		return "missing"
	}
	return "unknown"
}
func virtualizationStatus() string { return "unknown" }
