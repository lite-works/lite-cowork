package appmcp

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"testing"
)

type fakeLiteAppsController struct {
	workspace string
	appID     string
	name      string
	args      json.RawMessage
}

func (f *fakeLiteAppsController) AuthorizedApps(_ context.Context, workspace string) ([]AuthorizedLiteApp, error) {
	f.workspace = workspace
	return []AuthorizedLiteApp{{AppID: "ordering", Tools: []string{"cellar_calculate"}}}, nil
}
func (f *fakeLiteAppsController) Tools(_ context.Context, workspace, appID string) ([]LiteAppTool, error) {
	f.workspace, f.appID = workspace, appID
	return []LiteAppTool{{Name: "cellar_calculate", InputSchema: json.RawMessage(`{"type":"object"}`)}}, nil
}
func (f *fakeLiteAppsController) Call(_ context.Context, workspace, appID, name string, args json.RawMessage) (json.RawMessage, error) {
	f.workspace, f.appID, f.name, f.args = workspace, appID, name, append(json.RawMessage(nil), args...)
	return json.RawMessage(`{"reviewedDraftCount":2}`), nil
}

type fakeController struct {
	calls     []string
	workspace string
}

func (f *fakeController) ScreenState(_ context.Context, workspace string) (map[string]any, error) {
	f.workspace = workspace
	f.calls = append(f.calls, "state")
	return map[string]any{"page": "workspace", "workspace": workspace, "selected": "stock.csv", "stateVersion": 3}, nil
}
func (f *fakeController) Navigate(_ context.Context, workspace, path string, back bool) (map[string]any, error) {
	f.workspace = workspace
	if strings.Contains(path, "..") || strings.ContainsAny(path, "/\\:") {
		return nil, errDenied{}
	}
	if back {
		f.calls = append(f.calls, "back")
	} else {
		f.calls = append(f.calls, "navigate:"+path)
	}
	return map[string]any{"page": "file", "workspace": workspace, "selected": path, "stateVersion": 4}, nil
}
func (f *fakeController) Screenshot(_ context.Context, workspace, action string) (Screenshot, error) {
	f.workspace = workspace
	f.calls = append(f.calls, "screenshot:"+action)
	return Screenshot{PNG: []byte("\x89PNG\r\n\x1a\nsynthetic"), ActionID: action, StateVersion: 4, Timestamp: "2026-12-23T00:00:00Z"}, nil
}
func (f *fakeController) Action(_ context.Context, workspace, action string, args map[string]any) (map[string]any, error) {
	f.workspace = workspace
	f.calls = append(f.calls, action)
	return map[string]any{"page": action, "workspace": workspace, "args": args, "stateVersion": 5}, nil
}

type errDenied struct{}

func (errDenied) Error() string { return "path is outside authorized workspace" }

