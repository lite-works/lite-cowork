package appmcp

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type HTTPController struct {
	BaseURL, Token string
	Client         *http.Client
}

func (c HTTPController) request(ctx context.Context, method, path string, input any, out any) error {
	base, err := url.Parse(c.BaseURL)
	if err != nil || (base.Scheme != "http" && base.Scheme != "https") || (base.Hostname() != "127.0.0.1" && base.Hostname() != "localhost" && base.Hostname() != "::1") || base.User != nil {
		return errors.New("app MCP bridge must use a loopback URL")
	}
	var body io.Reader
	if input != nil {
		raw, e := json.Marshal(input)
		if e != nil {
			return e
		}
		body = strings.NewReader(string(raw))
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(c.BaseURL, "/")+path, body)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.Token)
	req.Header.Set("Content-Type", "application/json")
	client := c.Client
	if client == nil {
		// The app editor acknowledges operations for up to 70 seconds. Keep the
		// bridge request alive slightly longer so its request context does not
		// cancel the pending action while the UI is still finishing it.
		client = &http.Client{Timeout: 75 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		var problem struct {
			Error string `json:"error"`
		}
		_ = json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&problem)
		if problem.Error != "" {
			return errors.New(problem.Error)
		}
		return fmt.Errorf("app MCP bridge returned %s", resp.Status)
	}
	if out == nil {
		_, err = io.Copy(io.Discard, resp.Body)
		return err
	}
	return json.NewDecoder(io.LimitReader(resp.Body, 12<<20)).Decode(out)
}

func (c HTTPController) ScreenState(ctx context.Context, workspace string) (map[string]any, error) {
	out := map[string]any{}
	err := c.request(ctx, http.MethodGet, "/api/dev-mcp/state?workspace="+url.QueryEscape(workspace), nil, &out)
	return out, err
}
func (c HTTPController) Navigate(ctx context.Context, workspace, path string, back bool) (map[string]any, error) {
	action := "navigate"
	if back {
		action = "back"
		path = ""
	}
	var out struct {
		State    map[string]any `json:"state"`
		PNG      string         `json:"png"`
		ActionID string         `json:"actionId"`
	}
	err := c.request(ctx, http.MethodPost, "/api/dev-mcp/command?workspace="+url.QueryEscape(workspace), map[string]string{"action": action, "path": path}, &out)
	return out.State, err
}
func (c HTTPController) Action(ctx context.Context, workspace, action string, args map[string]any) (map[string]any, error) {
	allowed := map[string][]string{
		"list_files": {}, "search": {"query"}, "edit_cell": {"path", "address", "value"},
		"cancel": {}, "discard": {}, "resolve_discard": {"choice"}, "save_copy": {"name"}, "reopen": {"path"},
		"navigate_page": {"destination", "section"}, "set_zoom": {"percent"}, "set_window_state": {"state"},
		"open_suggestion": {"paragraph"}, "cancel_suggestion": {}, "scroll_to": {"target"},
		"set_draft": {"text"}, "clear_draft": {}, "set_panel": {"panel", "state"},
		"new_task": {}, "set_ask_mode": {}, "submit_ask": {}, "stop_ask": {},
		"preview_skill_fixture": {}, "cancel_skill_fixture": {}, "confirm_skill_fixture": {}, "preview_public_skill_link_sample": {}, "submit_public_skill_link_chat_sample": {"choice"}, "confirm_public_skill_link_chat_sample": {}, "cancel_public_skill_link_sample": {}, "open_apps_manager": {},
	}
	fields, ok := allowed[action]
	if !ok {
		return nil, errors.New("typed UI action is not allowlisted")
	}
	body := map[string]any{"action": action}
	for key, value := range args {
		found := false
		for _, expected := range fields {
			if key == expected {
				found = true
				break
			}
		}
		if !found {
			return nil, errors.New("unexpected typed UI action field")
		}
		body[key] = value
	}
	var out struct {
		State map[string]any `json:"state"`
	}
	err := c.request(ctx, http.MethodPost, "/api/dev-mcp/command?workspace="+url.QueryEscape(workspace), body, &out)
	return out.State, err
}
func (c HTTPController) Screenshot(ctx context.Context, workspace, action string) (Screenshot, error) {
	var out struct {
		State      map[string]any `json:"state"`
		PNG        string         `json:"png"`
		ActionID   string         `json:"actionId"`
		FrameIndex uint64         `json:"frameIndex"`
	}
	err := c.request(ctx, http.MethodPost, "/api/dev-mcp/command?workspace="+url.QueryEscape(workspace), map[string]string{"action": "screenshot", "path": ""}, &out)
	if err != nil {
		return Screenshot{}, err
	}
	data, err := base64.StdEncoding.DecodeString(out.PNG)
	if err != nil {
		return Screenshot{}, errors.New("invalid PNG from app host")
	}
	version, _ := out.State["stateVersion"].(float64)
	stamp, _ := out.State["timestamp"].(string)
	return Screenshot{PNG: data, ActionID: action, FrameIndex: out.FrameIndex, StateVersion: uint64(version), Timestamp: stamp}, nil
}

