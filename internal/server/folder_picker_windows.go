package server

import (
	"errors"
	"fmt"
	"os"
	"runtime"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	classContextInprocServer  = 1
	coinitApartmentThreaded   = 0x2
	coinitDisableOle1DDE      = 0x4
	fileOpenDialogPickFolders = 0x20
	fileOpenDialogForceFS     = 0x40
	sigdnFileSystemPath       = 0x80058000
	hresultCancelled          = 0x800704C7

	fileDialogShow       = 3
	fileDialogSetOptions = 9
	fileDialogGetOptions = 10
	fileDialogSetTitle   = 18
	fileDialogGetResult  = 20
	// IShellItem inherits IUnknown, then BindToHandler, GetParent, GetDisplayName.
	shellItemGetDisplayName = 5
	unknownRelease          = 2
)

// skillFolderPickerTitle names the requirement that makes the selection
// usable as a skill, so the user is not left guessing in the dialog.
const skillFolderPickerTitle = "Choose a skill folder (it must contain a SKILL.md file)"

type fileOpenDialog struct {
	vtable *[21]uintptr
}

type shellItem struct {
	vtable *[shellItemGetDisplayName + 1]uintptr
}

type folderPickerHRESULTError struct {
	operation string
	code      uint32
}

func (err folderPickerHRESULTError) Error() string {
	return fmt.Sprintf("%s failed (HRESULT 0x%08X)", err.operation, err.code)
}

func folderPickerResult(showHRESULT, selectionHRESULT uint32, path string) (string, error) {
	if showHRESULT == hresultCancelled {
		return "", errFolderPickerCancelled
	}
	if int32(showHRESULT) < 0 {
		return "", folderPickerHRESULTError{operation: "IFileOpenDialog.Show", code: showHRESULT}
	}
	if int32(selectionHRESULT) < 0 {
		return "", folderPickerHRESULTError{operation: "IFileOpenDialog.GetResult/GetDisplayName", code: selectionHRESULT}
	}
	if path == "" {
		return "", errors.New("IFileOpenDialog returned an empty filesystem path")
	}
	return path, nil
}

func callFolderPickerCOM(vtable []uintptr, object unsafe.Pointer, slot int, args ...uintptr) uint32 {
	parameters := make([]uintptr, 1, len(args)+1)
	parameters[0] = uintptr(object)
	parameters = append(parameters, args...)
	result, _, _ := syscall.SyscallN(vtable[slot], parameters...)
	runtime.KeepAlive(object)
	runtime.KeepAlive(vtable)
	return uint32(result)
}

func releaseFolderPickerCOM(vtable []uintptr, object unsafe.Pointer) {
	if object != nil {
		callFolderPickerCOM(vtable, object, unknownRelease)
	}
}

// pickWorkspace opens the native folder dialog used to share a workspace.
func pickWorkspace() (string, error) {
	return pickFolderWithTitle("")
}

// pickSkillFolder opens the native folder dialog used to import a skill.
func pickSkillFolder() (string, error) {
	return pickFolderWithTitle(skillFolderPickerTitle)
}