func TestStdioMCPVerticalSliceAndNegativeCases(t *testing.T) {
	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"screen_state","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"navigate","arguments":{"path":"stock.csv"}}}`,
		`{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"back","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"screenshot","arguments":{"actionId":"frame-004"}}}`,
		`{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"navigate","arguments":{"path":"..\\private.txt"}}}`,
		`{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"run_shell","arguments":{"command":"whoami"}}}`,
		`{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"edit_cell","arguments":{"path":"stock.xlsx","address":"F3","value":"12"}}}`,
		`{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"save_copy","arguments":{"name":"..\\escape.xlsx"}}}`,
		`{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"save_copy","arguments":{"name":"stock-copy.xlsx"}}}`,
		`{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"edit_cell","arguments":{"path":"stock.xlsx","address":"XFE1","value":"12"}}}`,
		`{"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"list_files","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":14,"method":"tools/call","params":{"name":"search","arguments":{"query":"sku"}}}`,
		`{"jsonrpc":"2.0","id":15,"method":"tools/call","params":{"name":"cancel","arguments":{"command":"delete"}}}`,
		`{"jsonrpc":"2.0","id":16,"method":"tools/call","params":{"name":"navigate","arguments":{"destination":"settings","section":"model"}}}`,
		`{"jsonrpc":"2.0","id":17,"method":"tools/call","params":{"name":"navigate","arguments":{"path":"stock.csv","destination":"files"}}}`,
		`{"jsonrpc":"2.0","id":18,"method":"tools/call","params":{"name":"navigate","arguments":{"destination":"arbitrary"}}}`,
		`{"jsonrpc":"2.0","id":19,"method":"tools/call","params":{"name":"set_zoom","arguments":{"percent":125}}}`,
		`{"jsonrpc":"2.0","id":20,"method":"tools/call","params":{"name":"set_zoom","arguments":{"percent":201}}}`,
		`{"jsonrpc":"2.0","id":21,"method":"tools/call","params":{"name":"set_window_state","arguments":{"state":"maximized"}}}`,
		`{"jsonrpc":"2.0","id":22,"method":"tools/call","params":{"name":"open_suggestion","arguments":{"paragraph":2}}}`,
		`{"jsonrpc":"2.0","id":23,"method":"tools/call","params":{"name":"cancel_suggestion","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":24,"method":"tools/call","params":{"name":"scroll_to","arguments":{"target":"document-bottom"}}}`,
		`{"jsonrpc":"2.0","id":25,"method":"tools/call","params":{"name":"open_suggestion","arguments":{"paragraph":0}}}`,
		`{"jsonrpc":"2.0","id":26,"method":"tools/call","params":{"name":"open_suggestion","arguments":{"paragraph":1.5}}}`,
		`{"jsonrpc":"2.0","id":27,"method":"tools/call","params":{"name":"scroll_to","arguments":{"target":"arbitrary"}}}`,
		`{"jsonrpc":"2.0","id":28,"method":"tools/call","params":{"name":"cancel_suggestion","arguments":{"path":"../outside"}}}`,
		`{"jsonrpc":"2.0","id":29,"method":"tools/call","params":{"name":"scroll_to","arguments":{"target":"file-list-bottom"}}}`,
		`{"jsonrpc":"2.0","id":30,"method":"tools/call","params":{"name":"set_draft","arguments":{"text":"synthetic draft"}}}`,
		`{"jsonrpc":"2.0","id":31,"method":"tools/call","params":{"name":"clear_draft","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":32,"method":"tools/call","params":{"name":"set_draft","arguments":{"text":"too much?","submit":true}}}`,
		`{"jsonrpc":"2.0","id":33,"method":"tools/call","params":{"name":"set_panel","arguments":{"panel":"tools","state":"open"}}}`,
		`{"jsonrpc":"2.0","id":34,"method":"tools/call","params":{"name":"set_panel","arguments":{"panel":"credentials","state":"open"}}}`,
	}, "\n")
	controller := &fakeController{}
	var output bytes.Buffer
	if err := (Server{Workspace: "synthetic-workspace", Controller: controller, In: strings.NewReader(input), Out: &output}).Run(context.Background()); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(output.String()), "\n")
	if len(lines) != 34 {
		t.Fatalf("responses=%d, want 34 (notifications have no response): %s", len(lines), output.String())
	}
	responses := map[int]map[string]any{}
	for _, line := range lines {
		var v map[string]any
		if err := json.Unmarshal([]byte(line), &v); err != nil {
			t.Fatal(err)
		}
		id := int(v["id"].(float64))
		responses[id] = v
	}
	init := responses[1]["result"].(map[string]any)
	if init["protocolVersion"] != protocolVersion {
		t.Fatalf("initialize result: %#v", init)
	}
	list := responses[2]["result"].(map[string]any)["tools"].([]any)
	if len(list) != 28 {
		t.Fatalf("tools/list returned %d tools", len(list))
	}
	toolNames := map[string]bool{}
	for _, raw := range list {
		toolNames[raw.(map[string]any)["name"].(string)] = true
	}
	for _, name := range []string{"preview_skill_fixture", "cancel_skill_fixture", "confirm_skill_fixture", "preview_public_skill_link_sample", "submit_public_skill_link_chat_sample", "confirm_public_skill_link_chat_sample", "cancel_public_skill_link_sample", "open_apps_manager"} {
		if !toolNames[name] {
			t.Fatalf("tools/list missing %q", name)
		}
	}
	for _, id := range []int{3, 4, 5} {
		result := responses[id]["result"].(map[string]any)
		if result["isError"] != false {
			t.Fatalf("success call %d: %#v", id, result)
		}
	}
	shot := responses[6]["result"].(map[string]any)["content"].([]any)
	if len(shot) != 2 || shot[1].(map[string]any)["mimeType"] != "image/png" {
		t.Fatalf("screenshot did not return MCP image content: %#v", shot)
	}
	var frame map[string]any
	if err := json.Unmarshal([]byte(shot[0].(map[string]any)["text"].(string)), &frame); err != nil {
		t.Fatal(err)
	}
	if frame["frameIndex"] != float64(1) || frame["actionId"] != "frame-004" || frame["stateVersion"] != float64(4) || frame["timestamp"] == "" {
		t.Fatalf("screenshot chronology metadata is incomplete: %#v", frame)
	}
	if responses[7]["result"].(map[string]any)["isError"] != true {
		t.Fatalf("workspace escape was not denied: %#v", responses[7])
	}
	if responses[8]["result"].(map[string]any)["isError"] != true {
		t.Fatalf("unknown tool was not denied: %#v", responses[8])
	}
	if responses[9]["result"].(map[string]any)["isError"] != false {
		t.Fatalf("typed XLSX edit was rejected: %#v", responses[9])
	}
	if responses[10]["result"].(map[string]any)["isError"] != true {
		t.Fatalf("copy path escape was not rejected: %#v", responses[10])
	}
	if responses[11]["result"].(map[string]any)["isError"] != false {
		t.Fatalf("valid save-copy call was rejected: %#v", responses[11])
	}
	if responses[12]["result"].(map[string]any)["isError"] != true {
		t.Fatalf("out-of-range XLSX cell was not rejected: %#v", responses[12])
	}
	for _, id := range []int{13, 14} {
		if responses[id]["result"].(map[string]any)["isError"] != false {
			t.Fatalf("allowed action %d was rejected: %#v", id, responses[id])
		}
	}
	if responses[15]["result"].(map[string]any)["isError"] != true {
		t.Fatalf("unexpected action field was not rejected: %#v", responses[15])
	}
	if responses[16]["result"].(map[string]any)["isError"] != false || !strings.Contains(strings.Join(controller.calls, ","), "navigate_page") {
		t.Fatalf("settings route was rejected or not sent through the typed app controller: %#v", responses[16])
	}
	for _, id := range []int{17, 18, 20} {
		if responses[id]["result"].(map[string]any)["isError"] != true {
			t.Fatalf("unsafe/invalid request %d was not rejected: %#v", id, responses[id])
		}
	}
	for _, id := range []int{19, 21} {
		if responses[id]["result"].(map[string]any)["isError"] != false {
			t.Fatalf("allowlisted window action %d was rejected: %#v", id, responses[id])
		}
	}
	for _, id := range []int{22, 23, 24, 29} {
		if responses[id]["result"].(map[string]any)["isError"] != false {
			t.Fatalf("allowlisted DOCX action %d was rejected: %#v", id, responses[id])
		}
	}
	for _, id := range []int{25, 26, 27, 28} {
		if responses[id]["result"].(map[string]any)["isError"] != true {
			t.Fatalf("invalid DOCX action %d was accepted: %#v", id, responses[id])
		}
	}
	for _, id := range []int{30, 31} {
		if responses[id]["result"].(map[string]any)["isError"] != false {
			t.Fatalf("draft action %d was rejected: %#v", id, responses[id])
		}
	}
	if responses[32]["result"].(map[string]any)["isError"] != true {
		t.Fatal("unexpected submit field was accepted by set_draft")
	}
	if responses[33]["result"].(map[string]any)["isError"] != false {
		t.Fatal("allowlisted settings panel was rejected")
	}
	if responses[34]["result"].(map[string]any)["isError"] != true {
		t.Fatal("unknown settings panel was accepted")
	}
	state := responses[3]["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string)
	if strings.Contains(state, "synthetic-workspace") || strings.Contains(state, "stock.csv") {
		t.Fatalf("private workspace or selection identity leaked in semantic state: %s", state)
	}
	if controller.workspace != "synthetic-workspace" {
		t.Fatalf("workspace binding was not passed on every call: %q", controller.workspace)
	}
}

