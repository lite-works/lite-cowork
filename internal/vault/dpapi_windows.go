//go:build windows

package vault

import (
	"errors"
	"runtime"
	"syscall"
	"unsafe"
)

type dataBlob struct {
	cbData uint32
	pbData *byte
}

var (
	crypt32       = syscall.NewLazyDLL("crypt32.dll")
	kernel32      = syscall.NewLazyDLL("kernel32.dll")
	protectProc   = crypt32.NewProc("CryptProtectData")
	unprotectProc = crypt32.NewProc("CryptUnprotectData")
	localFreeProc = kernel32.NewProc("LocalFree")
)

var vaultEntropy = []byte("lile:openrouter:v1")

func dpapiProtect(plain []byte) ([]byte, error) {
	if len(plain) == 0 {
		return nil, errors.New("empty DPAPI plaintext")
	}
	input := dataBlob{cbData: uint32(len(plain)), pbData: &plain[0]}
	entropy := dataBlob{cbData: uint32(len(vaultEntropy)), pbData: &vaultEntropy[0]}
	var output dataBlob
	r1, _, callErr := protectProc.Call(
		uintptr(unsafe.Pointer(&input)),
		0, // description
		uintptr(unsafe.Pointer(&entropy)),
		0, // reserved
		0, // prompt structure
		0, // flags: current user, no UI
		uintptr(unsafe.Pointer(&output)),
	)
	runtime.KeepAlive(plain)
	runtime.KeepAlive(vaultEntropy)
	if r1 == 0 {
		return nil, callErr
	}
	defer localFreeProc.Call(uintptr(unsafe.Pointer(output.pbData)))
	if output.pbData == nil || output.cbData == 0 || output.cbData > 1<<20 {
		return nil, errors.New("invalid DPAPI ciphertext size")
	}
	return append([]byte(nil), unsafe.Slice(output.pbData, output.cbData)...), nil
}

func dpapiUnprotect(protected []byte) ([]byte, error) {
	if len(protected) == 0 {
		return nil, errors.New("empty DPAPI data")
	}
	input := dataBlob{cbData: uint32(len(protected)), pbData: &protected[0]}
	entropy := dataBlob{cbData: uint32(len(vaultEntropy)), pbData: &vaultEntropy[0]}
	var output dataBlob
	r1, _, callErr := unprotectProc.Call(
		uintptr(unsafe.Pointer(&input)),
		0, // description
		uintptr(unsafe.Pointer(&entropy)),
		0, // reserved
		0, // prompt structure
		0, // flags: current user, no UI
		uintptr(unsafe.Pointer(&output)),
	)
	runtime.KeepAlive(protected)
	runtime.KeepAlive(vaultEntropy)
	if r1 == 0 {
		return nil, callErr
	}
	defer localFreeProc.Call(uintptr(unsafe.Pointer(output.pbData)))
	if output.pbData == nil || output.cbData == 0 || output.cbData > 1<<20 {
		return nil, errors.New("invalid DPAPI plaintext size")
	}
	plain := unsafe.Slice(output.pbData, output.cbData)
	return append([]byte(nil), plain...), nil
}
