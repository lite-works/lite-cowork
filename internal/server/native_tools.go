package server

import (
	"context"
	"encoding/json"
	"errors"
	"lile/internal/liteio"
	"net/http"
	"os"
	"path/filepath"
)

type nativeToolsManager interface {
	Components() []liteio.Component
	Check(context.Context) liteio.NativeStatus
	Targets(context.Context, string) ([]liteio.Target, error)
	List(context.Context, bool, bool) (liteio.NativeTools, error)
}

func (a *App) nativeToolsHTTP(w http.ResponseWriter, r *http.Request) error {
	var m nativeToolsManager = liteio.NewNativeManager(nativeCoreRoot())
	if a.nativeToolsFactory != nil {
		m = a.nativeToolsFactory()
	}
	if r.Method == http.MethodGet && r.URL.Path == "/api/native-tools" {
		a.nativeStatusMu.Lock()
		s := a.nativeStatus
		a.nativeStatusMu.Unlock()
		s.Components = m.Components()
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
		s = verifyNativeTargets(s, func(surface string) ([]liteio.Target, error) {
			return m.Targets(r.Context(), surface)
		})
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

type nativeTargetLister func(surface string) ([]liteio.Target, error)

// A tools/list handshake only proves that the MCP process responded. Mark a
// surface ready only when its explicitly requested target enumeration also
// succeeds and returns at least one usable target.
func verifyNativeTargets(s liteio.NativeStatus, list nativeTargetLister) liteio.NativeStatus {
	if s.WindowsDiscovered {
		targets, err := list("desktop")
		if err == nil && len(targets) > 0 {
			s.Computer = true
		} else {
			s.ComputerIssue = "Windows MCP responded, but no usable desktop target is available"
		}
	}
	if s.ChromeDiscovered {
		targets, err := list("browser")
		if err == nil && len(targets) > 0 {
			s.Browser = true
		} else {
			s.BrowserIssue = "Chrome DevTools MCP responded, but no authorized Chrome tab is available"
		}
	}
	if !s.Computer && !s.Browser {
		s.Issue = "No native tool surface has a usable target"
	} else {
		s.Issue = ""
	}
	return s
}

func nativeCoreRoot() string {
	executable, err := os.Executable()
	if err != nil {
		return filepath.Join(os.TempDir(), "lile-native-runtime-unavailable")
	}
	return filepath.Dir(executable)
}
