//go:build windows

package server

import (
	"encoding/json"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	user32                = windows.NewLazySystemDLL("user32.dll")
	procMessageBoxTimeout = user32.NewProc("MessageBoxTimeoutW")
	procOpenInputDesktop  = user32.NewProc("OpenInputDesktop")
	procCloseDesktop      = user32.NewProc("CloseDesktop")
)

func confirmMCPWrite(appID, toolName, preview string) bool {
	var session uint32
	if windows.ProcessIdToSessionId(windows.GetCurrentProcessId(), &session) != nil || session == 0 {
		return false
	}
	desktop, _, _ := procOpenInputDesktop.Call(0, 0, 0x00000100 /* DESKTOP_SWITCHDESKTOP */)
	if desktop == 0 {
		return false
	}
	defer procCloseDesktop.Call(desktop)
	var display mcpConfirmationDisplay
	if json.Unmarshal([]byte(preview), &display) != nil || display.Title == "" || display.Message == "" {
		return false
	}
	if len(display.Message) > 1800 {
		return false
	}
	body, err := windows.UTF16PtrFromString(display.Message)
	if err != nil {
		return false
	}
	title, err := windows.UTF16PtrFromString(display.Title)
	if err != nil {
		return false
	}
	answer, _, err := procMessageBoxTimeout.Call(0, uintptr(unsafe.Pointer(body)), uintptr(unsafe.Pointer(title)), uintptr(windows.MB_YESNO|windows.MB_ICONWARNING|windows.MB_DEFBUTTON2|windows.MB_SETFOREGROUND), 0, 30000)
	return answer == 6 && (err == nil || err == windows.ERROR_SUCCESS) // IDYES
}
