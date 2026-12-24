package server

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"lile/internal/workspace"
	"lile/skills"
)

type debugMCPControl struct {
	mu             sync.Mutex
	workspace      string
	loopbackAITest bool
	state          map[string]any
	version        uint64
	frameSeq       uint64
	pending        *debugMCPPending
}

type devMCPWindow struct {
	workspace string
	internal  string
	expires   time.Time
}

type devMCPWindowCommand struct {
	ID         string                  `json:"id"`
	Action     string                  `json:"action"`
	AppID      string                  `json:"appId,omitempty"`
	Standalone *bool                   `json:"standalone,omitempty"`
	Result     chan devMCPWindowResult `json:"-"`
}
type devMCPWindowResult struct {
	State map[string]any `json:"state,omitempty"`
	PNG   string         `json:"png,omitempty"`
	Error string         `json:"error,omitempty"`
}

type debugMCPPending struct {
	ID     string            `json:"id"`
	Action string            `json:"action"`
	Path   string            `json:"path,omitempty"`
	Args   map[string]string `json:"args,omitempty"`
	result chan debugMCPReply
}

const debugSkillFixtureContent = "---\nname: installable-skill\ndescription: Synthetic local test fixture.\n---\n"

type debugMCPReply struct {
	State      map[string]any
	PNG        []byte
	FrameIndex uint64
	Err        string
}

// EnableDebugMCP binds the development control channel to one registered
// workspace. It is only called by an explicit development launch option.
func (a *App) EnableDebugMCP(workspaceID string, allowInstallFixture ...bool) error {
	if strings.TrimSpace(workspaceID) == "" {
		return errors.New("debug MCP workspace is required")
	}
	if _, err := a.root(workspaceID); err != nil {
		return errors.New("debug MCP workspace is not registered")
	}
	a.devMCP = &debugMCPControl{workspace: workspaceID, state: map[string]any{"workspace": workspaceID, "page": "workspace", "stateVersion": uint64(0)}}
	a.debugMCPTestInstallFixture = len(allowInstallFixture) != 0 && allowInstallFixture[0]
	return nil
}

