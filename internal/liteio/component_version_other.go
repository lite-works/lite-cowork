//go:build !windows

package liteio

import "fmt"

func executableVersion(string) (string, error) {
	return "", fmt.Errorf("version resources are unavailable")
}
