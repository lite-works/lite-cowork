package provider

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
)

// writeFileAtomic writes data to path through a temporary file in the same
// directory, so a reader never observes a half written file. The temporary
// file carries restricted permissions before it replaces the target.
func writeFileAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	created, err := ensureDir(dir)
	if err != nil {
		return err
	}
	if created {
		if err := restrictDir(dir); err != nil {
			return err
		}
	}
	temp, err := os.CreateTemp(dir, ".provider-*.tmp")
	if err != nil {
		return fmt.Errorf("create the temporary settings file: %w", err)
	}
	tempPath := temp.Name()
	defer os.Remove(tempPath)
	if err = restrictPath(tempPath); err != nil {
		_ = temp.Close()
		return err
	}
	if _, err = temp.Write(data); err == nil {
		err = temp.Sync()
	}
	closeErr := temp.Close()
	if err != nil {
		return fmt.Errorf("write the temporary settings file: %w", err)
	}
	if closeErr != nil {
		return fmt.Errorf("close the temporary settings file: %w", closeErr)
	}
	if err = os.Rename(tempPath, path); err != nil {
		return fmt.Errorf("replace the settings file: %w", err)
	}
	return nil
}

// ensureDir creates the settings directory when it is missing and reports
// whether it created it.
func ensureDir(dir string) (bool, error) {
	info, err := os.Stat(dir)
	if err == nil {
		if !info.IsDir() {
			return false, errors.New("the settings path is not a directory")
		}
		return false, nil
	}
	if !errors.Is(err, fs.ErrNotExist) {
		return false, fmt.Errorf("read the settings directory: %w", err)
	}
	if err = os.MkdirAll(dir, 0o700); err != nil {
		return false, fmt.Errorf("create the settings directory: %w", err)
	}
	return true, nil
}