func TestStdioMCPRefusesUnboundServer(t *testing.T) {
	var output bytes.Buffer
	err := (Server{Controller: &fakeController{}, In: strings.NewReader(""), Out: &output}).Run(context.Background())
	if err == nil || !strings.Contains(err.Error(), "one workspace") {
		t.Fatalf("unbound server must fail closed, got %v", err)
	}
}

func TestLiteAppToolsAreExplicitlyOptedInAndWorkspaceBound(t *testing.T) {
	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"liteapps_authorized","arguments":{}}}`,
	}, "\n")
	var disabled bytes.Buffer
	if err := (Server{Workspace: "ws-synthetic", Controller: &fakeController{}, In: strings.NewReader(input), Out: &disabled}).Run(context.Background()); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(disabled.String(), "liteapps_authorized") || strings.Contains(disabled.String(), "cellar_calculate") || strings.Contains(disabled.String(), "liteapp_windows") {
		t.Fatalf("LiteApp tools appeared without explicit opt-in: %s", disabled.String())
	}

	controller := &fakeLiteAppsController{}
	enabledInput := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"liteapps_authorized","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"liteapp_tools","arguments":{"appId":"../ordering"}}}`,
		`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"liteapp_call","arguments":{"appId":"ordering","tool":"cellar_calculate","arguments":{"itemId":"x"}}}}`,
		`{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"liteapp_call","arguments":{"appId":"ordering","tool":"cellar_calculate","arguments":{"itemId":"x"},"callerToken":"secret"}}}`,
	}, "\n")
	var enabled bytes.Buffer
	if err := (Server{Workspace: "ws-synthetic", Controller: &fakeController{}, LiteApps: controller, In: strings.NewReader(enabledInput), Out: &enabled}).Run(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(enabled.String(), "liteapps_authorized") || !strings.Contains(enabled.String(), "liteapp_call") {
		t.Fatalf("opt-in tools were not listed: %s", enabled.String())
	}
	if controller.workspace != "ws-synthetic" || controller.appID != "ordering" || controller.name != "cellar_calculate" || string(controller.args) != `{"itemId":"x"}` {
		t.Fatalf("LiteApp call lost binding or args: %#v", controller)
	}
	var responses []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(enabled.String()), "\n") {
		var response map[string]any
		if err := json.Unmarshal([]byte(line), &response); err != nil {
			t.Fatal(err)
		}
		responses = append(responses, response)
	}
	for _, id := range []float64{3, 5} {
		found := false
		for _, response := range responses {
			if response["id"] == id && response["result"].(map[string]any)["isError"] == true {
				found = true
			}
		}
		if !found {
			t.Fatalf("unsafe LiteApp tool request %v was not rejected: %s", id, enabled.String())
		}
	}
}

