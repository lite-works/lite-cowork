//go:build !windows

package main

// Only the Windows installer replaces running executables.
func waitForExit(pid int) error { return nil }
