package server

import (
	"golang.org/x/sys/windows"
	"net"
	"os"
	"path/filepath"
	"strings"
)

func pipeName() string {
	u, _ := windows.GetCurrentProcessToken().GetTokenUser()
	return `\\.\pipe\LiteCowork-v1-` + u.User.Sid.String()
}
func validPeer(c net.Conn) bool {
	f, ok := c.(interface{ Fd() uintptr })
	if !ok {
		return false
	}
	var pid uint32
	if windows.GetNamedPipeClientProcessId(windows.Handle(f.Fd()), &pid) != nil {
		return false
	}
	h, e := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if e != nil {
		return false
	}
	defer windows.CloseHandle(h)
	buf := make([]uint16, 32768)
	n := uint32(len(buf))
	if windows.QueryFullProcessImageName(h, 0, &buf[0], &n) != nil {
		return false
	}
	return strings.EqualFold(windows.UTF16ToString(buf[:n]), filepath.Join(os.Getenv("LOCALAPPDATA"), "Programs", "lite-cowork-apps", "lile.exe"))
}
