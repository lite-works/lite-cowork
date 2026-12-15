//go:build !windows

package provider

import "os"

// restrictPath keeps the remembered credential readable by its owner only.
func restrictPath(path string) error {
	return os.Chmod(path, 0o600)
}

// restrictDir keeps the settings directory readable by its owner only.
func restrictDir(path string) error {
	return os.Chmod(path, 0o700)
}
