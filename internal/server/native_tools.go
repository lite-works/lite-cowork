package server

import (
	"encoding/json"
	"errors"
	"lile/internal/liteio"
	"net/http"
	"os"
	"path/filepath"
)

func (a *App) nativeToolsHTTP(w http.ResponseWriter, r *http.Request) error {
	m := liteio.NewNativeManager(nativeCoreRoot())
	if r.Method == http.MethodGet && r.URL.Path == "/api/native-tools" {
		a.nativeStatusMu.Lock()
		s := a.nativeStatus
		a.nativeStatusMu.Unlock()
		s.Pending = a.liteio.Status().Pending
		respond(w, s, nil)
		return nil
	}
	if r.Method == http.MethodGet && r.URL.Path == "/api/native-tools/targets" {
		surface := r.URL.Query().Get("surface")
		a.nativeStatusMu.Lock()
		s := a.nativeStatus
		a.nativeStatusMu.Unlock()
		if !(surface == "desktop" && s.WindowsDiscovered || surface == "browser" && s.ChromeDiscovered) {
			return errors.New("the selected native tool is unavailable")
		}
		targets, err := m.Targets(r.Context(), surface)
		if err != nil {
			return err
		}
		respond(w, object{"targets": targets}, nil)
		return nil
	}
	if r.Method != http.MethodPost || r.URL.Path != "/api/native-tools" {
		http.NotFound(w, r)
		return nil
	}
	var req struct {
		Action  string `json:"action"`
		Windows bool   `json:"windows"`
		Chrome  bool   `json:"chrome"`
		ID      string `json:"id"`
	}
	if e := json.NewDecoder(http.MaxBytesReader(w, r.Body, 128<<10)).Decode(&req); e != nil {
		return errors.New("the request is malformed")
	}
	if req.Action == "check" {
		s := m.Check(r.Context())
		a.nativeStatusMu.Lock()
		a.nativeStatus = s
		a.nativeStatusMu.Unlock()
		respond(w, s, nil)
		return nil
	}
	if req.Action == "approve" || req.Action == "deny" {
		var err error
		if req.Action == "approve" {
			err = a.liteio.Approve(req.ID)
		} else {
			err = a.liteio.Deny(req.ID)
		}
		a.nativeStatusMu.Lock()
		s := a.nativeStatus
		a.nativeStatusMu.Unlock()
		s.Pending = a.liteio.Status().Pending
		respond(w, s, err)
		return nil
	}
	v, e := m.List(r.Context(), req.Windows, req.Chrome)
	if e != nil {
		return e
	}
	respond(w, v, nil)
	return nil
}

func nativeCoreRoot() string {
	executable, err := os.Executable()
	if err != nil {
		return filepath.Join(os.TempDir(), "lile-native-runtime-unavailable")
	}
	return filepath.Dir(executable)
}
