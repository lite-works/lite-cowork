//go:build windows

package liteio

import (
	"fmt"
	"golang.org/x/sys/windows"
	"unsafe"
)

type fixedFileInfo struct {
	Signature, StructVersion                                                        uint32
	FileVersionMS, FileVersionLS                                                    uint32
	ProductVersionMS, ProductVersionLS                                              uint32
	FileFlagsMask, FileFlags, FileOS, FileType, FileSubtype, FileDateMS, FileDateLS uint32
}

func executableVersion(path string) (string, error) {
	var zero windows.Handle
	size, err := windows.GetFileVersionInfoSize(path, &zero)
	if err != nil || size == 0 {
		return "", fmt.Errorf("version resource unavailable")
	}
	buffer := make([]byte, size)
	if err := windows.GetFileVersionInfo(path, 0, size, unsafe.Pointer(&buffer[0])); err != nil {
		return "", err
	}
	var info *fixedFileInfo
	var length uint32
	if err := windows.VerQueryValue(unsafe.Pointer(&buffer[0]), "\\", unsafe.Pointer(&info), &length); err != nil || info == nil || length < uint32(unsafe.Sizeof(*info)) {
		return "", fmt.Errorf("version resource invalid")
	}
	return fmt.Sprintf("%d.%d.%d", info.FileVersionMS>>16, info.FileVersionMS&0xffff, info.FileVersionLS>>16), nil
}