func TestLoopbackAITestToolsAreExplicitAndTyped(t *testing.T) {
	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"set_ask_mode","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"submit_ask","arguments":{"prompt":"unexpected"}}}`,
	}, "\n")
	var disabled bytes.Buffer
	if err := (Server{Workspace: "synthetic-workspace", Controller: &fakeController{}, In: strings.NewReader(input), Out: &disabled}).Run(context.Background()); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(disabled.String(), `"name":"submit_ask"`) || !strings.Contains(disabled.String(), `"isError":true`) {
		t.Fatalf("test-only tools were exposed or accepted while disabled: %s", disabled.String())
	}

	var enabled bytes.Buffer
	if err := (Server{Workspace: "synthetic-workspace", Controller: &fakeController{}, LoopbackAITest: true, In: strings.NewReader(input), Out: &enabled}).Run(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(enabled.String(), `"name":"new_task"`) || !strings.Contains(enabled.String(), `"name":"submit_ask"`) || !strings.Contains(enabled.String(), `"name":"stop_ask"`) {
		t.Fatalf("explicit loopback mode did not expose the typed tools: %s", enabled.String())
	}
	if strings.Count(enabled.String(), `"isError":true`) != 1 {
		t.Fatalf("unexpected arguments were not rejected exactly once: %s", enabled.String())
	}
}