func (a *App) debugMCPHTTP(w http.ResponseWriter, r *http.Request) error {
	c := a.devMCP
	if c == nil {
		http.NotFound(w, r)
		return nil
	}
	q := r.URL.Query()
	if q.Get("workspace") != c.workspace {
		return errors.New("debug MCP is limited to the enabled workspace")
	}
	switch r.Method + " " + r.URL.Path {
	case "GET /api/dev-mcp/liteapps/windows":
		return a.devMCPWindowsHTTP(w, r, c, "list")
	case "POST /api/dev-mcp/liteapps/open-manager":
		return a.devMCPWindowsHTTP(w, r, c, "open-manager")
	case "POST /api/dev-mcp/liteapps/window":
		return a.devMCPWindowsHTTP(w, r, c, "window")
	case "GET /api/dev-mcp/liteapps/window-event":
		return a.devMCPWindowsHTTP(w, r, c, "window-poll")
	case "POST /api/dev-mcp/liteapps/window-result":
		return a.devMCPWindowsHTTP(w, r, c, "window-result")
	case "GET /api/dev-mcp/state":
		c.mu.Lock()
		state := cloneObject(c.state)
		state["loopbackAITest"] = c.loopbackAITest
		c.mu.Unlock()
		if a.debugMCPTestInstallFixture {
			state["managerTicketClaimed"] = a.debugMCPManagerClaims.Load() > 0
		}
		respond(w, state, nil)
		return nil
	case "POST /api/dev-mcp/skill-fixture/preview":
		if !a.debugMCPTestInstallFixture {
			return errors.New("fixed Skill fixture is available only in an explicitly isolated test profile")
		}
		c.mu.Lock()
		inSkillManager := c.state["dialog"] == "skills"
		c.mu.Unlock()
		if !inSkillManager {
			return errors.New("open the Skills manager before previewing its fixed test fixture")
		}
		fixture := filepath.Join(a.dir, "dev-test-fixtures", "installable-skill")
		fixtureReal, err := filepath.EvalSymlinks(fixture)
		if err != nil {
			return errors.New("fixed synthetic skill fixture is unavailable")
		}
		profileReal, err := filepath.EvalSymlinks(a.dir)
		if err != nil {
			return errors.New("test profile is unavailable")
		}
		relative, err := filepath.Rel(profileReal, fixtureReal)
		if err != nil || relative != filepath.Join("dev-test-fixtures", "installable-skill") {
			return errors.New("fixed synthetic skill fixture escaped the isolated test profile")
		}
		entries, err := os.ReadDir(fixtureReal)
		if err != nil || len(entries) != 1 || entries[0].Name() != "SKILL.md" || entries[0].Type()&os.ModeSymlink != 0 || !entries[0].Type().IsRegular() {
			return errors.New("fixed synthetic fixture must contain only its regular SKILL.md")
		}
		content, err := os.ReadFile(filepath.Join(fixtureReal, "SKILL.md"))
		if err != nil || string(content) != debugSkillFixtureContent {
			return errors.New("fixed synthetic Skill fixture content does not match the approved test sample")
		}
		preview, err := skills.InspectImport(fixtureReal)
		if err != nil {
			return err
		}
		listed, err := skills.List(filepath.Join(a.dir, "skills"))
		if err != nil {
			return err
		}
		for _, item := range listed {
			if item.Name == preview.Name {
				return errors.New("fixed synthetic skill is already installed")
			}
		}
		ticket := uuid.NewString()
		a.skillPreviews.Store(ticket, pendingSkillPreview{path: fixtureReal, fingerprint: preview.Fingerprint, expires: time.Now().Add(2 * time.Minute)})
		time.AfterFunc(2*time.Minute, func() { a.skillPreviews.Delete(ticket) })
		respond(w, object{"name": preview.Name, "sourceName": preview.SourceName, "description": preview.Description, "fileCount": preview.FileCount, "totalBytes": preview.TotalBytes, "previewId": ticket}, nil)
		return nil
	case "POST /api/dev-mcp/skill-fixture/cancel":
		if !a.debugMCPTestInstallFixture {
			return errors.New("fixed Skill fixture is available only in an explicitly isolated test profile")
		}
		var req struct {
			PreviewID string `json:"previewId"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&req); err != nil || req.PreviewID == "" {
			return errors.New("invalid test fixture preview cancellation")
		}
		value, found := a.skillPreviews.Load(req.PreviewID)
		pending, ok := value.(pendingSkillPreview)
		fixture, fixtureErr := filepath.EvalSymlinks(filepath.Join(a.dir, "dev-test-fixtures", "installable-skill"))
		if fixtureErr != nil || !found || !ok || filepath.Clean(pending.path) != filepath.Clean(fixture) {
			return errors.New("test fixture preview is no longer active")
		}
		a.skillPreviews.CompareAndDelete(req.PreviewID, value)
		respond(w, object{"ok": true}, nil)
		return nil
	case "POST /api/dev-mcp/state":
		var state map[string]any
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&state); err != nil {
			return errors.New("invalid app state")
		}
		if state["workspace"] != c.workspace {
			return errors.New("app state belongs to another workspace")
		}
		c.mu.Lock()
		state["loopbackAITest"] = c.loopbackAITest
		c.version++
		state["stateVersion"] = c.version
		state["timestamp"] = time.Now().UTC().Format(time.RFC3339Nano)
		c.state = state
		c.mu.Unlock()
		respond(w, map[string]any{"ok": true, "stateVersion": c.version}, nil)
		return nil
	case "GET /api/dev-mcp/pending":
		c.mu.Lock()
		var item any
		if c.pending != nil {
			item = map[string]any{"id": c.pending.ID, "action": c.pending.Action, "path": c.pending.Path, "args": c.pending.Args}
		}
		c.mu.Unlock()
		respond(w, map[string]any{"command": item}, nil)
		return nil
	case "POST /api/dev-mcp/ack":
		var body struct {
			ID    string         `json:"id"`
			State map[string]any `json:"state"`
			PNG   string         `json:"png"`
			Error string         `json:"error"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 12<<20)).Decode(&body); err != nil {
			return errors.New("invalid debug MCP acknowledgement")
		}
		c.mu.Lock()
		pending := c.pending
		if pending == nil || body.ID == "" || body.ID != pending.ID {
			c.mu.Unlock()
			return errors.New("unknown debug MCP action")
		}
		if body.State != nil {
			if body.State["workspace"] != c.workspace {
				c.mu.Unlock()
				return errors.New("app state belongs to another workspace")
			}
			c.version++
			body.State["stateVersion"] = c.version
			body.State["timestamp"] = time.Now().UTC().Format(time.RFC3339Nano)
			c.state = body.State
		}
		var png []byte
		if body.PNG != "" {
			var err error
			png, err = base64.StdEncoding.DecodeString(body.PNG)
			if err != nil || len(png) > 8<<20 || len(png) < 8 || string(png[:8]) != "\x89PNG\r\n\x1a\n" {
				c.mu.Unlock()
				return errors.New("invalid native screenshot PNG")
			}
		}
		c.pending = nil
		if pending.Action == "screenshot" {
			c.frameSeq++
		}
		frameIndex := c.frameSeq
		state := cloneObject(c.state)
		c.mu.Unlock()
		pending.result <- debugMCPReply{State: state, PNG: png, FrameIndex: frameIndex, Err: body.Error}
		respond(w, map[string]any{"ok": true}, nil)
		return nil
	case "POST /api/dev-mcp/command":
		var body struct {
			Action      string  `json:"action"`
			Path        string  `json:"path"`
			Destination string  `json:"destination"`
			Section     string  `json:"section"`
			Query       string  `json:"query"`
			Address     string  `json:"address"`
			Value       string  `json:"value"`
			Text        *string `json:"text"`
			Panel       string  `json:"panel"`
			Choice      string  `json:"choice"`
			Name        string  `json:"name"`
			Percent     int     `json:"percent"`
			WindowState string  `json:"state"`
			Paragraph   *int    `json:"paragraph"`
			Target      *string `json:"target"`
		}
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&body); err != nil {
			return errors.New("invalid debug MCP command")
		}
		switch body.Action {
		case "navigate", "navigate_page", "back", "screenshot", "list_files", "search", "edit_cell", "cancel", "discard", "resolve_discard", "save_copy", "reopen", "set_zoom", "set_window_state", "open_suggestion", "cancel_suggestion", "scroll_to", "set_draft", "clear_draft", "set_panel", "new_task", "set_ask_mode", "submit_ask", "stop_ask", "preview_skill_fixture", "cancel_skill_fixture", "confirm_skill_fixture", "preview_public_skill_link_sample", "submit_public_skill_link_chat_sample", "confirm_public_skill_link_chat_sample", "cancel_public_skill_link_sample", "open_apps_manager":
		default:
			return errors.New("debug MCP action is not allowlisted")
		}
		if (body.Action == "new_task" || body.Action == "set_ask_mode" || body.Action == "submit_ask" || body.Action == "stop_ask") && !c.loopbackAITest {
			return errors.New("AI send controls require the isolated loopback AI test mode")
		}
		if len(body.Path) > 512 || strings.ContainsRune(body.Path, 0) {
			return errors.New("invalid workspace path")
		}
		extra := false
		switch body.Action {
		case "navigate":
			extra = body.Destination != "" || body.Section != "" || body.Query != "" || body.Address != "" || body.Value != "" || body.Choice != "" || body.Name != "" || body.Percent != 0 || body.WindowState != ""
		case "navigate_page":
			extra = body.Path != "" || body.Query != "" || body.Address != "" || body.Value != "" || body.Choice != "" || body.Name != "" || body.Percent != 0 || body.WindowState != ""
		case "set_zoom":
			extra = body.Path != "" || body.Destination != "" || body.Section != "" || body.Query != "" || body.Address != "" || body.Value != "" || body.Choice != "" || body.Name != "" || body.WindowState != ""
		case "set_window_state":
			extra = body.Path != "" || body.Destination != "" || body.Section != "" || body.Query != "" || body.Address != "" || body.Value != "" || body.Choice != "" || body.Name != "" || body.Percent != 0
		case "open_suggestion":
			extra = body.Path != "" || body.Destination != "" || body.Section != "" || body.Query != "" || body.Address != "" || body.Value != "" || body.Choice != "" || body.Name != "" || body.Percent != 0 || body.WindowState != "" || body.Target != nil
		case "scroll_to":
			extra = body.Path != "" || body.Destination != "" || body.Section != "" || body.Query != "" || body.Address != "" || body.Value != "" || body.Choice != "" || body.Name != "" || body.Percent != 0 || body.WindowState != "" || body.Paragraph != nil
		case "cancel_suggestion":
			extra = body.Path != "" || body.Destination != "" || body.Section != "" || body.Query != "" || body.Address != "" || body.Value != "" || body.Choice != "" || body.Name != "" || body.Percent != 0 || body.WindowState != "" || body.Paragraph != nil || body.Target != nil
		case "set_draft":
			extra = body.Path != "" || body.Destination != "" || body.Section != "" || body.Query != "" || body.Address != "" || body.Value != "" || body.Choice != "" || body.Name != "" || body.Percent != 0 || body.WindowState != "" || body.Paragraph != nil || body.Target != nil
		case "clear_draft":
			extra = body.Path != "" || body.Destination != "" || body.Section != "" || body.Query != "" || body.Address != "" || body.Value != "" || body.Choice != "" || body.Name != "" || body.Percent != 0 || body.WindowState != "" || body.Paragraph != nil || body.Target != nil
		case "set_panel":
			extra = body.Path != "" || body.Destination != "" || body.Section != "" || body.Query != "" || body.Address != "" || body.Value != "" || body.Choice != "" || body.Name != "" || body.Percent != 0 || body.Paragraph != nil || body.Target != nil
		case "new_task":
			extra = body.Path != "" || body.Destination != "" || body.Section != "" || body.Query != "" || body.Address != "" || body.Value != "" || body.Choice != "" || body.Name != "" || body.Percent != 0 || body.WindowState != "" || body.Paragraph != nil || body.Target != nil || body.Panel != "" || body.Text != nil
		case "set_ask_mode", "submit_ask", "stop_ask":
			extra = body.Path != "" || body.Destination != "" || body.Section != "" || body.Query != "" || body.Address != "" || body.Value != "" || body.Choice != "" || body.Name != "" || body.Percent != 0 || body.WindowState != "" || body.Paragraph != nil || body.Target != nil || body.Panel != ""
		case "edit_cell":
			extra = body.Query != "" || body.Choice != "" || body.Name != ""
		case "search":
			extra = body.Path != "" || body.Address != "" || body.Value != "" || body.Choice != "" || body.Name != ""
		case "resolve_discard":
			extra = body.Path != "" || body.Query != "" || body.Address != "" || body.Value != "" || body.Name != ""
		case "submit_public_skill_link_chat_sample":
			extra = body.Path != "" || body.Destination != "" || body.Section != "" || body.Query != "" || body.Address != "" || body.Value != "" || body.Name != "" || body.Percent != 0 || body.WindowState != "" || body.Text != nil || body.Panel != "" || body.Paragraph != nil || body.Target != nil
		case "confirm_public_skill_link_chat_sample":
			extra = body.Path != "" || body.Destination != "" || body.Section != "" || body.Query != "" || body.Address != "" || body.Value != "" || body.Name != "" || body.Percent != 0 || body.WindowState != "" || body.Choice != "" || body.Text != nil || body.Panel != "" || body.Paragraph != nil || body.Target != nil
		case "save_copy":
			extra = body.Path != "" || body.Query != "" || body.Address != "" || body.Value != "" || body.Choice != ""
		case "reopen":
			extra = body.Query != "" || body.Address != "" || body.Value != "" || body.Choice != "" || body.Name != ""
		default:
			extra = body.Path != "" || body.Query != "" || body.Address != "" || body.Value != "" || body.Choice != "" || body.Name != ""
		}
		if body.Action == "set_draft" {
			if body.Text == nil {
				return errors.New("draft text is required")
			}
		} else if body.Text != nil {
			extra = true
		}
		if body.Action != "set_panel" && body.Panel != "" {
			extra = true
		}
		if body.Action != "open_suggestion" && body.Paragraph != nil {
			extra = true
		}
		if body.Action != "scroll_to" && body.Target != nil {
			extra = true
		}
		if extra {
			return errors.New("unexpected field for debug MCP action")
		}
		pathAllowed := body.Action == "navigate" || body.Action == "edit_cell" || body.Action == "reopen"
		if body.Path != "" && !pathAllowed {
			return errors.New("path is not valid for this operation")
		}
		if body.Action == "navigate" && body.Path != "" && !workspace.Allowed(body.Path) {
			return errors.New("invalid workspace path")
		}
		if body.Action == "navigate" && body.Path != "" {
			root, err := a.root(c.workspace)
			if err != nil {
				return err
			}
			if _, err = workspace.Read(root, body.Path); err != nil {
				return errors.New("file is unavailable in the enabled workspace")
			}
		}
		args := map[string]string{}
		switch body.Action {
		case "search":
			if len(body.Query) > 256 || strings.ContainsRune(body.Query, 0) {
				return errors.New("invalid search query")
			}
			args["query"] = body.Query
		case "edit_cell", "reopen":
			if !workspace.Allowed(body.Path) || len(body.Path) > 512 {
				return errors.New("invalid workspace path")
			}
			root, err := a.root(c.workspace)
			if err != nil {
				return err
			}
			if _, err = workspace.Read(root, body.Path); err != nil {
				return errors.New("file is unavailable in the enabled workspace")
			}
			args["path"] = body.Path
			if body.Action == "edit_cell" {
				if !strings.EqualFold(filepath.Ext(body.Path), ".xlsx") || !validXLSXCell(body.Address) || len(body.Value) > 512 || strings.ContainsRune(body.Value, 0) {
					return errors.New("invalid XLSX cell edit")
				}
				args["address"] = body.Address
				args["value"] = body.Value
			}
		case "resolve_discard":
			if body.Choice != "confirm" && body.Choice != "cancel" {
				return errors.New("discard choice must be confirm or cancel")
			}
			args["choice"] = body.Choice
		case "submit_public_skill_link_chat_sample":
			if body.Choice != "request" && body.Choice != "url" && body.Choice != "direct" {
				return errors.New("Skill chat sample phase must be request, url, or direct")
			}
			args["choice"] = body.Choice
		case "confirm_public_skill_link_chat_sample":
			// The action has no user-provided arguments; only a fixed public sample is confirmed.
		case "save_copy":
			if body.Name == "" || len(body.Name) > 240 || strings.ContainsAny(body.Name, `/\\:`) || strings.ContainsRune(body.Name, 0) || !workspace.Allowed(body.Name) {
				return errors.New("copy name must be a single filename")
			}
			args["name"] = body.Name
		case "navigate":
			args["path"] = body.Path
		case "navigate_page":
			if body.Destination != "home" && body.Destination != "files" && body.Destination != "search" && body.Destination != "settings" && body.Destination != "skills" && body.Destination != "schedules" && body.Destination != "brain" && body.Destination != "deliveries" {
				return errors.New("destination is outside the app navigation allowlist")
			}
			if body.Section != "" && (body.Destination != "settings" || (body.Section != "general" && body.Section != "model" && body.Section != "submit")) {
				return errors.New("settings section is outside the allowlist")
			}
			args["destination"] = body.Destination
			if body.Section != "" {
				args["section"] = body.Section
			}
		case "set_zoom":
			if body.Percent < 50 || body.Percent > 200 {
				return errors.New("zoom percent must be from 50 to 200")
			}
			args["percent"] = strconv.Itoa(body.Percent)
		case "set_window_state":
			if body.WindowState != "normal" && body.WindowState != "maximized" {
				return errors.New("window state is outside the allowlist")
			}
			args["state"] = body.WindowState
		case "open_suggestion":
			if body.Paragraph == nil || *body.Paragraph < 1 || *body.Paragraph > 10000 {
				return errors.New("paragraph must be an integer from 1 to 10000")
			}
			args["paragraph"] = strconv.Itoa(*body.Paragraph)
		case "scroll_to":
			if body.Target == nil || (*body.Target != "document-top" && *body.Target != "document-bottom" && *body.Target != "suggestion-panel" && *body.Target != "file-list-top" && *body.Target != "file-list-middle" && *body.Target != "file-list-bottom") {
				return errors.New("scroll target is outside the allowlist")
			}
			args["target"] = *body.Target
		case "set_draft":
			if len(*body.Text) > 20000 || strings.ContainsRune(*body.Text, 0) {
				return errors.New("draft text exceeds the allowed size")
			}
			args["text"] = *body.Text
		case "clear_draft":
			// No additional arguments are accepted for this action.
		case "set_panel":
			if body.Panel != "model" && body.Panel != "tools" && body.Panel != "permissions" {
				return errors.New("panel is outside the allowlist")
			}
			if body.WindowState != "open" && body.WindowState != "closed" {
				return errors.New("panel state must be open or closed")
			}
			args["panel"] = body.Panel
			args["state"] = body.WindowState
		}
		idBytes := make([]byte, 16)
		if _, err := rand.Read(idBytes); err != nil {
			return err
		}
		id := hex.EncodeToString(idBytes)
		pending := &debugMCPPending{ID: id, Action: body.Action, Path: body.Path, Args: args, result: make(chan debugMCPReply, 1)}
		c.mu.Lock()
		if c.pending != nil {
			c.mu.Unlock()
			return errors.New("another debug MCP action is pending")
		}
		c.pending = pending
		c.mu.Unlock()
		select {
		case reply := <-pending.result:
			if reply.Err != "" {
				return errors.New(reply.Err)
			}
			respond(w, map[string]any{"actionId": id, "state": reply.State, "png": base64.StdEncoding.EncodeToString(reply.PNG), "frameIndex": reply.FrameIndex}, nil)
			return nil
		case <-r.Context().Done():
			c.mu.Lock()
			if c.pending == pending {
				c.pending = nil
			}
			c.mu.Unlock()
			return errors.New("debug MCP action timed out")
		}
	default:
		return fmt.Errorf("unsupported debug MCP operation")
	}
}

var cellAddressPattern = regexp.MustCompile(`^([A-Za-z]{1,3})([1-9][0-9]{0,6})$`)

func validXLSXCell(address string) bool {
	parts := cellAddressPattern.FindStringSubmatch(address)
	if parts == nil {
		return false
	}
	row, err := strconv.Atoi(parts[2])
	if err != nil || row > 1048576 {
		return false
	}
	column := 0
	for _, char := range strings.ToUpper(parts[1]) {
		column = column*26 + int(char-'A'+1)
	}
	return column <= 16384
}

func cloneObject(in map[string]any) map[string]any {
	out := make(map[string]any, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}
