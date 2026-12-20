package liteio

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"time"
)

// Broker is the task scoped host broker of the capability. It owns one local
// helper process, keeps the permits on the host and asks the user before
// every action.
type Broker struct {
	task    string
	env     map[string]string
	context map[string]string
	emit    func(kind, text string)
	manager *Manager
	ctx     context.Context
	cancel  context.CancelFunc
	mu      sync.Mutex
	client  *mcpClient
	consent string
	serial  sync.Mutex
}

// NewBroker prepares the broker of one task. The task may only use the
// surfaces the user selected and enabled.
func NewBroker(parent context.Context, manager *Manager, task string, selection Selection, emit func(kind, text string)) (*Broker, error) {
	if selection.Empty() {
		return nil, errors.New("the task selected no Lite IO target")
	}
	status := manager.Status()
	if !status.Installed {
		return nil, errors.New("Lite IO is not installed")
	}
	env, err := targetEnv(selection)
	if err != nil {
		return nil, err
	}
	labels, err := targetLabels(selection)
	if err != nil {
		return nil, err
	}
	if selection.Desktop != "" && !status.Computer {
		return nil, errors.New("Lite IO computer use is off")
	}
	if selection.Browser != "" && !status.Browser {
		return nil, errors.New("Lite IO browser use is off")
	}
	if _, err = manager.Program(); err != nil {
		return nil, err
	}
	dir, err := os.MkdirTemp("", "lite-io-consent-")
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(parent)
	manager.mu.Lock()
	manager.active[task] = cancel
	manager.mu.Unlock()
	return &Broker{
		task: task, env: env, context: labels, emit: emit,
		manager: manager, ctx: ctx, cancel: cancel, consent: dir,
	}, nil
}

// targetLabels reads the labels of the selected targets.
func targetLabels(selection Selection) (map[string]string, error) {
	labels := map[string]string{}
	if selection.Desktop != "" {
		target, err := decodeTarget(selection.Desktop)
		if err != nil {
			return nil, err
		}
		labels["desktop"] = oneLine(fmt.Sprint(target["label"]))
	}
	if selection.Browser != "" {
		target, err := decodeTarget(selection.Browser)
		if err != nil {
			return nil, err
		}
		labels["browser"] = oneLine(fmt.Sprint(target["label"]))
	}
	return labels, nil
}

// Task returns the task this broker belongs to.
func (b *Broker) Task() string { return b.task }

// Close stops the local helper and every child it started.
func (b *Broker) Close() {
	b.cancel()
	b.serial.Lock()
	defer b.serial.Unlock()
	b.mu.Lock()
	client := b.client
	b.client = nil
	b.mu.Unlock()
	if client != nil {
		client.close()
	}
	b.manager.Release(b.task)
	if b.consent != "" {
		_ = os.RemoveAll(b.consent)
	}
}

// helper starts the local helper of the task. One child serves the whole
// task, so the driver of each surface stays warm.
func (b *Broker) helper() (*mcpClient, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.client != nil {
		return b.client, nil
	}
	program, err := b.manager.Program()
	if err != nil {
		return nil, err
	}
	extra := map[string]string{"LITE_IO_TASK_ID": b.task, "LITE_IO_HOST_CONSENT_DIR": b.consent}
	for name, value := range b.env {
		extra[name] = value
	}
	client, err := startMCP(b.ctx, program, []string{"host-mcp"}, osEnv(extra))
	if err != nil {
		return nil, errors.New("the local Lite IO helper cannot be started")
	}
	b.client = client
	return client, nil
}

// Handle answers one request of the task. Only the three model facing tools
// are reachable, so a task can never approve an action.
func (b *Broker) Handle(path string, body []byte) (int, []byte) {
	if !b.serial.TryLock() {
		return 409, errorBody("another Lite IO action is pending")
	}
	defer b.serial.Unlock()
	if b.ctx.Err() != nil {
		return 499, errorBody("Lite IO stopped")
	}
	args := map[string]any{}
	if len(body) > 0 {
		if err := json.Unmarshal(body, &args); err != nil {
			return 400, errorBody("the request is malformed")
		}
	}
	switch path {
	case "/lite-io/observe":
		return b.observe(args)
	case "/lite-io/verify":
		return b.verify(args)
	case "/lite-io/act":
		return b.act(args)
	default:
		return 404, errorBody("unknown request")
	}
}

// observe reads the fresh state of one target.
func (b *Broker) observe(args map[string]any) (int, []byte) {
	surface, _ := args["surface"].(string)
	if !b.allowed(surface) {
		return 403, errorBody("this task may not read that surface")
	}
	client, err := b.helper()
	if err != nil {
		return 502, errorBody(err.Error())
	}
	result, err := client.call(b.ctx, "observe", map[string]any{"surface": surface})
	if err != nil {
		return 502, errorBody(err.Error())
	}
	view := contentJSON(result)
	delete(view, "ticket")
	return 200, jsonBody(view)
}

// verify checks the fresh state of one target.
func (b *Broker) verify(args map[string]any) (int, []byte) {
	surface, _ := args["surface"].(string)
	expected, _ := args["expected"].(string)
	if !b.allowed(surface) {
		return 403, errorBody("this task may not read that surface")
	}
	if expected == "" || len(expected) > 160 {
		return 400, errorBody("the expected text is missing")
	}
	client, err := b.helper()
	if err != nil {
		return 502, errorBody(err.Error())
	}
	result, err := client.call(b.ctx, "verify", map[string]any{
		"surface": surface, "expected": expected,
	})
	if err != nil {
		return 502, errorBody(err.Error())
	}
	return 200, jsonBody(contentJSON(result))
}

