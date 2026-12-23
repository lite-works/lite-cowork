// Package appmcp implements the development-only MCP interface for the
// Lite Cowork application itself. It intentionally exposes a fixed tool set.
package appmcp

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"lile/internal/workspace"
)

const protocolVersion = "2025-06-18"

type Screenshot struct {
	PNG          []byte
	ActionID     string
	FrameIndex   uint64
	StateVersion uint64
	Timestamp    string
}

// Controller is implemented by the local app bridge. Implementations must
// enforce the bound workspace again for every call.
type Controller interface {
	ScreenState(context.Context, string) (map[string]any, error)
	Navigate(context.Context, string, string, bool) (map[string]any, error)
	Screenshot(context.Context, string, string) (Screenshot, error)
}

// ActionController handles the additional typed test actions through the
// application UI. The MCP server does not accept scripts or arbitrary routes.
type ActionController interface {
	Action(context.Context, string, string, map[string]any) (map[string]any, error)
}

type Server struct {
	Workspace      string
	Controller     Controller
	LiteApps       LiteAppsController
	LiteAppWindows LiteAppWindowController
	LoopbackAITest bool
	In             io.Reader
	Out            io.Writer
	frameSeq       *atomic.Uint64
}

type request struct {
	JSONRPC string                     `json:"jsonrpc"`
	ID      json.RawMessage            `json:"id"`
	Method  string                     `json:"method"`
	Params  map[string]json.RawMessage `json:"params"`
}

