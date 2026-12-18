package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"regexp"
)

type appSummary struct {
	Icon    string            `json:"icon,omitempty"`
	ID      string            `json:"id"`
	Version string            `json:"version"`
	Name    map[string]string `json:"name"`
}

var appKey = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)

func appsRoot() string {
	return filepath.Join(os.Getenv("LOCALAPPDATA"), "lite-cowork-apps", "data", "miniapps")
}
func appCatalog() []appSummary {
	out := []appSummary{}
	dirs, _ := os.ReadDir(appsRoot())
	for _, d := range dirs {
		if !d.IsDir() || !appKey.MatchString(d.Name()) {
			continue
		}
		var m appSummary
		root := filepath.Join(appsRoot(), d.Name())
		pkg, err := os.Lstat(filepath.Join(root, "package.liteapp"))
		if err != nil || !pkg.Mode().IsRegular() || pkg.Size() == 0 || pkg.Size() > 96<<20 {
			continue
		}
		b, e := os.ReadFile(filepath.Join(root, ".lile-manifest.json"))
		if e == nil && json.Unmarshal(b, &m) == nil && m.ID == d.Name() && m.Name["en"] != "" {
			m.Icon = ""
			if icon, e := os.ReadFile(filepath.Join(root, ".icon.png")); e == nil && len(icon) <= 512<<10 {
				if cfg, e := png.DecodeConfig(bytes.NewReader(icon)); e == nil && cfg.Width <= 1024 && cfg.Height <= 1024 {
					m.Icon = "data:image/png;base64," + base64.StdEncoding.EncodeToString(icon)
				}
			}
			out = append(out, m)
		}
	}
	return out
}
func appHash(id string) string {
	if !appKey.MatchString(id) {
		return ""
	}
	f, e := os.Open(filepath.Join(appsRoot(), id, "package.liteapp"))
	if e != nil {
		return ""
	}
	defer f.Close()
	h := sha256.New()
	n, e := io.Copy(h, io.LimitReader(f, (96<<20)+1))
	if e != nil || n > 96<<20 {
		return ""
	}
	return fmt.Sprintf("%x", h.Sum(nil))
}
