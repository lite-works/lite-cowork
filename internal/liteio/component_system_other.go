//go:build !windows

package liteio

func webView2InstalledVersion() string { return "" }
func wsl2Status() string               { return "unknown" }
func virtualizationStatus() string     { return "unknown" }