func (s Server) Run(ctx context.Context) error {
	if s.Workspace == "" || s.Controller == nil || s.In == nil || s.Out == nil {
		return errors.New("app MCP requires one workspace, controller, and stdio")
	}
	if s.frameSeq == nil {
		s.frameSeq = &atomic.Uint64{}
	}
	reader := bufio.NewReaderSize(s.In, 4<<20)
	writer := bufio.NewWriter(s.Out)
	for {
		line, err := reader.ReadBytes('\n')
		if err != nil && !(errors.Is(err, io.EOF) && len(line) > 0) {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
		var req request
		if json.Unmarshal(line, &req) != nil || req.JSONRPC != "2.0" {
			if err := writeMessage(writer, map[string]any{"jsonrpc": "2.0", "id": nil, "error": map[string]any{"code": -32700, "message": "parse error"}}); err != nil {
				return err
			}
			continue
		}
		if len(req.ID) == 0 {
			continue
		}
		result, rpcErr := s.dispatch(ctx, req)
		response := map[string]any{"jsonrpc": "2.0", "id": json.RawMessage(req.ID)}
		if rpcErr != nil {
			response["error"] = map[string]any{"code": -32000, "message": rpcErr.Error()}
		} else {
			response["result"] = result
		}
		if err := writeMessage(writer, response); err != nil {
			return err
		}
		if errors.Is(err, io.EOF) {
			return nil
		}
	}
}

func (s Server) dispatch(ctx context.Context, req request) (any, error) {
	switch req.Method {
	case "initialize":
		return map[string]any{"protocolVersion": protocolVersion, "capabilities": map[string]any{"tools": map[string]any{}}, "serverInfo": map[string]any{"name": "lite-cowork-app-debug", "version": "1"}}, nil
	case "ping":
		return map[string]any{}, nil
	case "tools/list":
		tools := []any{
			map[string]any{"name": "screen_state", "description": "Read privacy-filtered semantic state of the authorized Lite Cowork app window.", "inputSchema": objectSchema(map[string]any{})},
			map[string]any{"name": "navigate", "description": "Use a fixed app route or a relative file path in the authorized workspace. Do not provide both.", "inputSchema": objectSchema(map[string]any{"path": map[string]any{"type": "string", "maxLength": 512}, "destination": map[string]any{"type": "string", "enum": []string{"home", "files", "search", "settings", "skills", "schedules", "brain", "deliveries"}}, "section": map[string]any{"type": "string", "enum": []string{"general", "model", "submit"}}})},
			map[string]any{"name": "back", "description": "Return to the previous app view.", "inputSchema": objectSchema(map[string]any{})},
			map[string]any{"name": "screenshot", "description": "Capture the app's own WebView2 window as an ordered PNG frame.", "inputSchema": objectSchema(map[string]any{"actionId": map[string]any{"type": "string", "maxLength": 96}})},
			map[string]any{"name": "list_files", "description": "Show the files in the authorized workspace using the app's file drawer.", "inputSchema": objectSchema(map[string]any{})},
			map[string]any{"name": "search", "description": "Search the current app search dialog, or filter the authorized workspace file drawer, using a plain text query.", "inputSchema": objectSchema(map[string]any{"query": map[string]any{"type": "string", "maxLength": 256}})},
			map[string]any{"name": "edit_cell", "description": "Edit one cell in the open or selected XLSX through the app's Office editor.", "inputSchema": objectSchema(map[string]any{"path": map[string]any{"type": "string", "maxLength": 512}, "address": map[string]any{"type": "string", "pattern": "^[A-Za-z]{1,3}[1-9][0-9]{0,6}$"}, "value": map[string]any{"type": "string", "maxLength": 512}})},
			map[string]any{"name": "cancel", "description": "Cancel the current file search and return the file drawer to its unfiltered state.", "inputSchema": objectSchema(map[string]any{})},
			map[string]any{"name": "discard", "description": "Open the app's normal discard confirmation for the active document edit.", "inputSchema": objectSchema(map[string]any{})},
			map[string]any{"name": "resolve_discard", "description": "Resolve the active discard dialog with an explicit confirm or cancel choice.", "inputSchema": objectSchema(map[string]any{"choice": map[string]any{"type": "string", "enum": []string{"confirm", "cancel"}}})},
			map[string]any{"name": "save_copy", "description": "Save the current document edit as a new file through the app's save-copy flow.", "inputSchema": objectSchema(map[string]any{"name": map[string]any{"type": "string", "maxLength": 240}})},
			map[string]any{"name": "reopen", "description": "Close and reopen a workspace file through the app's file preview.", "inputSchema": objectSchema(map[string]any{"path": map[string]any{"type": "string", "maxLength": 512}})},
			map[string]any{"name": "set_zoom", "description": "Set the authorized app WebView zoom from 50% to 200% through its native host.", "inputSchema": objectSchema(map[string]any{"percent": map[string]any{"type": "integer", "minimum": 50, "maximum": 200}})},
			map[string]any{"name": "set_window_state", "description": "Set the authorized app window to normal or maximized through its native host.", "inputSchema": objectSchema(map[string]any{"state": map[string]any{"type": "string", "enum": []string{"normal", "maximized"}}})},
			map[string]any{"name": "open_suggestion", "description": "Open the existing suggestion panel for a 1-based semantic text run in the currently open editable DOCX. This does not send a request.", "inputSchema": objectSchema(map[string]any{"paragraph": map[string]any{"type": "integer", "minimum": 1, "maximum": 10000}})},
			map[string]any{"name": "cancel_suggestion", "description": "Close the current DOCX suggestion panel through its Cancel control and return focus to its paragraph.", "inputSchema": objectSchema(map[string]any{})},
			map[string]any{"name": "scroll_to", "description": "Scroll the open file list or current DOCX editor to an allowlisted semantic target.", "inputSchema": objectSchema(map[string]any{"target": map[string]any{"type": "string", "enum": []string{"document-top", "document-bottom", "suggestion-panel", "file-list-top", "file-list-middle", "file-list-bottom"}}})},
			map[string]any{"name": "set_draft", "description": "Set draft text in the real task composer without submitting it.", "inputSchema": objectSchema(map[string]any{"text": map[string]any{"type": "string", "maxLength": 20000}})},
			map[string]any{"name": "clear_draft", "description": "Clear the current composer draft through the app state.", "inputSchema": objectSchema(map[string]any{})},
			map[string]any{"name": "set_panel", "description": "Open or close an existing AI model, tools, or permissions panel through the normal app controls.", "inputSchema": objectSchema(map[string]any{"panel": map[string]any{"type": "string", "enum": []string{"model", "tools", "permissions"}}, "state": map[string]any{"type": "string", "enum": []string{"open", "closed"}}})},
		}
		tools = append(tools,
			map[string]any{"name": "preview_skill_fixture", "description": "In an explicitly enabled development test profile, preview only the fixed synthetic Skill fixture inside the profile data directory.", "inputSchema": objectSchema(map[string]any{})},
			map[string]any{"name": "cancel_skill_fixture", "description": "Cancel the visible review for the fixed synthetic Skill fixture through its normal Cancel control.", "inputSchema": objectSchema(map[string]any{})},
			map[string]any{"name": "confirm_skill_fixture", "description": "Confirm installation of the reviewed fixed synthetic Skill fixture in this isolated development profile.", "inputSchema": objectSchema(map[string]any{})},
			map[string]any{"name": "preview_public_skill_link_sample", "description": "In an explicitly enabled isolated install test profile, open the normal link preview for one fixed public Skill sample. This never confirms installation.", "inputSchema": objectSchema(map[string]any{})},
			map[string]any{"name": "submit_public_skill_link_chat_sample", "description": "In an explicitly enabled isolated test profile, exercise one fixed public Skill install request through the real composer. The phase is request, url, or direct; no model is called.", "inputSchema": objectSchema(map[string]any{"choice": map[string]any{"type": "string", "enum": []string{"request", "url", "direct"}}})},
			map[string]any{"name": "confirm_public_skill_link_chat_sample", "description": "In an explicitly enabled isolated test profile, click the normal inline confirmation for the one fixed public Skill sample; installation remains confined to this profile.", "inputSchema": objectSchema(map[string]any{})},
			map[string]any{"name": "cancel_public_skill_link_sample", "description": "Cancel the normal review for the fixed public Skill link sample. This is limited to an isolated test profile.", "inputSchema": objectSchema(map[string]any{})},
			map[string]any{"name": "open_apps_manager", "description": "Open the installed Lite App Manager through the normal app navigation control.", "inputSchema": objectSchema(map[string]any{})},
		)
		if s.LoopbackAITest {
			tools = append(tools,
				map[string]any{"name": "new_task", "description": "Start a fresh independent task thread through the normal New task control in the isolated loopback AI test profile.", "inputSchema": objectSchema(map[string]any{})},
				map[string]any{"name": "set_ask_mode", "description": "Select the real Ask mode through its normal composer control in the isolated loopback AI test profile.", "inputSchema": objectSchema(map[string]any{})},
				map[string]any{"name": "submit_ask", "description": "Submit the current draft through the normal composer in the isolated loopback AI test profile. Requires Ask mode and an idle composer.", "inputSchema": objectSchema(map[string]any{})},
				map[string]any{"name": "stop_ask", "description": "Stop the active Ask task through the normal composer Stop control in the isolated loopback AI test profile.", "inputSchema": objectSchema(map[string]any{})},
			)
		}
		if s.LiteAppWindows != nil {
			tools = append(tools,
				map[string]any{"name": "liteapps_open_manager", "description": "Open the LiteApp manager through the authorized workspace's one-use launch ticket.", "inputSchema": objectSchema(map[string]any{})},
				map[string]any{"name": "liteapp_windows", "description": "List LiteApp windows opened through this authorized workspace's manager ticket.", "inputSchema": objectSchema(map[string]any{})},
				map[string]any{"name": "liteapp_window", "description": "Read or perform one fixed safe operation on an opaque LiteApp window handle.", "inputSchema": objectSchema(map[string]any{"windowId": map[string]any{"type": "string", "minLength": 16, "maxLength": 128}, "action": map[string]any{"type": "string", "enum": []string{"state", "screenshot", "language_toggle", "back_to_library", "close", "window_state", "open_app"}}, "appId": map[string]any{"type": "string", "pattern": "^[a-z0-9]+(?:-[a-z0-9]+)*$", "maxLength": 64}, "standalone": map[string]any{"type": "boolean"}}, "windowId", "action")},
			)
		}
		if s.LiteApps != nil {
			tools = append(tools,
				map[string]any{"name": "liteapps_authorized", "description": "List signed LiteApps authorized for this app MCP caller and the current authorized workspace.", "inputSchema": objectSchema(map[string]any{})},
				map[string]any{"name": "liteapp_tools", "description": "List declared tools from one explicitly configured and authorized LiteApp.", "inputSchema": objectSchema(map[string]any{"appId": map[string]any{"type": "string", "pattern": "^[a-z0-9]+(?:-[a-z0-9]+)*$", "maxLength": 64}})},
				map[string]any{"name": "liteapp_call", "description": "Call one tool declared by an authorized LiteApp. The installed app host validates its signed schema and preserves its native confirmation flow.", "inputSchema": objectSchema(map[string]any{"appId": map[string]any{"type": "string", "pattern": "^[a-z0-9]+(?:-[a-z0-9]+)*$", "maxLength": 64}, "tool": map[string]any{"type": "string", "minLength": 1, "maxLength": 128}, "arguments": map[string]any{"type": "object"}}, "appId", "tool", "arguments")},
			)
		}
		return map[string]any{"tools": tools}, nil
	case "tools/call":
		var name string
		var args map[string]any
		if json.Unmarshal(req.Params["name"], &name) != nil || json.Unmarshal(req.Params["arguments"], &args) != nil {
			return nil, errors.New("invalid tool call")
		}
		if args == nil {
			args = map[string]any{}
		}
		if name == "liteapps_open_manager" {
			controller := s.LiteAppWindows
			if controller == nil || len(args) != 0 {
				return toolError(errors.New("LiteApp manager operation is unavailable or invalid")), nil
			}
			if err := controller.OpenManager(ctx, s.Workspace); err != nil {
				return toolError(err), nil
			}
			return toolResult(map[string]any{"opened": true}, false), nil
		}
		if name == "liteapp_windows" || name == "liteapp_window" {
			controller := s.LiteAppWindows
			if controller == nil {
				return toolError(errors.New("LiteApp window control is unavailable")), nil
			}
			if err := validateLiteAppWindowArgs(name, args); err != nil {
				return toolError(err), nil
			}
			if name == "liteapp_windows" {
				windows, err := controller.Windows(ctx, s.Workspace)
				if err != nil {
					return toolError(err), nil
				}
				return rawToolResult(windows)
			}
			appID, _ := args["appId"].(string)
			windowID := args["windowId"].(string)
			action := args["action"].(string)
			standalone, _ := args["standalone"].(bool)
			result, err := controller.WindowAction(ctx, s.Workspace, windowID, action, appID, standalone)
			if err != nil {
				return toolError(err), nil
			}
			if action == "screenshot" {
				var encoded string
				imageData := result["png"]
				if len(imageData) == 0 {
					imageData = result["screenshot"]
				}
				if json.Unmarshal(imageData, &encoded) != nil {
					return toolError(errors.New("window screenshot is missing")), nil
				}
				png, err := base64.StdEncoding.DecodeString(encoded)
				if err != nil || len(png) > 10<<20 {
					return toolError(errors.New("window screenshot is invalid")), nil
				}
				delete(result, "screenshot")
				delete(result, "png")
				metadata, _ := json.Marshal(result)
				return map[string]any{"content": []any{map[string]any{"type": "text", "text": string(metadata)}, map[string]any{"type": "image", "mimeType": "image/png", "data": base64.StdEncoding.EncodeToString(png)}}, "isError": false}, nil
			}
			return rawToolResult(result)
		}
		if name == "liteapps_authorized" || name == "liteapp_tools" || name == "liteapp_call" {
			if s.LiteApps == nil {
				return toolError(errors.New("LiteApp MCP is disabled")), nil
			}
			if err := validateLiteAppToolArgs(name, args); err != nil {
				return toolError(err), nil
			}
			switch name {
			case "liteapps_authorized":
				apps, err := s.LiteApps.AuthorizedApps(ctx, s.Workspace)
				if err != nil {
					return toolError(err), nil
				}
				return rawToolResult(apps)
			case "liteapp_tools":
				appID := args["appId"].(string)
				tools, err := s.LiteApps.Tools(ctx, s.Workspace, appID)
				if err != nil {
					return toolError(err), nil
				}
				return rawToolResult(tools)
			case "liteapp_call":
				appID := args["appId"].(string)
				tool := args["tool"].(string)
				arguments, _ := json.Marshal(args["arguments"])
				result, err := s.LiteApps.Call(ctx, s.Workspace, appID, tool, arguments)
				if err != nil {
					return toolError(err), nil
				}
				return map[string]any{"content": []any{map[string]any{"type": "text", "text": string(result)}}, "isError": false}, nil
			}
		}
		switch name {
		case "screen_state":
			state, err := s.Controller.ScreenState(ctx, s.Workspace)
			if err != nil {
				return toolError(err), nil
			}
			return toolResult(privacyState(state), false), nil
		case "navigate":
			path, _ := args["path"].(string)
			destination, _ := args["destination"].(string)
			section, _ := args["section"].(string)
			if err := validateNavigateArgs(path, destination, section, args); err != nil {
				return toolError(err), nil
			}
			if destination != "" {
				controller, ok := s.Controller.(ActionController)
				if !ok {
					return toolError(errors.New("typed UI navigation is unavailable on this controller")), nil
				}
				navArgs := map[string]any{"destination": destination}
				if section != "" {
					navArgs["section"] = section
				}
				state, err := controller.Action(ctx, s.Workspace, "navigate_page", navArgs)
				if err != nil {
					return toolError(err), nil
				}
				return toolResult(privacyState(state), false), nil
			}
			if path != "" && (len(path) > 512 || !workspace.Allowed(path)) {
				return toolError(errors.New("invalid workspace path")), nil
			}
			state, err := s.Controller.Navigate(ctx, s.Workspace, path, false)
			if err != nil {
				return toolError(err), nil
			}
			return toolResult(privacyState(state), false), nil
		case "back":
			state, err := s.Controller.Navigate(ctx, s.Workspace, "", true)
			if err != nil {
				return toolError(err), nil
			}
			return toolResult(privacyState(state), false), nil
		case "list_files", "search", "edit_cell", "cancel", "discard", "resolve_discard", "save_copy", "reopen", "set_zoom", "set_window_state", "open_suggestion", "cancel_suggestion", "scroll_to", "set_draft", "clear_draft", "set_panel", "new_task", "set_ask_mode", "submit_ask", "stop_ask", "preview_skill_fixture", "cancel_skill_fixture", "confirm_skill_fixture", "preview_public_skill_link_sample", "submit_public_skill_link_chat_sample", "confirm_public_skill_link_chat_sample", "cancel_public_skill_link_sample", "open_apps_manager":
			if (name == "new_task" || name == "set_ask_mode" || name == "submit_ask" || name == "stop_ask") && !s.LoopbackAITest {
				return toolError(errors.New("AI send controls require the isolated loopback AI test mode")), nil
			}
			controller, ok := s.Controller.(ActionController)
			if !ok {
				return toolError(errors.New("typed UI actions are unavailable on this controller")), nil
			}
			if err := validateActionArgs(name, args); err != nil {
				return toolError(err), nil
			}
			state, err := controller.Action(ctx, s.Workspace, name, args)
			if err != nil {
				return toolError(err), nil
			}
			return toolResult(privacyState(state), false), nil
		case "screenshot":
			action, _ := args["actionId"].(string)
			if len(action) == 0 || len(action) > 96 || strings.ContainsAny(action, "\r\n") {
				return toolError(errors.New("invalid actionId")), nil
			}
			frame, err := s.Controller.Screenshot(ctx, s.Workspace, action)
			if err != nil {
				return toolError(err), nil
			}
			if len(frame.PNG) < 8 || string(frame.PNG[:8]) != "\x89PNG\r\n\x1a\n" {
				return toolError(errors.New("host returned invalid PNG frame")), nil
			}
			frameIndex := frame.FrameIndex
			if frameIndex == 0 {
				frameIndex = s.frameSeq.Add(1)
			}
			metadata, _ := json.Marshal(map[string]any{"actionId": frame.ActionID, "frameIndex": frameIndex, "stateVersion": frame.StateVersion, "timestamp": frame.Timestamp, "mimeType": "image/png"})
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": string(metadata)}, map[string]any{"type": "image", "mimeType": "image/png", "data": base64.StdEncoding.EncodeToString(frame.PNG)}}, "isError": false}, nil
		default:
			return toolError(errors.New("tool is outside the app MCP allowlist")), nil
		}
	default:
		return nil, fmt.Errorf("unsupported method %q", req.Method)
	}
}

func validateLiteAppWindowArgs(name string, args map[string]any) error {
	if name == "liteapp_windows" {
		if len(args) != 0 {
			return errors.New("unexpected LiteApp window field")
		}
		return nil
	}
	if name != "liteapp_window" {
		return errors.New("unsupported LiteApp window tool")
	}
	for key := range args {
		if key != "windowId" && key != "action" && key != "appId" && key != "standalone" {
			return errors.New("unexpected LiteApp window field")
		}
	}
	id, idOK := args["windowId"].(string)
	action, actionOK := args["action"].(string)
	if !idOK || !validWindowID(id) || !actionOK {
		return errors.New("invalid LiteApp window request")
	}
	switch action {
	case "state", "screenshot", "language_toggle", "back_to_library", "close", "window_state":
		if _, ok := args["appId"]; ok {
			return errors.New("unexpected appId")
		}
		if _, ok := args["standalone"]; ok {
			return errors.New("unexpected standalone")
		}
	case "open_app":
		app, ok := args["appId"].(string)
		if !ok || !safeLiteAppID.MatchString(app) {
			return errors.New("open_app requires a safe app ID")
		}
		if _, ok := args["standalone"].(bool); !ok {
			return errors.New("open_app requires standalone boolean")
		}
	default:
		return errors.New("window action is outside the fixed allowlist")
	}
	for key, value := range args {
		if key == "appId" {
			if _, ok := value.(string); !ok {
				return errors.New("invalid appId")
			}
		}
	}
	return nil
}

func validateLiteAppToolArgs(name string, args map[string]any) error {
	allowed := map[string][]string{
		"liteapps_authorized": {},
		"liteapp_tools":       {"appId"},
		"liteapp_call":        {"appId", "tool", "arguments"},
	}
	fields, ok := allowed[name]
	if !ok {
		return errors.New("unsupported LiteApp MCP tool")
	}
	for key := range args {
		found := false
		for _, field := range fields {
			if key == field {
				found = true
				break
			}
		}
		if !found {
			return errors.New("unexpected LiteApp MCP field")
		}
	}
	if len(args) != len(fields) {
		return errors.New("required LiteApp MCP fields are missing")
	}
	if name == "liteapps_authorized" {
		return nil
	}
	appID, ok := args["appId"].(string)
	if !ok || !safeLiteAppID.MatchString(appID) || len(appID) > 64 {
		return errors.New("invalid LiteApp ID")
	}
	if name == "liteapp_call" {
		tool, ok := args["tool"].(string)
		if !ok || tool == "" || len(tool) > 128 {
			return errors.New("invalid LiteApp tool name")
		}
		if _, ok := args["arguments"].(map[string]any); !ok {
			return errors.New("LiteApp tool arguments must be an object")
		}
	}
	return nil
}

func rawToolResult(value any) (any, error) {
	b, err := json.Marshal(value)
	if err != nil || len(b) > maxLiteAppMCPOutput {
		return toolError(errors.New("LiteApp result is unavailable")), nil
	}
	return map[string]any{"content": []any{map[string]any{"type": "text", "text": string(b)}}, "isError": false}, nil
}

func validateNavigateArgs(path, destination, section string, args map[string]any) error {
	for key := range args {
		if key != "path" && key != "destination" && key != "section" {
			return errors.New("unexpected field in navigation")
		}
	}
	if path != "" && destination != "" {
		return errors.New("path and destination cannot be combined")
	}
	if destination == "" && section != "" {
		return errors.New("settings section requires the settings destination")
	}
	if path == "" && destination == "" && len(args) != 0 {
		return errors.New("choose a fixed destination or workspace path")
	}
	switch destination {
	case "", "home", "files", "search", "settings", "skills", "schedules", "brain", "deliveries":
	default:
		return errors.New("destination is outside the app navigation allowlist")
	}
	if section != "" && destination == "settings" && section != "general" && section != "model" && section != "submit" {
		return errors.New("settings section is outside the allowlist")
	}
	if path != "" && (len(path) > 512 || !workspace.Allowed(path)) {
		return errors.New("invalid workspace path")
	}
	return nil
}

// privacyState keeps only fixed semantic values. It intentionally drops file
// names, workspace/task IDs, query text, input values and arbitrary errors.
func privacyState(input map[string]any) map[string]any {
	allowed := []string{"page", "activePanel", "section", "settingsArea", "settingsPanel", "settingsTarget", "dialog", "dialogOpen", "busy", "dirty", "selectionPresent", "selectionKind", "selectionInViewport", "activeCellAddress", "documentOpen", "documentKind", "drawerOpen", "fileListCount", "fileListScrollTop", "searchActive", "searchResultCount", "availableActions", "focus", "refreshFailed", "zoomPercent", "windowState", "viewportWidth", "viewportHeight", "activeDocumentParagraph", "suggestionOpen", "suggestionPending", "suggestionRequestAvailable", "scrollRegion", "scrollAtTop", "scrollAtBottom", "draftPresent", "draftLength", "savedDraftCount", "providerReady", "selectedModelLabel", "taskRunning", "taskStopping", "accessMode", "intentMode", "askModePressed", "loopbackAITest", "skillInstallPreviewPresent", "skillInstallPreviewDetails", "skillInstallNoticePresent", "skillInstallInline", "skillLinkAwaiting", "appsManagerLaunchState", "managerTicketClaimed", "stateVersion", "timestamp"}
	out := make(map[string]any, len(allowed))
	for _, key := range allowed {
		if value, ok := input[key]; ok {
			out[key] = value
		}
	}
	if mode, ok := out["accessMode"].(string); ok && mode != "ask" && mode != "auto" && mode != "full" {
		out["accessMode"] = "unknown"
	}
	if mode, ok := out["intentMode"].(string); ok && mode != "ask" && mode != "work" {
		out["intentMode"] = "unknown"
	}
	if out["loopbackAITest"] != true {
		delete(out, "selectedModelLabel")
	} else if label, ok := out["selectedModelLabel"].(string); ok && len(label) > 80 {
		out["selectedModelLabel"] = label[:80]
	}
	if target, ok := out["settingsTarget"].(string); ok && target != "tools" && target != "permissions" && target != "both" && target != "none" {
		out["settingsTarget"] = "none"
	}
	if input["error"] != nil && input["error"] != "" {
		out["error"] = "operation failed"
	} else {
		out["error"] = ""
	}
	return out
}

func validateActionArgs(name string, args map[string]any) error {
	allowed := map[string][]string{
		"list_files": {}, "cancel": {}, "discard": {},
		"search": {"query"}, "edit_cell": {"path", "address", "value"},
		"resolve_discard": {"choice"}, "save_copy": {"name"}, "reopen": {"path"},
		"navigate_page": {"destination", "section"}, "set_zoom": {"percent"}, "set_window_state": {"state"},
		"open_suggestion": {"paragraph"}, "cancel_suggestion": {}, "scroll_to": {"target"},
		"set_draft": {"text"}, "clear_draft": {}, "set_panel": {"panel", "state"},
		"new_task": {}, "set_ask_mode": {}, "submit_ask": {}, "stop_ask": {},
		"preview_skill_fixture": {}, "cancel_skill_fixture": {}, "confirm_skill_fixture": {}, "preview_public_skill_link_sample": {}, "submit_public_skill_link_chat_sample": {"choice"}, "confirm_public_skill_link_chat_sample": {}, "cancel_public_skill_link_sample": {}, "open_apps_manager": {},
	}
	keys, ok := allowed[name]
	if !ok {
		return errors.New("typed action is not allowlisted")
	}
	for key := range args {
		found := false
		for _, candidate := range keys {
			if key == candidate {
				found = true
				break
			}
		}
		if !found {
			return errors.New("unexpected field in typed UI action")
		}
	}
	for _, key := range keys {
		value, exists := args[key]
		if name == "open_suggestion" && key == "paragraph" {
			if !exists {
				return errors.New("paragraph is required")
			}
			n, ok := value.(float64)
			if !ok || n < 1 || n > 10000 || n != float64(int(n)) {
				return errors.New("paragraph must be an integer from 1 to 10000")
			}
			continue
		}
		if name == "set_zoom" && key == "percent" {
			if !exists {
				return errors.New("percent is required")
			}
			n, ok := value.(float64)
			if !ok || n < 50 || n > 200 || n != float64(int(n)) {
				return errors.New("zoom percent must be an integer from 50 to 200")
			}
			continue
		}
		if name == "navigate_page" && key == "section" && !exists {
			continue
		}
		if !exists {
			return fmt.Errorf("%s is required", key)
		}
		text, ok := value.(string)
		if !ok || strings.ContainsRune(text, 0) {
			return fmt.Errorf("%s must be a string", key)
		}
	}
	if name == "navigate_page" {
		d := args["destination"].(string)
		s, _ := args["section"].(string)
		if err := validateNavigateArgs("", d, s, args); err != nil {
			return err
		}
	}
	if name == "set_window_state" && args["state"] != "normal" && args["state"] != "maximized" {
		return errors.New("window state is outside the allowlist")
	}
	if name == "scroll_to" && args["target"] != "document-top" && args["target"] != "document-bottom" && args["target"] != "suggestion-panel" && args["target"] != "file-list-top" && args["target"] != "file-list-middle" && args["target"] != "file-list-bottom" {
		return errors.New("scroll target is outside the allowlist")
	}
	if name == "search" && len(args["query"].(string)) > 256 {
		return errors.New("search query is too long")
	}
	if name == "set_draft" && len(args["text"].(string)) > 20000 {
		return errors.New("draft text is too long")
	}
	if name == "set_panel" {
		panel, _ := args["panel"].(string)
		state, _ := args["state"].(string)
		if panel != "model" && panel != "tools" && panel != "permissions" {
			return errors.New("panel is outside the allowlist")
		}
		if state != "open" && state != "closed" {
			return errors.New("panel state is outside the allowlist")
		}
	}
	if name == "edit_cell" {
		if len(args["path"].(string)) > 512 || !workspace.Allowed(args["path"].(string)) || len(args["address"].(string)) > 8 || len(args["value"].(string)) > 512 || !validCellAddress(args["address"].(string)) {
			return errors.New("cell edit arguments exceed the allowed size")
		}
	}
	if name == "reopen" && (len(args["path"].(string)) > 512 || !workspace.Allowed(args["path"].(string))) {
		return errors.New("invalid workspace path")
	}
	if name == "save_copy" && (len(args["name"].(string)) == 0 || len(args["name"].(string)) > 240 || strings.ContainsAny(args["name"].(string), `/\\:`) || !workspace.Allowed(args["name"].(string))) {
		return errors.New("copy name must be a single filename")
	}
	if name == "resolve_discard" && args["choice"] != "confirm" && args["choice"] != "cancel" {
		return errors.New("discard choice must be confirm or cancel")
	}
	return nil
}

var mcpCellPattern = regexp.MustCompile(`^([A-Za-z]{1,3})([1-9][0-9]{0,6})$`)

func validCellAddress(address string) bool {
	match := mcpCellPattern.FindStringSubmatch(address)
	if match == nil {
		return false
	}
	row, err := strconv.Atoi(match[2])
	if err != nil || row > 1048576 {
		return false
	}
	column := 0
	for _, char := range strings.ToUpper(match[1]) {
		column = column*26 + int(char-'A'+1)
	}
	return column <= 16384
}

func objectSchema(properties map[string]any, required ...string) map[string]any {
	schema := map[string]any{"type": "object", "properties": properties, "additionalProperties": false}
	if len(required) != 0 {
		schema["required"] = required
	}
	return schema
}
func toolError(err error) map[string]any {
	return map[string]any{"content": []any{map[string]any{"type": "text", "text": err.Error()}}, "isError": true}
}
func toolResult(v any, isError bool) map[string]any {
	data, _ := json.Marshal(v)
	return map[string]any{"content": []any{map[string]any{"type": "text", "text": string(data)}}, "isError": isError}
}
func writeMessage(w *bufio.Writer, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	if _, err = w.Write(append(b, '\n')); err != nil {
		return err
	}
	return w.Flush()
}

func now() string { return time.Now().UTC().Format(time.RFC3339Nano) }
