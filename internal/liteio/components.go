package liteio

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

const (
	chromeMinimumVersion = "144.0.0"
	nodeMinimumVersion20 = "20.19.0"
	nodeMinimumVersion22 = "22.12.0"
	chromeMCPMinimum     = "1.17.0"
	windowsMCPMinimum    = "0.9.1"
	dockerMinimum        = "20.10.0"
)

type Component struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Status   string `json:"status"`
	Version  string `json:"version"`
	Required bool   `json:"required"`
	Reason   string `json:"reason"`
}

type nativeRuntime struct {
	Components []Component
	ChromePath string
	NodePath   string
	ChromeCLI  string
	WindowsMCP string
	DockerPath string
}

type packageMetadata struct {
	Name    string            `json:"name"`
	Version string            `json:"version"`
	Bin     map[string]string `json:"bin"`
}

func componentByID(components []Component, id string) (Component, bool) {
	for _, component := range components {
		if component.ID == id {
			return component, true
		}
	}
	return Component{}, false
}

// Components performs filesystem and metadata checks only. It never starts
// Node, an MCP server, Chrome, Docker, or a package manager.
func (m *NativeManager) Components() []Component { return m.inspect().Components }

func (m *NativeManager) inspect() nativeRuntime {
	r := nativeRuntime{}
	chrome := Component{ID: "chrome", Name: "Google Chrome", Status: "missing", Reason: "Chrome was not found in a trusted installation location."}
	node := Component{ID: "node", Name: "Node.js", Status: "missing", Reason: "Node.js was not found in a trusted installation location."}
	chromeMCP := Component{ID: "chrome-mcp", Name: "Chrome DevTools MCP", Status: "missing", Reason: "The Chrome DevTools MCP package was not found in a trusted global npm location."}
	windowsMCP := Component{ID: "windows-mcp", Name: "Windows MCP", Status: "missing", Reason: "Windows MCP was not found in a trusted Python or uv tool installation."}
	docker := Component{ID: "docker", Name: "Docker", Status: "missing", Required: false, Reason: "Docker is only needed for isolated task runs."}
	webview := Component{ID: "webview2", Name: "Microsoft WebView2 Runtime", Status: "missing", Required: true, Reason: "Microsoft WebView2 Evergreen Runtime is required by the desktop app."}
	if v := webView2InstalledVersion(); v != "" {
		webview.Version = v
		webview.Status = "ready"
		webview.Reason = "Microsoft WebView2 Evergreen Runtime is installed."
	}
	wsl := Component{ID: "wsl2", Name: "WSL 2", Status: wsl2Status(), Required: false, Reason: "WSL 2 status may need manual review."}
	virtualization := Component{ID: "virtualization", Name: "Virtualization", Status: virtualizationStatus(), Required: false, Reason: "Virtualization status may need manual review."}

	r.ChromePath, chrome.Version, chrome.Status, chrome.Reason = m.findVersionedExecutable(executableName("chrome"), chromeInstallCandidates(), executableVersion, func(v string) (string, string) {
		return componentVersionState(v, chromeMinimumVersion, "Chrome 144 or later is required for the autoConnect browser flow.")
	})
	r.NodePath, node.Version, node.Status, node.Reason = m.findVersionedExecutable(executableName("node"), nodeInstallCandidates(), executableVersion, func(v string) (string, string) {
		return nodeVersionState(v)
	})

	r.ChromeCLI, chromeMCP.Version, chromeMCP.Status, chromeMCP.Reason = m.findCompatibleChromePackage()

	r.WindowsMCP, windowsMCP.Version, windowsMCP.Status, windowsMCP.Reason = m.findVersionedExecutable(executableName("windows-mcp"), windowsMCPInstallCandidates(), func(path string) (string, error) {
		return windowsMCPInstalledVersion(path), nil
	}, func(v string) (string, string) {
		return componentVersionState(v, windowsMCPMinimum, "Windows MCP 0.9.1 or later is required.")
	})
	r.DockerPath, docker.Version, docker.Status, docker.Reason = m.findVersionedExecutable(executableName("docker"), dockerInstallCandidates(), executableVersion, func(v string) (string, string) {
		return componentVersionState(v, dockerMinimum, "Docker CLI 20.10 or later is required for isolated work tasks.")
	})

	if chromeMCP.Status == "ready" && node.Status != "ready" {
		chromeMCP.Reason = "The package is installed; a compatible Node.js installation is required to run it."
	}
	if chromeMCP.Status == "ready" && chrome.Status != "ready" {
		chromeMCP.Reason = "The package is installed; Google Chrome 144 or later is required for autoConnect."
	}
	r.Components = []Component{chrome, node, chromeMCP, windowsMCP, docker, webview, wsl, virtualization}
	return r
}

