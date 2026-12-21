// Package checkscript proves that the check script of the repository stops
// on every failing native command and reports a failing exit code.
package checkscript

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
)

// root returns the root of the repository.
func root(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("the location of the test is unknown")
	}
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", ".."))
}

// script returns the path of the check script.
func script(t *testing.T) string {
	t.Helper()
	return filepath.Join(root(t), "tests", "check.ps1")
}

// shell returns a PowerShell that can run the check script.
func shell(t *testing.T) string {
	t.Helper()
	for _, name := range []string{"pwsh", "powershell"} {
		if path, err := exec.LookPath(name); err == nil {
			return path
		}
	}
	t.Skip("no PowerShell runs on this host")
	return ""
}

// run executes the check script and returns its output and its exit code.
func run(t *testing.T, path string, arguments ...string) (string, int) {
	t.Helper()
	command := exec.Command(shell(t), append([]string{"-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path}, arguments...)...)
	output, err := command.CombinedOutput()
	if err == nil {
		return string(output), 0
	}
	var exit *exec.ExitError
	if !errors.As(err, &exit) {
		t.Fatalf("the check script did not run: %v", err)
	}
	return string(output), exit.ExitCode()
}

// The check script stops on a native command that fails and reports a
// failing exit code. The seam of the script runs that command on purpose.
func TestCheckScriptStopsOnAFailingNativeCommand(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("the check script runs on Windows")
	}
	output, code := run(t, script(t), "-SelfTestNativeFailure")
	if code == 0 {
		t.Fatalf("the check script passed a failing native command with the exit code %d: %s", code, output)
	}
	if !strings.Contains(output, "exit code") {
		t.Fatalf("the check script did not report the exit code of the failing command: %s", output)
	}
}

// The step that runs the Go tests stops the script when the tests fail. The
// copy of the script keeps every other step of the real script, so the
// failure travels through the same path as a real failing test run.
func TestCheckScriptStopsOnAFailingGoTestStep(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("the check script runs on Windows")
	}
	content, err := os.ReadFile(script(t))
	if err != nil {
		t.Fatalf("the check script cannot be read: %v", err)
	}
	probe := strings.Replace(string(content), "Invoke-Native 'go' 'test' '-count=1' '-timeout=3m' './...'", "Invoke-Native 'cmd.exe' '/c' 'exit 3'", 1)
	if probe == string(content) {
		t.Fatal("the step that runs the Go tests is not in the check script")
	}
	// The copy has to live beside the original, so the script keeps the
	// repository root as its working directory.
	path := filepath.Join(filepath.Dir(script(t)), "check_probe_failing_go_test.ps1")
	if err := os.WriteFile(path, []byte(probe), 0o644); err != nil {
		t.Fatalf("the probe of the check script cannot be written: %v", err)
	}
	t.Cleanup(func() { _ = os.Remove(path) })

	output, code := run(t, path, "-SkipWebBuild")
	if code == 0 {
		t.Fatalf("the check script passed a failing Go test step with the exit code %d: %s", code, output)
	}
	if !strings.Contains(output, "exit code") {
		t.Fatalf("the check script did not report the exit code of the failing command: %s", output)
	}
}

// Every native command of the check script runs through the guard, so a
// failing command cannot pass unnoticed.
func TestCheckScriptGuardsEveryNativeCommand(t *testing.T) {
	content, err := os.ReadFile(script(t))
	if err != nil {
		t.Fatalf("the check script cannot be read: %v", err)
	}
	pattern := regexp.MustCompile(`(?m)^[ \t]*(node|go|npm|git|docker|python)[ \t]`)
	for _, match := range pattern.FindAllString(string(content), -1) {
		t.Errorf("the check script runs a native command without the guard: %q", strings.TrimSpace(match))
	}
}
