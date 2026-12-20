package server

import (
	"encoding/json"
	"errors"
	"net/http"

	"lile/internal/liteio"
)

// liteIOHTTP serves the optional Lite IO capability. Every route is a local
// host control, so the container of a task can never reach it.
func (a *App) liteIOHTTP(w http.ResponseWriter, r *http.Request) error {
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/api/lite-io":
		respond(w, a.liteio.Status(), nil)
		return nil
	case r.Method == http.MethodGet && r.URL.Path == "/api/lite-io/targets":
		surface := r.URL.Query().Get("surface")
		status := a.liteio.Status()
		if !(surface == "desktop" && status.Computer || surface == "browser" && status.Browser) {
			return errors.New("enable the capability first")
		}
		targets, err := a.liteio.Targets(surface)
		if err != nil {
			return err
		}
		respond(w, object{"targets": targets}, nil)
		return nil
	case r.Method == http.MethodPost && r.URL.Path == "/api/lite-io":
		var req struct {
			Action   string `json:"action"`
			Path     string `json:"path"`
			SHA256   string `json:"sha256"`
			Computer *bool  `json:"computer"`
			Browser  *bool  `json:"browser"`
			ID       string `json:"id"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 128<<10)).Decode(&req); err != nil {
			return errors.New("the request is malformed")
		}
		status, err := a.liteioAction(req)
		if err != nil {
			respond(w, status, err)
			return nil
		}
		respond(w, status, nil)
		return nil
	}
	http.NotFound(w, r)
	return nil
}

// liteioAction runs one control action of the capability.
func (a *App) liteioAction(req struct {
	Action   string `json:"action"`
	Path     string `json:"path"`
	SHA256   string `json:"sha256"`
	Computer *bool  `json:"computer"`
	Browser  *bool  `json:"browser"`
	ID       string `json:"id"`
}) (liteio.Status, error) {
	switch req.Action {
	case "install":
		return a.liteio.Install(req.Path, req.SHA256)
	case "check":
		return a.liteio.Check()
	case "repair":
		return a.liteio.Repair()
	case "rollback":
		return a.liteio.Rollback()
	case "uninstall":
		return a.liteio.Uninstall()
	case "configure":
		current := a.liteio.Status()
		computer, browser := current.Computer, current.Browser
		if req.Computer != nil {
			computer = *req.Computer
		}
		if req.Browser != nil {
			browser = *req.Browser
		}
		return a.liteio.Configure(computer, browser)
	case "approve":
		err := a.liteio.Approve(req.ID)
		return a.liteio.Status(), err
	case "deny":
		err := a.liteio.Deny(req.ID)
		return a.liteio.Status(), err
	default:
		return a.liteio.Status(), errors.New("unknown action")
	}
}
