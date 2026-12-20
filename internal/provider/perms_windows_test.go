//go:build windows

package provider

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func TestWindowsPermissionsRestrictTheSavedCredential(t *testing.T) {
	dir := t.TempDir()
	store := NewStore(dir)
	if err := store.Save(Config{Provider: ProviderOpenRouter, Key: "windows-secret", Remember: true}); err != nil {
		t.Fatalf("save: %v", err)
	}
	path := filepath.Join(dir, settingsFileName)
	if _, err := os.ReadFile(path); err != nil {
		t.Fatalf("the owner must be able to read the saved settings: %v", err)
	}
	descriptor, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatalf("read the access control list: %v", err)
	}
	sddl := descriptor.String()
	if sddl == "" {
		t.Fatal("expected a readable access control list")
	}
	shared := []string{";;;WD)", ";;;AU)", ";;;BU)", "S-1-1-0)", "S-1-5-11)", "S-1-5-32-545)"}
	for _, forbidden := range shared {
		if strings.Contains(sddl, forbidden) {
			t.Fatalf("the access control list grants access to a shared group: %s", sddl)
		}
	}
	kept := []string{";;;SY)", ";;;OW)", ";;;BA)"}
	for _, required := range kept {
		if !strings.Contains(sddl, required) {
			t.Fatalf("the access control list lost %s: %s", required, sddl)
		}
	}
}
