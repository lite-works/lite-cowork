//go:build !windows

package liteio

import (
	"context"
	"errors"
)

func UIARead(context.Context, string) (string, error) {
	return "", errors.New("Windows UI Automation is unavailable on this platform")
}
func UIAFill(context.Context, string, string, string) (string, error) {
	return "", errors.New("Windows UI Automation is unavailable on this platform")
}
func UIAVerify(context.Context, string, string, string) (bool, string, error) {
	return false, "", errors.New("Windows UI Automation is unavailable on this platform")
}