func (c HTTPController) Windows(ctx context.Context, workspace string) ([]LiteAppWindow, error) {
	var out struct {
		Windows []LiteAppWindow `json:"windows"`
	}
	err := c.request(ctx, http.MethodGet, "/api/dev-mcp/liteapps/windows?workspace="+url.QueryEscape(workspace), nil, &out)
	if err != nil {
		return nil, err
	}
	if out.Windows == nil || len(out.Windows) > 64 {
		return nil, errors.New("invalid LiteApp window list")
	}
	seen := map[string]bool{}
	for _, w := range out.Windows {
		if !validWindowID(w.WindowID) || (w.AppID != "" && !safeLiteAppID.MatchString(w.AppID)) || seen[w.WindowID] {
			return nil, errors.New("invalid LiteApp window metadata")
		}
		seen[w.WindowID] = true
	}
	return out.Windows, nil
}

func (c HTTPController) WindowAction(ctx context.Context, workspace, windowID, action, appID string, standalone bool) (map[string]json.RawMessage, error) {
	if !validWindowID(windowID) {
		return nil, errors.New("invalid opaque LiteApp window ID")
	}
	allowed := map[string]bool{"state": true, "screenshot": true, "language_toggle": true, "back_to_library": true, "close": true, "window_state": true, "open_app": true}
	if !allowed[action] || (action == "open_app" && !safeLiteAppID.MatchString(appID)) || (action != "open_app" && appID != "") {
		return nil, errors.New("LiteApp window action is outside the fixed allowlist")
	}
	body := map[string]any{"windowId": windowID, "action": action}
	if action == "open_app" {
		body["appId"] = appID
		body["standalone"] = standalone
	}
	out := map[string]json.RawMessage{}
	err := c.request(ctx, http.MethodPost, "/api/dev-mcp/liteapps/window?workspace="+url.QueryEscape(workspace), body, &out)
	if err != nil {
		return nil, err
	}
	var got string
	if json.Unmarshal(out["windowId"], &got) != nil || got != windowID {
		return nil, errors.New("LiteApp window response did not match its handle")
	}
	return out, nil
}

func validWindowID(id string) bool {
	if len(id) < 16 || len(id) > 128 {
		return false
	}
	for _, r := range id {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_') {
			return false
		}
	}
	return true
}

func (c HTTPController) OpenManager(ctx context.Context, workspace string) error {
	var out struct {
		OK bool `json:"ok"`
	}
	if err := c.request(ctx, http.MethodPost, "/api/dev-mcp/liteapps/open-manager?workspace="+url.QueryEscape(workspace), map[string]any{}, &out); err != nil {
		return err
	}
	if !out.OK {
		return errors.New("LiteApp manager launch was not acknowledged")
	}
	return nil
}