func (m *NativeManager) findExecutable(name string, known []string) string {
	for _, abs := range m.executableCandidates(name, known) {
		if info, err := os.Stat(abs); err == nil && info.Mode().IsRegular() {
			return abs
		}
	}
	return ""
}

func (m *NativeManager) executableCandidates(name string, known []string) []string {
	candidates := append([]string(nil), known...)
	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		if filepath.IsAbs(dir) {
			candidates = append(candidates, filepath.Join(dir, name))
		}
	}
	seen := map[string]bool{}
	valid := make([]string, 0, len(candidates))
	for _, candidate := range candidates {
		if !filepath.IsAbs(candidate) {
			continue
		}
		abs, err := filepath.Abs(candidate)
		if err != nil {
			continue
		}
		abs = filepath.Clean(abs)
		key := strings.ToLower(abs)
		if seen[key] || !m.trustedPath(abs) {
			continue
		}
		seen[key] = true
		valid = append(valid, abs)
	}
	return valid
}

func (m *NativeManager) findVersionedExecutable(name string, known []string, version func(string) (string, error), classify func(string) (string, string)) (path, foundVersion, foundStatus, foundReason string) {
	return chooseVersionedCandidate(m.executableCandidates(name, known), func(candidate string) (string, error) {
		if info, err := os.Stat(candidate); err != nil || !info.Mode().IsRegular() {
			return "", os.ErrNotExist
		}
		return version(candidate)
	}, classify)
}

func chooseVersionedCandidate(candidates []string, version func(string) (string, error), classify func(string) (string, string)) (path, foundVersion, foundStatus, foundReason string) {
	for _, candidate := range candidates {
		got, err := version(candidate)
		if err != nil {
			got = ""
		}
		status, reason := classify(got)
		if path == "" || status == "ready" {
			path, foundVersion, foundStatus, foundReason = candidate, got, status, reason
		}
		if status == "ready" {
			return path, foundVersion, foundStatus, foundReason
		}
	}
	return
}

func (m *NativeManager) findCompatibleChromePackage() (entry, version, status, reason string) {
	status = "missing"
	reason = "The Chrome DevTools MCP package was not found in a trusted global npm location."
	found := false
	for _, root := range m.chromePackageCandidates() {
		metadata, candidateEntry, err := readChromePackage(root)
		if err != nil {
			if !found {
				status, reason, found = "incompatible", "The Chrome DevTools MCP package identity or entry point is invalid.", true
			}
			continue
		}
		candidateStatus, candidateReason := componentVersionState(metadata.Version, chromeMCPMinimum, "Chrome DevTools MCP 1.17.0 or later is required.")
		if !found || candidateStatus == "ready" {
			entry, version, status, reason, found = candidateEntry, metadata.Version, candidateStatus, candidateReason, true
		}
		if candidateStatus == "ready" {
			return
		}
	}
	return
}

func (m *NativeManager) trustedPath(path string) bool {
	abs, err := filepath.Abs(path)
	if err != nil || !filepath.IsAbs(abs) {
		return false
	}
	if canonical, err := filepath.EvalSymlinks(abs); err == nil {
		abs = canonical
	}
	for _, root := range []string{m.installRoot, m.workingDir} {
		if root != "" && pathWithin(abs, root) {
			return false
		}
	}
	return true
}

