package server

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
)

type devMCPWindowResponse struct {
	WindowID   string `json:"windowId"`
	AppID      string `json:"appId,omitempty"`
	Standalone bool   `json:"standalone"`
	State      string `json:"state"`
}

// devMCPWindowsHTTP is available only after EnableDebugMCP registered the
// exact workspace. Opaque window ids are never accepted from another scope.
func (a *App) devMCPWindowsHTTP(w http.ResponseWriter, r *http.Request, c *debugMCPControl, op string) error {
	if r.URL.Query().Get("workspace") != c.workspace {
		return errors.New("debug MCP is limited to the enabled workspace")
	}
	if op == "list" {
		if r.Method != http.MethodGet {
			return errors.New("method not allowed")
		}
		items := make([]devMCPWindowResponse, 0)
		a.devMCPWindows.Range(func(key, value any) bool {
			v, ok := value.(devMCPWindow)
			id, keyOK := key.(string)
			if !ok || !keyOK || v.workspace != c.workspace || time.Now().After(v.expires) {
				a.devMCPWindows.Delete(key)
				return true
			}
			scope, exists := a.windows.Load(v.internal)
			if !exists {
				a.devMCPWindows.Delete(id)
				return true
			}
			appID, standalone := scope.(string), false
			if strings.HasPrefix(appID, "standalone:") {
				appID = strings.TrimPrefix(appID, "standalone:")
				standalone = true
			}
			state := "manager"
			a.sessions.Range(func(_, raw any) bool {
				s := raw.(*liteSession)
				if s.window == v.internal && s.live() {
					state = "open"
					return false
				}
				return true
			})
			items = append(items, devMCPWindowResponse{WindowID: id, AppID: appID, Standalone: standalone, State: state})
			return true
		})
		respond(w, map[string]any{"windows": items}, nil)
		return nil
	}
	if op == "window-poll" {
		if r.Method != http.MethodGet {
			return errors.New("method not allowed")
		}
		id := r.URL.Query().Get("windowId")
		entry, live := a.devMCPWindowFor(id, c.workspace)
		if !live {
			return errors.New("LiteApp window is no longer available")
		}
		if r.Header.Get("X-LiteApp-Window") != entry.internal {
			return errors.New("LiteApp window channel is bound to another window")
		}
		if value, ok := a.devMCPWindowCommands.Load(id); ok {
			respond(w, map[string]any{"command": value}, nil)
		} else {
			respond(w, map[string]any{}, nil)
		}
		return nil
	}
	if op == "window-result" {
		if r.Method != http.MethodPost {
			return errors.New("method not allowed")
		}
		var body struct {
			WindowID string         `json:"windowId"`
			ID       string         `json:"id"`
			State    map[string]any `json:"state,omitempty"`
			PNG      string         `json:"png,omitempty"`
			Error    string         `json:"error,omitempty"`
		}
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 12<<20))
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&body); err != nil || body.ID == "" {
			return errors.New("invalid LiteApp window result")
		}
		entry, live := a.devMCPWindowFor(body.WindowID, c.workspace)
		if !live {
			return errors.New("invalid LiteApp window result")
		}
		if r.Header.Get("X-LiteApp-Window") != entry.internal {
			return errors.New("LiteApp window channel is bound to another window")
		}
		value, ok := a.devMCPWindowCommands.Load(body.WindowID)
		command, valid := value.(*devMCPWindowCommand)
		if !ok || !valid || command.ID != body.ID {
			return errors.New("unknown LiteApp window command")
		}
		if body.PNG != "" { /* validated by screenshot caller below */
		}
		if !a.devMCPWindowCommands.CompareAndDelete(body.WindowID, command) {
			return errors.New("LiteApp window command expired")
		}
		command.Result <- devMCPWindowResult{State: body.State, PNG: body.PNG, Error: body.Error}
		respond(w, map[string]any{"ok": true}, nil)
		return nil
	}
	if r.Method != http.MethodPost {
		return errors.New("method not allowed")
	}
	if op == "open-manager" {
		var body struct{}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&body); err != nil && !errors.Is(err, errors.ErrUnsupported) {
			return errors.New("invalid LiteApp manager request")
		}
		if a.OpenManager == nil {
			return errors.New("Lite App Manager requires the desktop host")
		}
		ticket := uuid.NewString()
		a.appLaunches.Store(ticket, "")
		a.devMCPLaunches.Store(ticket, c.workspace)
		if err := a.OpenManager(ticket); err != nil {
			a.appLaunches.Delete(ticket)
			a.devMCPLaunches.Delete(ticket)
			return err
		}
		time.AfterFunc(time.Minute, func() { a.appLaunches.Delete(ticket); a.devMCPLaunches.Delete(ticket) })
		respond(w, map[string]any{"ok": true}, nil)
		return nil
	}
	var body struct {
		WindowID   string `json:"windowId"`
		Action     string `json:"action"`
		AppID      string `json:"appId,omitempty"`
		Standalone *bool  `json:"standalone,omitempty"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2048))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&body); err != nil || body.WindowID == "" {
		return errors.New("invalid LiteApp window request")
	}
	if body.Action != "open_app" && (body.AppID != "" || body.Standalone != nil) {
		return errors.New("unexpected field for LiteApp window action")
	}
	value, ok := a.devMCPWindows.Load(body.WindowID)
	entry, valid := value.(devMCPWindow)
	if !ok || !valid || entry.workspace != c.workspace || time.Now().After(entry.expires) {
		return errors.New("LiteApp window is no longer available")
	}
	internal := entry.internal
	scope, exists := a.windows.Load(internal)
	if !exists {
		a.devMCPWindows.Delete(body.WindowID)
		return errors.New("LiteApp window is no longer available")
	}
	appID, standalone := scope.(string), false
	if strings.HasPrefix(appID, "standalone:") {
		appID = strings.TrimPrefix(appID, "standalone:")
		standalone = true
	}
	switch body.Action {
	case "state", "window_state":
		state := "manager"
		a.sessions.Range(func(_, raw any) bool {
			s := raw.(*liteSession)
			if s.window == internal && s.live() {
				appID = s.id
				standalone = !s.embedded
				state = "open"
				return false
			}
			return true
		})
		respond(w, map[string]any{"windowId": body.WindowID, "appId": appID, "standalone": standalone, "state": state, "visible": true}, nil)
	case "open_app":
		if body.Standalone == nil || !validMiniappID(body.AppID) {
			return errors.New("invalid app ID")
		}
		target, err := managerTargetMode(body.AppID, "", *body.Standalone)
		if err != nil {
			return err
		}
		ticket := uuid.NewString()
		a.appLaunches.Store(ticket, target)
		a.devMCPLaunches.Store(ticket, c.workspace)
		if a.OpenManager == nil {
			a.appLaunches.Delete(ticket)
			a.devMCPLaunches.Delete(ticket)
			return errors.New("Lite App Manager requires the desktop host")
		}
		if err := a.OpenManager(ticket); err != nil {
			a.appLaunches.Delete(ticket)
			a.devMCPLaunches.Delete(ticket)
			return err
		}
		time.AfterFunc(time.Minute, func() { a.appLaunches.Delete(ticket); a.devMCPLaunches.Delete(ticket) })
		// The outer MCP bridge binds every window action response to the
		// opaque source handle. The new app window gets its own handle when it
		// claims the launch ticket, so this response identifies the manager
		// window that initiated the launch.
		respond(w, map[string]any{"ok": true, "windowId": body.WindowID, "appId": body.AppID, "standalone": *body.Standalone, "state": "launching"}, nil)
	case "screenshot", "language_toggle", "back_to_library", "close":
		id := uuid.NewString()
		command := &devMCPWindowCommand{ID: id, Action: body.Action, Result: make(chan devMCPWindowResult, 1)}
		if _, loaded := a.devMCPWindowCommands.LoadOrStore(body.WindowID, command); loaded {
			return errors.New("another LiteApp window action is pending")
		}
		defer a.devMCPWindowCommands.CompareAndDelete(body.WindowID, command)
		select {
		case result := <-command.Result:
			if result.Error != "" {
				return errors.New(result.Error)
			}
			if body.Action == "screenshot" {
				png, err := base64.StdEncoding.DecodeString(result.PNG)
				if err != nil || len(png) < 8 || len(png) > 8<<20 || string(png[:8]) != "\x89PNG\r\n\x1a\n" {
					return errors.New("invalid native screenshot PNG")
				}
			}
			if body.Action == "close" {
				a.sessions.Range(func(_, raw any) bool {
					s := raw.(*liteSession)
					if s.window == internal {
						a.stopSession(s)
					}
					return true
				})
				a.windows.Delete(internal)
				a.devMCPWindows.Delete(body.WindowID)
			}
			respond(w, map[string]any{"windowId": body.WindowID, "state": result.State, "png": result.PNG}, nil)
			return nil
		case <-r.Context().Done():
			return errors.New("LiteApp window action timed out")
		case <-time.After(12 * time.Second):
			return errors.New("LiteApp window action timed out")
		}
	default:
		return errors.New("LiteApp window action is not allowlisted")
	}
	return nil
}

func (a *App) devMCPWindowFor(id, workspace string) (devMCPWindow, bool) {
	if id == "" {
		return devMCPWindow{}, false
	}
	value, ok := a.devMCPWindows.Load(id)
	entry, valid := value.(devMCPWindow)
	if !ok || !valid || entry.workspace != workspace || time.Now().After(entry.expires) {
		a.devMCPWindows.Delete(id)
		return devMCPWindow{}, false
	}
	_, live := a.windows.Load(entry.internal)
	if !live {
		a.devMCPWindows.Delete(id)
		return devMCPWindow{}, false
	}
	return entry, true
}