// pickFolderWithTitle shows the native folder dialog, optionally titled.
func pickFolderWithTitle(title string) (string, error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	ole32 := windows.NewLazySystemDLL("ole32.dll")
	initialize := ole32.NewProc("CoInitializeEx")
	initResult, _, _ := initialize.Call(0, coinitApartmentThreaded|coinitDisableOle1DDE)
	if int32(uint32(initResult)) < 0 {
		return "", folderPickerHRESULTError{operation: "CoInitializeEx", code: uint32(initResult)}
	}
	defer ole32.NewProc("CoUninitialize").Call()

	classID := windows.GUID{
		Data1: 0xDC1C5A9C,
		Data2: 0xE88A,
		Data3: 0x4DDE,
		Data4: [8]byte{0xA5, 0xA1, 0x60, 0xF8, 0x2A, 0x20, 0xAE, 0xF7},
	}
	interfaceID := windows.GUID{
		Data1: 0xD57C7288,
		Data2: 0xD4AD,
		Data3: 0x4768,
		Data4: [8]byte{0xBE, 0x02, 0x9D, 0x96, 0x95, 0x32, 0xD9, 0x60},
	}
	var dialog *fileOpenDialog
	createInstance := ole32.NewProc("CoCreateInstance")
	createResult, _, _ := createInstance.Call(
		uintptr(unsafe.Pointer(&classID)),
		0,
		classContextInprocServer,
		uintptr(unsafe.Pointer(&interfaceID)),
		uintptr(unsafe.Pointer(&dialog)),
	)
	runtime.KeepAlive(&classID)
	runtime.KeepAlive(&interfaceID)
	runtime.KeepAlive(&dialog)
	if dialog != nil {
		defer releaseFolderPickerCOM(dialog.vtable[:], unsafe.Pointer(dialog))
	}
	if int32(uint32(createResult)) < 0 {
		return "", folderPickerHRESULTError{operation: "CoCreateInstance(IFileOpenDialog)", code: uint32(createResult)}
	}
	if dialog == nil {
		return "", errors.New("CoCreateInstance returned a nil IFileOpenDialog")
	}

	var options uint32
	getOptionsResult := callFolderPickerCOM(dialog.vtable[:], unsafe.Pointer(dialog), fileDialogGetOptions, uintptr(unsafe.Pointer(&options)))
	runtime.KeepAlive(&options)
	if int32(getOptionsResult) < 0 {
		return "", folderPickerHRESULTError{operation: "IFileDialog.GetOptions", code: getOptionsResult}
	}
	options |= fileOpenDialogPickFolders | fileOpenDialogForceFS
	setOptionsResult := callFolderPickerCOM(dialog.vtable[:], unsafe.Pointer(dialog), fileDialogSetOptions, uintptr(options))
	if int32(setOptionsResult) < 0 {
		return "", folderPickerHRESULTError{operation: "IFileDialog.SetOptions", code: setOptionsResult}
	}
	if title != "" {
		text, titleErr := windows.UTF16PtrFromString(title)
		if titleErr != nil {
			return "", titleErr
		}
		titleResult := callFolderPickerCOM(dialog.vtable[:], unsafe.Pointer(dialog), fileDialogSetTitle, uintptr(unsafe.Pointer(text)))
		runtime.KeepAlive(text)
		if int32(titleResult) < 0 {
			return "", folderPickerHRESULTError{operation: "IFileDialog.SetTitle", code: titleResult}
		}
	}

	owner := workspacePickerOwner()
	showResult := callFolderPickerCOM(dialog.vtable[:], unsafe.Pointer(dialog), fileDialogShow, owner)
	if showResult == hresultCancelled || int32(showResult) < 0 {
		return folderPickerResult(showResult, 0, "")
	}

	var item *shellItem
	getResult := callFolderPickerCOM(dialog.vtable[:], unsafe.Pointer(dialog), fileDialogGetResult, uintptr(unsafe.Pointer(&item)))
	runtime.KeepAlive(&item)
	if item != nil {
		defer releaseFolderPickerCOM(item.vtable[:], unsafe.Pointer(item))
	}
	if int32(getResult) < 0 {
		return folderPickerResult(showResult, getResult, "")
	}
	if item == nil {
		return folderPickerResult(showResult, 0, "")
	}

	var displayName *uint16
	nameResult := callFolderPickerCOM(item.vtable[:], unsafe.Pointer(item), shellItemGetDisplayName, sigdnFileSystemPath, uintptr(unsafe.Pointer(&displayName)))
	runtime.KeepAlive(&displayName)
	if displayName != nil {
		defer ole32.NewProc("CoTaskMemFree").Call(uintptr(unsafe.Pointer(displayName)))
	}
	if int32(nameResult) < 0 {
		return folderPickerResult(showResult, nameResult, "")
	}
	if displayName == nil {
		return folderPickerResult(showResult, 0, "")
	}
	path := windows.UTF16PtrToString(displayName)
	return folderPickerResult(showResult, 0, path)
}

func workspacePickerOwner() uintptr {
	user32 := windows.NewLazySystemDLL("user32.dll")
	hwnd, _, _ := user32.NewProc("GetForegroundWindow").Call()
	if hwnd == 0 {
		return 0
	}
	var windowProcessID uint32
	threadID, _, _ := user32.NewProc("GetWindowThreadProcessId").Call(hwnd, uintptr(unsafe.Pointer(&windowProcessID)))
	runtime.KeepAlive(&windowProcessID)
	return validatedWorkspacePickerOwner(hwnd, windowProcessID, uint32(os.Getpid()), uint32(threadID))
}

func validatedWorkspacePickerOwner(hwnd uintptr, windowProcessID, processID, threadID uint32) uintptr {
	if hwnd == 0 || threadID == 0 || windowProcessID == 0 || windowProcessID != processID {
		return 0
	}
	return hwnd
}