func TestTypedActionArgsRejectUnsafeAndUnexpectedFields(t *testing.T) {
	cases := []struct {
		name string
		args map[string]any
	}{
		{"edit_cell", map[string]any{"path": "../outside.xlsx", "address": "B2", "value": "9"}},
		{"edit_cell", map[string]any{"path": "stock.xlsx", "address": "XFE1", "value": "9"}},
		{"save_copy", map[string]any{"name": "CON.xlsx"}},
		{"save_copy", map[string]any{"name": "restock-copy.xlsx", "path": "../outside.xlsx"}},
		{"resolve_discard", map[string]any{"choice": "confirm", "force": true}},
		{"open_suggestion", map[string]any{"paragraph": float64(0)}},
		{"open_suggestion", map[string]any{"paragraph": float64(1.5)}},
		{"open_suggestion", map[string]any{"paragraph": float64(2), "path": "../outside.docx"}},
		{"scroll_to", map[string]any{"target": "arbitrary"}},
	}
	for _, test := range cases {
		if err := validateActionArgs(test.name, test.args); err == nil {
			t.Errorf("%s accepted unsafe arguments %#v", test.name, test.args)
		}
	}
	for _, test := range []struct {
		name string
		args map[string]any
	}{
		{"edit_cell", map[string]any{"path": "stock.xlsx", "address": "B2", "value": "9"}},
		{"save_copy", map[string]any{"name": "restock-copy.xlsx"}},
		{"reopen", map[string]any{"path": "stock.xlsx"}},
		{"scroll_to", map[string]any{"target": "file-list-top"}},
		{"scroll_to", map[string]any{"target": "file-list-middle"}},
		{"scroll_to", map[string]any{"target": "file-list-bottom"}},
		{"set_draft", map[string]any{"text": "synthetic draft"}},
		{"clear_draft", map[string]any{}},
		{"set_panel", map[string]any{"panel": "model", "state": "open"}},
	} {
		if err := validateActionArgs(test.name, test.args); err != nil {
			t.Errorf("valid %s rejected: %v", test.name, err)
		}
	}
	if err := validateActionArgs("set_draft", map[string]any{"text": strings.Repeat("x", 20001)}); err == nil {
		t.Fatal("oversized draft was accepted")
	}
	if err := validateActionArgs("set_panel", map[string]any{"panel": "credentials", "state": "open"}); err == nil {
		t.Fatal("unknown settings panel was accepted")
	}
}

