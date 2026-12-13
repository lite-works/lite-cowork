//go:build !windows

package vault

import "errors"

func dpapiUnprotect([]byte) ([]byte, error) {
	return nil, errors.New("DPAPI credential cache is supported on Windows only")
}

func dpapiProtect([]byte) ([]byte, error) {
	return nil, errors.New("DPAPI credential cache is supported on Windows only")
}