func (m *NativeManager) chromePackageCandidates() []string {
	var roots []string
	seen := map[string]bool{}
	for _, root := range chromePackageCandidates() {
		abs, err := filepath.Abs(root)
		if err != nil || !m.trustedPath(filepath.Join(abs, "package.json")) {
			continue
		}
		if info, err := os.Stat(filepath.Join(abs, "package.json")); err == nil && info.Mode().IsRegular() {
			key := strings.ToLower(filepath.Clean(abs))
			if !seen[key] {
				seen[key] = true
				roots = append(roots, abs)
			}
		}
	}
	return roots
}

func readChromePackage(root string) (packageMetadata, string, error) {
	var metadata packageMetadata
	data, err := os.ReadFile(filepath.Join(root, "package.json"))
	if err != nil || json.Unmarshal(data, &metadata) != nil || metadata.Name != "chrome-devtools-mcp" {
		return metadata, "", fmt.Errorf("invalid Chrome DevTools MCP package metadata")
	}
	rel := filepath.Clean(metadata.Bin["chrome-devtools-mcp"])
	if rel == "." || rel == "" || filepath.IsAbs(rel) {
		return metadata, "", fmt.Errorf("invalid Chrome DevTools MCP package entry")
	}
	entry := filepath.Join(root, rel)
	if !pathWithin(entry, root) {
		return metadata, "", fmt.Errorf("Chrome DevTools MCP entry escapes package")
	}
	info, err := os.Stat(entry)
	if err != nil || !info.Mode().IsRegular() || filepath.Ext(entry) != ".js" {
		return metadata, "", fmt.Errorf("Chrome DevTools MCP entry is missing")
	}
	return metadata, entry, nil
}

func windowsMCPInstalledVersion(executable string) string {
	marker := filepath.Join(filepath.Dir(executable), "VERSIONS.txt")
	if data, err := os.ReadFile(marker); err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			if strings.HasPrefix(line, "Windows MCP:") {
				fields := strings.Fields(strings.TrimSpace(strings.TrimPrefix(line, "Windows MCP:")))
				if len(fields) > 0 {
					return fields[0]
				}
			}
		}
	}
	venv := filepath.Dir(filepath.Dir(executable))
	site := filepath.Join(venv, "Lib", "site-packages")
	matches, _ := filepath.Glob(filepath.Join(site, "windows_mcp-*.dist-info", "METADATA"))
	for _, file := range matches {
		data, err := os.ReadFile(file)
		if err != nil {
			continue
		}
		name, version := metadataNameVersion(string(data))
		if strings.EqualFold(name, "windows-mcp") && version != "" {
			return version
		}
	}
	return ""
}
func metadataNameVersion(text string) (string, string) {
	name, version := "", ""
	for _, line := range strings.Split(text, "\n") {
		key, value, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(key)) {
		case "name":
			name = strings.TrimSpace(value)
		case "version":
			version = strings.TrimSpace(value)
		}
	}
	return name, version
}

type numericVersion struct{ major, minor, patch int }

func parseVersion(text string) (numericVersion, bool) {
	text = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(text), "v"))
	parts := strings.SplitN(text, ".", 4)
	if len(parts) < 2 {
		return numericVersion{}, false
	}
	values := [3]int{}
	for i := 0; i < len(parts) && i < 3; i++ {
		digits := parts[i]
		for j, c := range digits {
			if c < '0' || c > '9' {
				digits = digits[:j]
				break
			}
		}
		if digits == "" {
			return numericVersion{}, false
		}
		value, err := strconv.Atoi(digits)
		if err != nil {
			return numericVersion{}, false
		}
		values[i] = value
	}
	return numericVersion{major: values[0], minor: values[1], patch: values[2]}, true
}

func atLeast(got, minimum string) bool {
	a, okA := parseVersion(got)
	b, okB := parseVersion(minimum)
	if !okA || !okB {
		return false
	}
	if a.major != b.major {
		return a.major > b.major
	}
	if a.minor != b.minor {
		return a.minor > b.minor
	}
	return a.patch >= b.patch
}

func componentVersionState(version, minimum, reason string) (string, string) {
	if version == "" {
		return "unknown", "The component is present, but its version metadata could not be read."
	}
	if !atLeast(version, minimum) {
		return "incompatible", reason
	}
	return "ready", "Installed component identity and version are compatible."
}