func TestPrivacyStateReportsSpreadsheetAddressWithoutValues(t *testing.T) {
	preview := map[string]any{"name": "nocrap", "fileCount": 2, "commit": "0123456789012345678901234567890123456789"}
	state := privacyState(map[string]any{"activeCellAddress": "D6", "selectionInViewport": true, "refreshFailed": true, "fileListScrollTop": 432, "savedDraftCount": 2, "skillInstallPreviewDetails": preview, "cellValue": "private content", "workspace": "private path"})
	if state["activeCellAddress"] != "D6" || state["selectionInViewport"] != true {
		t.Fatalf("spreadsheet selection was not reported accurately: %#v", state)
	}
	if state["refreshFailed"] != true {
		t.Fatalf("workspace refresh failure was omitted from semantic state: %#v", state)
	}
	if state["fileListScrollTop"] != 432 {
		t.Fatalf("file-list scroll position was omitted from semantic state: %#v", state)
	}
	if state["savedDraftCount"] != 2 {
		t.Fatalf("saved draft count was omitted from semantic state: %#v", state)
	}
	if got := state["skillInstallPreviewDetails"]; got == nil {
		t.Fatalf("fixed Skill preview metadata was omitted: %#v", state)
	}
	if _, ok := state["cellValue"]; ok {
		t.Fatalf("cell contents leaked through semantic state: %#v", state)
	}
	if _, ok := state["workspace"]; ok {
		t.Fatalf("workspace leaked through semantic state: %#v", state)
	}
}

func TestPrivacyStateExposesSelectedModelOnlyInLoopbackFixture(t *testing.T) {
	private := privacyState(map[string]any{"providerReady": true, "selectedModelLabel": "synthetic-local"})
	if _, ok := private["selectedModelLabel"]; ok {
		t.Fatalf("model label leaked outside the isolated fixture: %#v", private)
	}
	fixture := privacyState(map[string]any{"loopbackAITest": true, "providerReady": true, "selectedModelLabel": "synthetic-local"})
	if fixture["selectedModelLabel"] != "synthetic-local" || fixture["providerReady"] != true {
		t.Fatalf("fixture model readiness was not reported: %#v", fixture)
	}
}

func TestPrivacyStateAllowsOnlyFixedAccessModes(t *testing.T) {
	for _, test := range []struct{ input, want string }{{"ask", "ask"}, {"auto", "auto"}, {"full", "full"}, {"secret", "unknown"}} {
		state := privacyState(map[string]any{"accessMode": test.input})
		if state["accessMode"] != test.want {
			t.Fatalf("access mode %q = %#v, want %q", test.input, state["accessMode"], test.want)
		}
	}
}

func TestPrivacyStateRestrictsSettingsTargets(t *testing.T) {
	for _, test := range []struct{ input, want string }{{"tools", "tools"}, {"permissions", "permissions"}, {"both", "both"}, {"private-path", "none"}} {
		state := privacyState(map[string]any{"settingsTarget": test.input})
		if state["settingsTarget"] != test.want {
			t.Fatalf("settings target %q = %#v, want %q", test.input, state["settingsTarget"], test.want)
		}
	}
}

func TestDeliveriesIsAnAllowlistedRealAppRoute(t *testing.T) {
	if err := validateNavigateArgs("", "deliveries", "", map[string]any{"destination": "deliveries"}); err != nil {
		t.Fatalf("Deliveries route was rejected: %v", err)
	}
	if err := validateNavigateArgs("", "deliveries-elsewhere", "", map[string]any{"destination": "deliveries-elsewhere"}); err == nil {
		t.Fatal("unknown route was accepted")
	}
}

type fakeWindowController struct {
	fakeController
	calls  []string
	handle string
}

func (f *fakeWindowController) OpenManager(_ context.Context, workspace string) error {
	f.workspace = workspace
	f.calls = append(f.calls, "open-manager")
	return nil
}
func (f *fakeWindowController) Windows(_ context.Context, workspace string) ([]LiteAppWindow, error) {
	f.workspace = workspace
	f.calls = append(f.calls, "windows")
	return []LiteAppWindow{{WindowID: f.handle, AppID: "ordering", Standalone: true}}, nil
}
func (f *fakeWindowController) WindowAction(_ context.Context, workspace, id, action, appID string, standalone bool) (map[string]json.RawMessage, error) {
	f.workspace = workspace
	f.calls = append(f.calls, action)
	if id != f.handle {
		return nil, errDenied{}
	}
	shot := json.RawMessage(nil)
	if action == "screenshot" {
		shot = json.RawMessage(`"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/2ioAAAAASUVORK5CYII="`)
	}
	if action == "open_app" && (!standalone || appID != "news") {
		return nil, errDenied{}
	}
	return map[string]json.RawMessage{"windowId": json.RawMessage(`"` + id + `"`), "appId": json.RawMessage(`"ordering"`), "state": json.RawMessage(`{"visible":true}`), "screenshot": shot}, nil
}

