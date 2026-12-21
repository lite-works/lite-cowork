//go:build !windows

package server

import "errors"

func stopApps()            {}
func armApps(string) error { return errors.New("Windows required") }
