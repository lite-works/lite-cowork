//go:build !windows

package server

func confirmMCPWrite(string, string, string) bool { return false }