func TestLiteAppWindowToolsAreWorkspaceBoundAndTyped(t *testing.T) {
	controller := &fakeWindowController{handle: "opaque_window_handle_123"}
	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"liteapps_open_manager","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"liteapp_windows","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"liteapp_window","arguments":{"windowId":"opaque_window_handle_123","action":"state"}}}`,
		`{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"liteapp_window","arguments":{"windowId":"opaque_window_handle_123","action":"screenshot"}}}`,
		`{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"liteapp_window","arguments":{"windowId":"opaque_window_handle_123","action":"open_app","appId":"news","standalone":true}}}`,
		`{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"liteapp_window","arguments":{"windowId":"opaque_window_handle_123","action":"open_app","appId":"../x"}}}`,
		`{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"liteapp_window","arguments":{"windowId":"opaque_window_handle_123","action":"open_app","appId":"news"}}}`,
	}, "\n")
	var out bytes.Buffer
	if err := (Server{Workspace: "bound-workspace", Controller: controller, LiteAppWindows: controller, In: strings.NewReader(input), Out: &out}).Run(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "liteapps_open_manager") || !strings.Contains(out.String(), "liteapp_windows") || !strings.Contains(out.String(), "liteapp_window") {
		t.Fatalf("window MCP methods missing: %s", out.String())
	}
	if controller.workspace != "bound-workspace" || strings.Join(controller.calls[0:5], ",") != "open-manager,windows,state,screenshot,open_app" {
		t.Fatalf("window calls lost workspace or sequence: %#v", controller)
	}
	if strings.Count(out.String(), `"isError":true`) < 2 {
		t.Fatalf("unsafe app ID or missing standalone was accepted: %s", out.String())
	}
	if !strings.Contains(out.String(), `"type":"image"`) || !strings.Contains(out.String(), `"mimeType":"image/png"`) {
		t.Fatalf("screenshot was not a standard MCP image block: %s", out.String())
	}
}

func TestLiteAppMCPInvalidInitializeStopsBeforeToolsOrCall(t *testing.T) {
	var sent []string
	write := func(message map[string]any) error {
		method, _ := message["method"].(string)
		sent = append(sent, method)
		return nil
	}
	read := func(id int) (json.RawMessage, error) {
		return json.RawMessage(`{"protocolVersion":"2025-03-26","serverInfo":{"name":"liteapp-ordering"}}`), nil
	}
	_, err := runLiteAppMCPSequence(write, read, "ordering", "cellar_calculate", json.RawMessage(`{"itemId":"x"}`))
	if err == nil {
		t.Fatal("incompatible initialize response was accepted")
	}
	if len(sent) != 1 || sent[0] != "initialize" {
		t.Fatalf("tools/list or call continued after invalid initialize: %#v", sent)
	}
}

func TestSafeLiteAppFailurePreservesBusinessErrorsWithoutPathsOrTokens(t *testing.T) {
	if got := safeLiteAppFailure("app storage changed; refresh before retrying"); got != "app storage changed; refresh before retrying" {
		t.Fatalf("business error was lost: %q", got)
	}
	if got := safeLiteAppFailure(`failed at C:\private\data`); got != "tool failed" {
		t.Fatalf("path leaked through error: %q", got)
	}
	if got := safeLiteAppFailure(strings.Repeat("a", 64)); got != "tool failed" {
		t.Fatalf("token-like value leaked through error: %q", got)
	}
}