// act asks the user for one action and runs it after the approval. The
// ticket of the host never reaches the model.
func (b *Broker) act(args map[string]any) (int, []byte) {
	surface, _ := args["surface"].(string)
	action, _ := args["action"].(string)
	target, _ := args["target"].(string)
	value, hasValue := args["value"].(string)
	if !b.allowed(surface) {
		return 403, errorBody("this task may not use that surface")
	}
	switch action {
	case "click", "fill", "key", "scroll", "navigate":
	default:
		return 400, errorBody("unknown action")
	}
	if action == "click" && hasValue {
		return 400, errorBody("a click takes no value")
	}
	if action != "click" && !hasValue {
		return 400, errorBody("this action needs a value")
	}
	if target == "" || len(target) > 200 || strings.ContainsAny(target, "\r\n") {
		return 400, errorBody("the control is missing")
	}
	if hasValue && len(value) > 1024 {
		return 400, errorBody("the value is too long")
	}
	// Chrome adds focus and value attributes to a populated control. Bind
	// the approval to its complete current line, never to a partial name.
	if surface == "browser" && (action == "fill" || action == "click") {
		code, data := b.observe(map[string]any{"surface": surface})
		if code != 200 {
			return code, data
		}
		var snapshot struct {
			Text string `json:"text"`
		}
		if json.Unmarshal(data, &snapshot) != nil {
			return 502, errorBody("invalid browser observation")
		}
		full, err := browserControl(snapshot.Text, target)
		if err != nil {
			return 409, errorBody(err.Error())
		}
		target = full
	}
	approval := Approval{
		ID:      newID(),
		Task:    b.task,
		Surface: surface,
		Context: b.context[surface],
		Target:  target,
		Action:  action,
	}
	if hasValue {
		approval.Value = value
	}
	decision, err := b.manager.Request(approval)
	if err != nil {
		return 502, errorBody("the request cannot be shown to the user")
	}
	b.emit("tool", "Lite IO requests "+action+" on "+surface+". Review the action on this PC.")
	approved, err := b.manager.Wait(b.ctx, decision)
	if err != nil {
		return 499, errorBody("the task stopped before the decision")
	}
	if !approved {
		b.emit("tool", "Lite IO: the user declined "+action+" on "+surface+".")
		return 403, errorBody("the user declined this action")
	}
	client, err := b.helper()
	if err != nil {
		return 502, errorBody(err.Error())
	}
	authorize := map[string]any{
		"surface": surface, "action": action, "target": target,
	}
	if hasValue {
		authorize["value"] = value
	}
	granted, err := b.authorize(client, authorize)
	if err != nil {
		return 502, errorBody(err.Error())
	}
	decoded := contentJSON(granted)
	ticket, _ := decoded["ticket"].(string)
	if ticket == "" {
		return 502, errorBody("the local helper did not issue a ticket")
	}
	call := map[string]any{"ticket": ticket, "action": action, "target": target}
	if hasValue {
		call["value"] = value
	}
	if !b.allowed(surface) {
		return 403, errorBody("Lite IO revoked")
	}
	done, err := client.call(b.ctx, "act", call)
	if err != nil {
		b.emit("tool", "Lite IO: the action did not complete. Observe the target again.")
		return 502, errorBody(err.Error())
	}
	fresh, err := client.call(b.ctx, "observe", map[string]any{"surface": surface})
	if err != nil {
		return 200, jsonBody(map[string]any{
			"dispatched": true, "verification_required": true,
		})
	}
	view := contentJSON(fresh)
	delete(view, "ticket")
	b.emit("tool", "Lite IO: "+action+" dispatched. Verify the result.")
	return 200, jsonBody(map[string]any{
		"dispatched":            contentJSON(done)["dispatched"] == true,
		"verification_required": true,
		"observation":           view,
	})
}

func browserControl(snapshot, target string) (string, error) {
	var found string
	// Accept either the exact snapshot line or a complete role and quoted
	// accessible name. Resolve only state attributes emitted by Chrome.
	short := strings.Count(target, `"`) == 2 && strings.HasSuffix(target, `"`)
	for _, line := range strings.Split(snapshot, "\n") {
		uid, control, ok := strings.Cut(strings.TrimSpace(line), " ")
		if !ok || !strings.HasPrefix(uid, "uid=") {
			continue
		}
		if control != target {
			suffix, match := strings.CutPrefix(control, target+" ")
			if !short || !match || !(strings.HasPrefix(suffix, `value="`) || strings.HasPrefix(suffix, "focusable") || strings.HasPrefix(suffix, "focused")) {
				continue
			}
		}
		if found != "" {
			return "", errors.New("ambiguous browser control")
		}
		found = control
	}
	if found == "" {
		return "", errors.New("browser control changed; observe again")
	}
	return found, nil
}

// allowed reports whether the task may use one surface.
func (b *Broker) allowed(surface string) bool {
	status := b.manager.Status()
	if b.ctx.Err() != nil || !status.Installed || surface == "desktop" && !status.Computer || surface == "browser" && !status.Browser {
		return false
	}
	switch surface {
	case "desktop":
		return b.env["LITE_IO_WINDOW_PID"] != ""
	case "browser":
		return b.env["LITE_IO_ORIGIN"] != ""
	default:
		return false
	}
}

// newID returns an identifier of one approval.
func newID() string {
	buf := make([]byte, 8)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(buf)
}

// jsonBody encodes one answer.
func jsonBody(value any) []byte {
	b, err := json.Marshal(value)
	if err != nil {
		return []byte(`{"error":"the answer cannot be encoded"}`)
	}
	return b
}

// errorBody encodes one refusal.
func errorBody(message string) []byte {
	return jsonBody(map[string]any{"error": message})
}
