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
	docker := Component{ID: "docker", Name: "Docker", Status: "missing", Required: true, Reason: "Docker CLI was not found in a trusted installation location."}

	r.ChromePath = m.findExecutable(executableName("chrome"), chromeInstallCandidates())
	if r.ChromePath != "" {
		chrome.Version, _ = executableVersion(r.ChromePath)
		chrome.Status, chrome.Reason = componentVersionState(chrome.Version, chromeMinimumVersion, "Chrome 144 or later is required for the autoConnect browser flow.")
	}
	r.NodePath = m.findExecutable(executableName("node"), nodeInstallCandidates())
	if r.NodePath != "" {
		node.Version, _ = executableVersion(r.NodePath)
		node.Status, node.Reason = nodeVersionState(node.Version)
	}

	if packageRoot := m.findChromePackage(); packageRoot != "" {
		metadata, entry, err := readChromePackage(packageRoot)
		if err != nil {
			chromeMCP.Status = "incompatible"
			chromeMCP.Reason = "The Chrome DevTools MCP package identity or entry point is invalid."
		} else {
			chromeMCP.Version = metadata.Version
			chromeMCP.Status, chromeMCP.Reason = componentVersionState(metadata.Version, chromeMCPMinimum, "Chrome DevTools MCP 1.17.0 or later is required.")
			if chromeMCP.Status == "ready" {
				r.ChromeCLI = entry
			}
		}
	}

	r.WindowsMCP = m.findExecutable(executableName("windows-mcp"), windowsMCPInstallCandidates())
	if r.WindowsMCP != "" {
		windowsMCP.Version = windowsMCPInstalledVersion(r.WindowsMCP)
		windowsMCP.Status, windowsMCP.Reason = componentVersionState(windowsMCP.Version, windowsMCPMinimum, "Windows MCP 0.9.1 or later is required.")
	}
	r.DockerPath = m.findExecutable(executableName("docker"), dockerInstallCandidates())
	if r.DockerPath != "" {
		docker.Version, _ = executableVersion(r.DockerPath)
		docker.Status, docker.Reason = componentVersionState(docker.Version, dockerMinimum, "Docker CLI 20.10 or later is required for isolated work tasks.")
	}

	if chromeMCP.Status == "ready" && node.Status != "ready" {
		chromeMCP.Reason = "The package is installed; a compatible Node.js installation is required to run it."
	}
	if chromeMCP.Status == "ready" && chrome.Status != "ready" {
		chromeMCP.Reason = "The package is installed; Google Chrome 144 or later is required for autoConnect."
	}
	r.Components = []Component{chrome, node, chromeMCP, windowsMCP, docker}
	return r
}

func (m *NativeManager) findExecutable(name string, known []string) string {
	candidates := append([]string(nil), known...)
	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		if filepath.IsAbs(dir) {
			candidates = append(candidates, filepath.Join(dir, name))
		}
	}
	seen := map[string]bool{}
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
		if info, err := os.Stat(abs); err == nil && info.Mode().IsRegular() {
			return abs
		}
	}
	return ""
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

func (m *NativeManager) findChromePackage() string {
	for _, root := range chromePackageCandidates() {
		abs, err := filepath.Abs(root)
		if err != nil || !m.trustedPath(filepath.Join(abs, "package.json")) {
			continue
		}
		if info, err := os.Stat(filepath.Join(abs, "package.json")); err == nil && info.Mode().IsRegular() {
			return abs
		}
	}
	return ""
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
			paths = append(paths, filepath.Join(root, "uv", "tools", "windows-mcp", "Scripts", "windows-mcp.exe"))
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