func nodeVersionState(version string) (string, string) {
	parsed, ok := parseVersion(version)
	if !ok {
		return "unknown", "Node.js is present, but its version metadata could not be read."
	}
	compatible := parsed.major >= 23 || parsed.major == 22 && atLeast(version, nodeMinimumVersion22) || parsed.major == 20 && atLeast(version, nodeMinimumVersion20)
	if !compatible {
		return "incompatible", "Chrome DevTools MCP requires Node.js 20.19+, 22.12+, or 23+."
	}
	return "ready", "Installed Node.js identity and version are compatible."
}

func pathWithin(path, root string) bool {
	pathAbs, errPath := filepath.Abs(path)
	rootAbs, errRoot := filepath.Abs(root)
	if errPath != nil || errRoot != nil {
		return false
	}
	rel, err := filepath.Rel(rootAbs, pathAbs)
	if err != nil || rel == "." {
		return err == nil
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func executableName(name string) string {
	if runtime.GOOS == "windows" && !strings.HasSuffix(strings.ToLower(name), ".exe") {
		return name + ".exe"
	}
	return name
}

func chromeInstallCandidates() []string {
	var paths []string
	for _, root := range []string{os.Getenv("ProgramFiles"), os.Getenv("ProgramFiles(x86)"), os.Getenv("LOCALAPPDATA")} {
		if root != "" {
			paths = append(paths, filepath.Join(root, "Google", "Chrome", "Application", "chrome.exe"))
		}
	}
	return paths
}

func nodeInstallCandidates() []string {
	var paths []string
	if root := os.Getenv("LOCALAPPDATA"); root != "" {
		paths = append(paths, filepath.Join(root, "LiteCowork", "Dependencies", "current", "node.exe"))
	}
	for _, root := range []string{os.Getenv("ProgramFiles"), os.Getenv("ProgramFiles(x86)")} {
		if root != "" {
			paths = append(paths, filepath.Join(root, "nodejs", "node.exe"))
		}
	}
	if root := os.Getenv("LOCALAPPDATA"); root != "" {
		paths = append(paths, filepath.Join(root, "Programs", "nodejs", "node.exe"))
	}
	return paths
}

func windowsMCPInstallCandidates() []string {
	paths := []string{}
	profile := os.Getenv("USERPROFILE")
	for _, root := range []string{os.Getenv("LOCALAPPDATA"), os.Getenv("APPDATA")} {
		if root != "" {
			paths = append(paths, filepath.Join(root, "LiteCowork", "Dependencies", "current", "windows-mcp.exe"), filepath.Join(root, "uv", "tools", "windows-mcp", "Scripts", "windows-mcp.exe"))
		}
	}
	if profile != "" {
		paths = append(paths,
			filepath.Join(profile, ".local", "bin", "windows-mcp.exe"),
			filepath.Join(profile, ".local", "share", "uv", "tools", "windows-mcp", "Scripts", "windows-mcp.exe"),
		)
	}
	return paths
}

func dockerInstallCandidates() []string {
	paths := []string{}
	for _, root := range []string{os.Getenv("ProgramFiles"), os.Getenv("ProgramFiles(x86)")} {
		if root != "" {
			paths = append(paths, filepath.Join(root, "Docker", "Docker", "resources", "bin", "docker.exe"))
		}
	}
	return paths
}

func chromePackageCandidates() []string {
	roots := []string{}
	if root := os.Getenv("LOCALAPPDATA"); root != "" {
		roots = append(roots, filepath.Join(root, "LiteCowork", "Dependencies", "current", "chrome-devtools", "node_modules", "chrome-devtools-mcp"))
	}
	for _, root := range []string{os.Getenv("APPDATA"), os.Getenv("LOCALAPPDATA")} {
		if root != "" {
			roots = append(roots, filepath.Join(root, "npm", "node_modules", "chrome-devtools-mcp"))
		}
	}
	if prefix := os.Getenv("NPM_CONFIG_PREFIX"); filepath.IsAbs(prefix) {
		roots = append(roots, filepath.Join(prefix, "node_modules", "chrome-devtools-mcp"))
	}
	if root := os.Getenv("ProgramFiles"); root != "" {
		roots = append(roots, filepath.Join(root, "nodejs", "node_modules", "chrome-devtools-mcp"))
	}
	return roots
}
