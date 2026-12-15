//go:build windows

package provider

import (
	"fmt"

	"golang.org/x/sys/windows"
)

// restrictPath grants access to the file to its owner, to SYSTEM and to the
// local administrators only. The inherited permissions are replaced, so no
// other account can read the remembered credential.
func restrictPath(path string) error {
	sddl := "D:P(A;;FA;;;OW)(A;;FA;;;SY)(A;;FA;;;BA)"
	descriptor, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return fmt.Errorf("build the access control list: %w", err)
	}
	dacl, _, err := descriptor.DACL()
	if err != nil {
		return fmt.Errorf("read the access control list: %w", err)
	}
	err = windows.SetNamedSecurityInfo(
		path,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil, nil, dacl, nil,
	)
	if err != nil {
		return fmt.Errorf("restrict access to the settings file: %w", err)
	}
	return nil
}

// restrictDir gives the settings directory to its owner, to SYSTEM and to the
// local administrators only.
func restrictDir(path string) error {
	return restrictPath(path)
}
