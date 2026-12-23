//go:build windows

package liteio

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const uiaScript = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$code = 'using System; using System.Runtime.InteropServices; public static class LcNativeWindow { [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h); [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid); }'
Add-Type -TypeDefinition $code
$hwnd = [IntPtr]([long]$env:LC_NATIVE_HWND)
$wantPid = [uint32]$env:LC_NATIVE_PID
$actualPid = [uint32]0
if (-not [LcNativeWindow]::IsWindow($hwnd)) { throw 'selected window is no longer available' }
if ([LcNativeWindow]::GetForegroundWindow() -ne $hwnd) { throw 'selected window is no longer the foreground target' }
[void][LcNativeWindow]::GetWindowThreadProcessId($hwnd, [ref]$actualPid)
if ($actualPid -ne $wantPid) { throw 'selected window owner changed' }
$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
if (-not $root) { throw 'selected window cannot be inspected' }
$items = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
if ($items.Count -gt 1000) { throw 'selected window exposes too many controls' }
$rows = @()
foreach ($item in $items) {
  $name = [string]$item.Current.Name
  $automationId = [string]$item.Current.AutomationId
  $value = ''
  $pattern = $null
  if ($item.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) { $value = [string]$pattern.Current.Value }
  $rows += [pscustomobject]@{name=$name; automationId=$automationId; type=$item.Current.ControlType.ProgrammaticName; value=$value; enabled=$item.Current.IsEnabled}
}
$selector = [string]$env:LC_NATIVE_SELECTOR
if ($env:LC_NATIVE_ACTION -eq 'read') {
  $rows | ConvertTo-Json -Depth 4 -Compress
  exit 0
}
$matches = @($rows | Where-Object { ($selector -ne '' -and ($_.automationId -ceq $selector -or $_.name -ceq $selector)) -and $_.type -eq 'ControlType.Edit' })
if ($matches.Count -ne 1) { throw 'selector must identify one editable UI Automation field' }
$elements = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$found = $null
foreach ($item in $elements) { if (($item.Current.AutomationId -ceq $selector -or $item.Current.Name -ceq $selector) -and $item.Current.ControlType -eq [System.Windows.Automation.ControlType]::Edit) { if ($found) { throw 'selector is ambiguous' }; $found = $item } }
if (-not $found -or -not $found.Current.IsEnabled) { throw 'selected field is not enabled' }
$pattern = $null
if (-not $found.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern) -or $pattern.Current.IsReadOnly) { throw 'selected field does not support writable ValuePattern' }
$pattern.SetValue([string]$env:LC_NATIVE_VALUE)
[pscustomobject]@{name=$found.Current.Name; automationId=$found.Current.AutomationId; value=$pattern.Current.Value} | ConvertTo-Json -Depth 3 -Compress
`

// UIARead returns controls from one selected HWND, not the desktop or another
// foreground window. Callers must revalidate the selected token per operation.
func UIARead(ctx context.Context, token string) (string, error) {
	return uia(ctx, token, "read", "", "")
}

// UIAFill changes exactly one enabled Edit control through UIA ValuePattern.
func UIAFill(ctx context.Context, token, selector, value string) (string, error) {
	if strings.TrimSpace(selector) == "" || len(selector) > 256 || strings.ContainsAny(selector, "\r\n") {
		return "", errors.New("choose one exact UI Automation field")
	}
	if len(value) > 8192 {
		return "", errors.New("field value is too long")
	}
	return uia(ctx, token, "fill", selector, value)
}

func UIAVerify(ctx context.Context, token, selector, expected string) (bool, string, error) {
	if strings.TrimSpace(selector) == "" || len(expected) > 8192 {
		return false, "", errors.New("verification needs an exact field and expected value")
	}
	result, err := uia(ctx, token, "read", selector, "")
	if err != nil {
		return false, "", err
	}
	var rows []struct {
		Name  string `json:"name"`
		ID    string `json:"automationId"`
		Type  string `json:"type"`
		Value string `json:"value"`
	}
	if err = json.Unmarshal([]byte(result), &rows); err != nil {
		return false, "", errors.New("UI Automation returned invalid data")
	}
	count := 0
	matched := false
	for _, row := range rows {
		if row.Type == "ControlType.Edit" && (row.ID == selector || row.Name == selector) {
			count++
			matched = row.Value == expected

		}
	}
	if count != 1 {
		return false, "", errors.New("selector must identify one editable UI Automation field")
	}
	return matched, result, nil
}

func uia(parent context.Context, token, action, selector, value string) (string, error) {
	target, err := decodeTarget(token)
	if err != nil || target["surface"] != "desktop" {
		return "", errors.New("invalid selected desktop target")
	}
	hwnd, ok := integerTarget(target["window"])
	if !ok || hwnd == 0 {
		return "", errors.New("selected window is unavailable")
	}
	pid, ok := integerTarget(target["pid"])
	if !ok || pid == 0 {
		return "", errors.New("selected window owner is unavailable")
	}
	ctx, cancel := context.WithTimeout(parent, 12*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-Command", uiaScript)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	cmd.Env = osEnv(map[string]string{
		"LC_NATIVE_HWND": strconv.FormatInt(hwnd, 10), "LC_NATIVE_PID": strconv.FormatInt(pid, 10),
		"LC_NATIVE_ACTION": action, "LC_NATIVE_SELECTOR": selector, "LC_NATIVE_VALUE": value,
	})
	out, err := cmd.CombinedOutput()
	if err != nil {
		if ctx.Err() != nil {
			return "", errors.New("UI Automation timed out")
		}
		return "", fmt.Errorf("UI Automation refused the selected target: %s", strings.TrimSpace(string(out)))
	}
	return strings.TrimSpace(string(out)), nil
}
