package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"

	"github.com/google/uuid"
	"lile/internal/liteio"
)

type nativeBroker struct {
	task      string
	selection NativeSelection
	manager   *liteio.Manager
	runtime   *liteio.NativeManager
	ctx       context.Context
	cancel    context.CancelFunc
	emit      func(string, string)
	serial    sync.Mutex
}

func newNativeBroker(parent context.Context, manager *liteio.Manager, runtime *liteio.NativeManager, task string, selection NativeSelection, emit func(string, string)) (*nativeBroker, error) {
	if selection.Empty() {
		return nil, errors.New("select a desktop window or browser page")
	}
	if selection.Desktop != "" {
		if _, err := liteio.TargetInfo(selection.Desktop); err != nil {
			return nil, errors.New("selected desktop target is invalid")
		}
	}
	if selection.Browser != "" {
		if _, err := liteio.TargetInfo(selection.Browser); err != nil {
			return nil, errors.New("selected browser target is invalid")
		}
	}
	ctx, cancel := context.WithCancel(parent)
	manager.RegisterTask(task, cancel)
	return &nativeBroker{task: task, selection: selection, manager: manager, runtime: runtime, ctx: ctx, cancel: cancel, emit: emit}, nil
}

func (b *nativeBroker) Close() { b.cancel(); b.manager.Release(b.task) }

func (b *nativeBroker) Handle(path string, body []byte) (int, []byte) {
	if !b.serial.TryLock() {
		return 409, brokerError("another native action is pending")
	}
	defer b.serial.Unlock()
	if b.ctx.Err() != nil {
		return 499, brokerError("native task stopped")
	}
	if path == "/native-tools/list" {
		return 200, brokerJSON(map[string]any{"tools": b.tools()})
	}
	if path != "/native-tools/call" {
		return 404, brokerError("unknown native request")
	}
	var request struct {
		Name      string         `json:"name"`
		Arguments map[string]any `json:"arguments"`
	}
	if json.Unmarshal(body, &request) != nil {
		return 400, brokerError("the native request is malformed")
	}
	if request.Arguments == nil {
		request.Arguments = map[string]any{}
	}
	return b.call(request.Name, request.Arguments)
}

func (b *nativeBroker) tools() []map[string]any {
	tools := []map[string]any{}
	if b.selection.Desktop != "" {
		tools = append(tools,
			nativeTool("window_read", nil, nil),
			nativeTool("window_fill", map[string]any{"selector": nativeString(256), "value": nativeString(8192)}, []string{"selector", "value"}),
			nativeTool("window_verify", map[string]any{"selector": nativeString(256), "expected": nativeString(8192)}, []string{"selector", "expected"}))
	}
	if b.selection.Browser != "" {
		tools = append(tools,
			nativeTool("browser_read", nil, nil),
			nativeTool("browser_fill", map[string]any{"selector": nativeString(512), "value": nativeString(8192)}, []string{"selector", "value"}),
			nativeTool("browser_verify", map[string]any{"expected": nativeString(8192)}, []string{"expected"}))
	}
	return tools
}

func nativeTool(name string, properties map[string]any, required []string) map[string]any {
	return map[string]any{"name": name, "inputSchema": map[string]any{"type": "object", "properties": properties, "required": required, "additionalProperties": false}}
}
func nativeString(max int) map[string]any { return map[string]any{"type": "string", "maxLength": max} }

func (b *nativeBroker) call(name string, args map[string]any) (int, []byte) {
	switch name {
	case "window_read":
		if b.selection.Desktop == "" {
			return 403, brokerError("this task did not select a desktop window")
		}
		value, err := liteio.UIARead(b.ctx, b.selection.Desktop)
		return nativeAnswer(value, err)
	case "window_fill":
		if b.selection.Desktop == "" {
			return 403, brokerError("this task did not select a desktop window")
		}
		selector, _ := args["selector"].(string)
		value, _ := args["value"].(string)
		if code, data := b.approve("desktop", selector, value, "fill"); code != 200 {
			return code, data
		}
		result, err := liteio.UIAFill(b.ctx, b.selection.Desktop, selector, value)
		return nativeAnswer(result, err)
	case "window_verify":
		if b.selection.Desktop == "" {
			return 403, brokerError("this task did not select a desktop window")
		}
		selector, _ := args["selector"].(string)
		expected, _ := args["expected"].(string)
		matched, result, err := liteio.UIAVerify(b.ctx, b.selection.Desktop, selector, expected)
		if err == nil {
			result = fmt.Sprintf("matched=%t\n%s", matched, result)
		}
		return nativeAnswer(result, err)
	case "browser_read", "browser_verify", "browser_fill":
		if b.selection.Browser == "" {
			return 403, brokerError("this task did not select a browser page")
		}
		return b.browserCall(name, args)
	default:
		return 403, brokerError("native tool is outside the task allowlist")
	}
}

