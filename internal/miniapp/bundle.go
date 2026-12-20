package miniapp

import (
	"errors"
	"os"
	"path/filepath"
)

type BundledPackage struct{ ID, File string }

func BundledPackages() []BundledPackage {
	return []BundledPackage{{"news", "News.liteapp"}, {"ordering", "Ordering.liteapp"}}
}

// Read verifies both the publisher and the intended identity of a bundled app.
func (p BundledPackage) Read(dir string) ([]byte, error) {
	path := filepath.Join(dir, p.File)
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > 96<<20 {
		return nil, errors.New("invalid bundled package file")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	manifest, _, err := Verify(data)
	if err != nil {
		return nil, err
	}
	if manifest.ID != p.ID {
		return nil, errors.New("unexpected bundled app ID")
	}
	return data, nil
}