func (b *nativeBroker) browserCall(name string, args map[string]any) (int, []byte) {
	tool, callArgs := "take_snapshot", map[string]any{}
	if name == "browser_fill" {
		selector, _ := args["selector"].(string)
		value, _ := args["value"].(string)
		if selector == "" || len(selector) > 512 || value == "" || len(value) > 8192 {
			return 400, brokerError("browser fill needs one selector and a value")
		}
		before, err := b.runtime.BrowserCall(b.ctx, b.selection.Browser, "take_snapshot", map[string]any{})
		if err != nil {
			return 502, brokerError("selected browser page could not be inspected")
		}
		if browserNeedsLogin(before) {
			if code, data := b.approve("browser", "login", "", "login"); code != 200 {
				return code, data
			}
			fresh, err := b.runtime.BrowserReadAfterLogin(b.ctx, b.selection.Browser)
			if err != nil || browserNeedsLogin(fresh) {
				return 403, brokerError("login is still required; reselect the page after signing in")
			}
			return 409, brokerError("login completed; review and request the fill again")
		}
		if code, data := b.approve("browser", selector, value, "fill"); code != 200 {
			return code, data
		}
		tool, callArgs = "fill", map[string]any{"selector": selector, "value": value}
	}
	result, err := b.runtime.BrowserCall(b.ctx, b.selection.Browser, tool, callArgs)
	if err != nil {
		if errors.Is(err, liteio.ErrLoginRequired) {
			if code, data := b.approve("browser", "login", "", "login"); code != 200 {
				return code, data
			}
			fresh, checkErr := b.runtime.BrowserReadAfterLogin(b.ctx, b.selection.Browser)
			if checkErr != nil || browserNeedsLogin(fresh) {
				return 403, brokerError("login is still required; reselect the page after signing in")
			}
			return 409, brokerError("login completed; review and request the fill again")
		}
		return 502, brokerError(err.Error())
	}
	text := liteio.ContentText(result)
	if name != "browser_fill" && browserNeedsLogin(result) {
		if code, data := b.approve("browser", "login", "", "login"); code != 200 {
			return code, data
		}
		result, err = b.runtime.BrowserReadAfterLogin(b.ctx, b.selection.Browser)
		if err != nil {
			return 502, brokerError("selected page could not be rechecked after login")
		}
		text = liteio.ContentText(result)
		if browserNeedsLogin(result) {
			return 403, brokerError("login is still required; reselect the page after signing in")
		}
	}
	if name == "browser_verify" {
		expected, _ := args["expected"].(string)
		if expected == "" || len(expected) > 8192 {
			return 400, brokerError("verification needs expected text")
		}
		text = fmt.Sprintf("matched=%t\n%s", strings.Contains(text, expected), text)
	}
	return 200, brokerJSON(map[string]any{"text": text})
}

func browserNeedsLogin(result map[string]any) bool { return liteio.NeedsLogin(result) }

func loginOrCredential(text string) bool {
	lower := strings.ToLower(text)
	for _, marker := range []string{"type=password", "password", "one-time code", "one time code", "verification code", "otp", "sign in", "log in", "login required", "密码", "验证码", "扫码登录", "请登录", "登录后", "登录账号"} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

func (b *nativeBroker) approve(surface, target, value, action string) (int, []byte) {
	selection := b.selection.Desktop
	if surface == "browser" {
		selection = b.selection.Browser
	}
	label := surface
	if selected, err := liteio.TargetInfo(selection); err == nil {
		label = selected.Label
	}
	encoded, _ := json.Marshal(value)
	approval := liteio.Approval{ID: uuid.NewString(), Task: b.task, Surface: surface, Context: label, Target: target, Action: action, Value: string(encoded)}
	decision, err := b.manager.Request(approval)
	if err != nil {
		return 502, brokerError("the request cannot be shown to the user")
	}
	if action == "login" {
		b.emit("tool", "Sign in in the selected Chrome tab, then confirm to check the page again.")
	} else {
		b.emit("tool", "Native task requested a fill action. Review the selected target and value.")
	}
	approved, err := b.manager.Wait(b.ctx, decision)
	if err != nil {
		return 499, brokerError("task stopped before approval")
	}
	if !approved {
		return 403, brokerError("the user declined the action")
	}
	return 200, nil
}

func nativeAnswer(value string, err error) (int, []byte) {
	if err != nil {
		return 502, brokerError(err.Error())
	}
	return 200, brokerJSON(map[string]any{"text": value})
}
func brokerError(message string) []byte { return brokerJSON(map[string]any{"error": message}) }
func brokerJSON(value any) []byte       { data, _ := json.Marshal(value); return data }
