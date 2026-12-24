package appmcp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strings"
	"time"
)

const (
	maxLiteAppMCPOutput = 2 << 20
	liteAppMCPTimeout   = 45 * time.Second
)

var safeLiteAppID = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

type LiteAppTool struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema json.RawMessage `json:"inputSchema"`
	ReadOnly    bool            `json:"readOnly"`
	Risk        string          `json:"risk"`
}

// ExchangeInstalledAppMCP runs the same executable's installed-app MCP stdio
// server, completing initialize, initialized, tools/list and optionally
// tools/call in one bounded subprocess. Callers must bind this to a live app
// session before invoking it; the installed host independently checks the
// signed package and caller authorization on every request.
func ExchangeInstalledAppMCP(ctx context.Context, executable, dataDir, localAppData, appID, caller, tool string, args json.RawMessage) ([]LiteAppTool, json.RawMessage, error) {
	if appID == "" || caller == "" {
		return nil, nil, errors.New("LiteApp MCP authorization is unavailable")
	}
	c := InstalledLiteApps{Executable: executable, DataDir: dataDir, LocalAppData: localAppData, CallerTokens: map[string]string{appID: caller}}
	exchange, err := c.exchange(ctx, appID, tool, args)
	if err != nil {
		return nil, nil, err
	}
	return exchange.tools, exchange.callResult, nil
}

type AuthorizedLiteApp struct {
	AppID string   `json:"appId"`
	Tools []string `json:"tools"`
}

// LiteAppsController exposes only signed, authorized installed app tools. The
// workspace controller is rechecked before every operation.
type LiteAppsController interface {
	AuthorizedApps(context.Context, string) ([]AuthorizedLiteApp, error)
	Tools(context.Context, string, string) ([]LiteAppTool, error)
	Call(context.Context, string, string, string, json.RawMessage) (json.RawMessage, error)
}

type LiteAppWindow struct {
	WindowID   string `json:"windowId"`
	AppID      string `json:"appId"`
	Standalone bool   `json:"standalone"`
	Title      string `json:"title"`
}

type LiteAppWindowController interface {
	OpenManager(context.Context, string) error
	Windows(context.Context, string) ([]LiteAppWindow, error)
	WindowAction(context.Context, string, string, string, string, bool) (map[string]json.RawMessage, error)
}

// InstalledLiteApps speaks MCP to this same executable's installed-app stdio
// server. Caller tokens are read from environment configuration by the CLI and
// never become tool arguments, child arguments, or diagnostic output.
type InstalledLiteApps struct {
	WorkspaceController Controller
	Executable          string
	DataDir             string
	LocalAppData        string
	CallerTokens        map[string]string
}

func (c InstalledLiteApps) checkWorkspace(ctx context.Context, workspace string) error {
	if workspace == "" || c.WorkspaceController == nil {
		return errors.New("LiteApp MCP is not bound to a workspace")
	}
	if _, err := c.WorkspaceController.ScreenState(ctx, workspace); err != nil {
		return errors.New("workspace authorization is no longer valid")
	}
	return nil
}

func (c InstalledLiteApps) AuthorizedApps(ctx context.Context, workspace string) ([]AuthorizedLiteApp, error) {
	if err := c.checkWorkspace(ctx, workspace); err != nil {
		return nil, err
	}
	ids := c.appIDs()
	out := make([]AuthorizedLiteApp, 0, len(ids))
	for _, id := range ids {
		tools, err := c.tools(ctx, id)
		if err != nil {
			continue // stale/revoked credentials are not reported as authorized.
		}
		names := make([]string, 0, len(tools))
		for _, tool := range tools {
			names = append(names, tool.Name)
		}
		out = append(out, AuthorizedLiteApp{AppID: id, Tools: names})
	}
	return out, nil
}

func (c InstalledLiteApps) Tools(ctx context.Context, workspace, appID string) ([]LiteAppTool, error) {
	if err := c.checkWorkspace(ctx, workspace); err != nil {
		return nil, err
	}
	if !c.allowed(appID) {
		return nil, errors.New("LiteApp is not in the configured authorization allowlist")
	}
	return c.tools(ctx, appID)
}

func (c InstalledLiteApps) Call(ctx context.Context, workspace, appID, name string, args json.RawMessage) (json.RawMessage, error) {
	if err := c.checkWorkspace(ctx, workspace); err != nil {
		return nil, err
	}
	if !c.allowed(appID) || name == "" || len(name) > 128 {
		return nil, errors.New("LiteApp or tool is not authorized")
	}
	tools, err := c.tools(ctx, appID)
	if err != nil {
		return nil, errors.New("LiteApp MCP authorization is unavailable")
	}
	found := false
	for _, tool := range tools {
		if tool.Name == name {
			found = true
			break
		}
	}
	if !found {
		return nil, errors.New("tool is not declared by the signed LiteApp")
	}
	if len(args) == 0 {
		args = json.RawMessage(`{}`)
	}
	if !json.Valid(args) || len(args) > 1<<20 {
		return nil, errors.New("invalid LiteApp tool arguments")
	}
	responses, err := c.exchange(ctx, appID, name, args)
	if err != nil {
		return nil, errors.New("LiteApp MCP call failed")
	}
	result := responses.callResult
	var content struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		IsError bool `json:"isError"`
	}
	if json.Unmarshal(result, &content) != nil {
		return nil, errors.New("LiteApp returned an invalid or failed MCP result")
	}
	if content.IsError {
		for _, item := range content.Content {
			if item.Type == "text" {
				return nil, fmt.Errorf("LiteApp tool error: %s", safeLiteAppFailure(item.Text))
			}
		}
		return nil, errors.New("LiteApp tool failed")
	}
	if len(content.Content) != 1 || content.Content[0].Type != "text" || len(content.Content[0].Text) > maxLiteAppMCPOutput || !json.Valid([]byte(content.Content[0].Text)) {
		return nil, errors.New("LiteApp returned an invalid or failed MCP result")
	}
	return json.RawMessage(content.Content[0].Text), nil
}

func safeLiteAppFailure(message string) string {
	message = strings.TrimSpace(message)
	if message == "" || len(message) > 512 {
		return "tool failed"
	}
	for _, r := range message {
		if r < 0x20 || r == 0x7f || r == '\\' || r == '/' {
			return "tool failed"
		}
	}
	if regexp.MustCompile(`(?i)[0-9a-f]{64}`).MatchString(message) {
		return "tool failed"
	}
	return message
}

func (c InstalledLiteApps) tools(ctx context.Context, appID string) ([]LiteAppTool, error) {
	responses, err := c.exchange(ctx, appID, "", nil)
	if err != nil {
		return nil, err
	}
	return responses.tools, err
}

type liteAppExchange struct {
	tools      []LiteAppTool
	callResult json.RawMessage
}

func (c InstalledLiteApps) exchange(parent context.Context, appID, callName string, callArgs json.RawMessage) (liteAppExchange, error) {
	if !c.allowed(appID) || !safeLiteAppID.MatchString(appID) || len(c.CallerTokens[appID]) != 64 {
		return liteAppExchange{}, errors.New("LiteApp authorization is unavailable")
	}
	if c.Executable == "" || c.DataDir == "" {
		return liteAppExchange{}, errors.New("LiteApp MCP executable is unavailable")
	}
	ctx, cancel := context.WithTimeout(parent, liteAppMCPTimeout)
	defer cancel()
	command := exec.CommandContext(ctx, c.Executable, "serve", "--liteapp-mcp", appID)
	command.Env = childEnvironment(c.DataDir, c.LocalAppData, c.CallerTokens[appID])
	command.Stderr = io.Discard
	stdin, err := command.StdinPipe()
	if err != nil {
		return liteAppExchange{}, errors.New("LiteApp MCP subprocess could not start")
	}
	stdout, err := command.StdoutPipe()
	if err != nil {
		return liteAppExchange{}, errors.New("LiteApp MCP subprocess could not start")
	}
	if err := command.Start(); err != nil {
		return liteAppExchange{}, errors.New("LiteApp MCP subprocess could not start")
	}
	writer := bufio.NewWriter(stdin)
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 4096), maxLiteAppMCPOutput)
	write := func(message map[string]any) error {
		b, err := json.Marshal(message)
		if err != nil {
			return err
		}
		if _, err = writer.Write(b); err != nil {
			return err
		}
		if err = writer.WriteByte('\n'); err != nil {
			return err
		}
		return writer.Flush()
	}
	read := func(wantID int) (json.RawMessage, error) {
		if !scanner.Scan() {
			return nil, errors.New("LiteApp MCP response was missing")
		}
		var envelope struct {
			ID     int             `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  json.RawMessage `json:"error"`
		}
		if json.Unmarshal(scanner.Bytes(), &envelope) != nil || envelope.ID != wantID {
			return nil, errors.New("LiteApp MCP protocol response was invalid")
		}
		if len(envelope.Error) != 0 && string(envelope.Error) != "null" {
			var remote struct {
				Message string `json:"message"`
			}
			if json.Unmarshal(envelope.Error, &remote) == nil && remote.Message != "" {
				return nil, errors.New(safeLiteAppFailure(remote.Message))
			}
			return nil, errors.New("LiteApp MCP tool failed")
		}
		if !json.Valid(envelope.Result) {
			return nil, errors.New("LiteApp MCP protocol response was invalid")
		}
		return envelope.Result, nil
	}
	finish := func() { _ = stdin.Close(); _ = command.Wait() }
	result, exchangeErr := runLiteAppMCPSequence(write, read, appID, callName, callArgs)
	finish()
	return result, exchangeErr
}

func runLiteAppMCPSequence(write func(map[string]any) error, read func(int) (json.RawMessage, error), appID, callName string, callArgs json.RawMessage) (liteAppExchange, error) {
	if err := write(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": map[string]any{"protocolVersion": "2025-06-18", "capabilities": map[string]any{}, "clientInfo": map[string]string{"name": "lite-cowork-app-mcp", "version": "1"}}}); err != nil {
		return liteAppExchange{}, err
	}
	initResult, err := read(1)
	if err != nil {
		return liteAppExchange{}, err
	}
	var init struct {
		Protocol string `json:"protocolVersion"`
		Server   struct {
			Name string `json:"name"`
		} `json:"serverInfo"`
	}
	if json.Unmarshal(initResult, &init) != nil || init.Protocol != "2025-06-18" || init.Server.Name != "liteapp-"+appID {
		return liteAppExchange{}, errors.New("LiteApp MCP identity or protocol did not match")
	}
	if err := write(map[string]any{"jsonrpc": "2.0", "method": "notifications/initialized"}); err != nil {
		return liteAppExchange{}, err
	}
	if err := write(map[string]any{"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": map[string]any{}}); err != nil {
		return liteAppExchange{}, err
	}
	listResult, err := read(2)
	if err != nil {
		return liteAppExchange{}, err
	}
	var listed struct {
		Tools []LiteAppTool `json:"tools"`
	}
	if json.Unmarshal(listResult, &listed) != nil || listed.Tools == nil || len(listed.Tools) > 256 {
		return liteAppExchange{}, errors.New("LiteApp returned an invalid tools list")
	}
	seen := map[string]bool{}
	for _, tool := range listed.Tools {
		if tool.Name == "" || len(tool.Name) > 128 || seen[tool.Name] || !json.Valid(tool.InputSchema) {
			return liteAppExchange{}, errors.New("LiteApp returned invalid tool metadata")
		}
		seen[tool.Name] = true
	}
	result := liteAppExchange{tools: listed.Tools}
	if callName != "" {
		found := false
		for _, tool := range listed.Tools {
			if tool.Name == callName {
				found = true
				break
			}
		}
		if !found {
			return liteAppExchange{}, errors.New("tool is not declared by the signed LiteApp")
		}
		if err := write(map[string]any{"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": map[string]any{"name": callName, "arguments": json.RawMessage(callArgs)}}); err != nil {
			return liteAppExchange{}, err
		}
		result.callResult, err = read(3)
		if err != nil {
			return liteAppExchange{}, err
		}
	}
	return result, nil
}

func (c InstalledLiteApps) allowed(appID string) bool {
	_, ok := c.CallerTokens[appID]
	return ok && safeLiteAppID.MatchString(appID)
}

func (c InstalledLiteApps) appIDs() []string {
	ids := make([]string, 0, len(c.CallerTokens))
	for id := range c.CallerTokens {
		if c.allowed(id) {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	return ids
}

func responseResult(responses map[int]json.RawMessage, id int) (json.RawMessage, error) {
	result, ok := responses[id]
	if !ok || !json.Valid(result) {
		return nil, errors.New("LiteApp MCP response was missing")
	}
	return result, nil
}

func childEnvironment(dataDir, localAppData, caller string) []string {
	values := []string{"LILE_DATA_DIR=" + dataDir, "LILE_MCP_CALLER=" + caller}
	if localAppData != "" {
		values = append(values, "LOCALAPPDATA="+localAppData)
	}
	for _, name := range []string{"SystemRoot", "WINDIR", "TEMP", "TMP"} {
		if value := os.Getenv(name); value != "" {
			values = append(values, name+"="+value)
		}
	}
	return values
}

type cappedBuffer struct {
	bytes.Buffer
	limit int
}

func (b *cappedBuffer) Write(p []byte) (int, error) {
	if b.Len()+len(p) > b.limit {
		return 0, fmt.Errorf("MCP output exceeds %d bytes", b.limit)
	}
	return b.Buffer.Write(p)
}

// ParseLiteAppCallerTokens parses the explicit app allowlist and one separate
// token per app from environment configuration. It rejects malformed IDs and
// credentials without including secret values in returned errors.
func ParseLiteAppCallerTokens(appIDs string, lookup func(string) (string, bool)) (map[string]string, error) {
	if lookup == nil {
		return nil, errors.New("LiteApp caller token configuration is unavailable")
	}
	out := map[string]string{}
	for _, rawID := range strings.Split(appIDs, ",") {
		id := strings.TrimSpace(rawID)
		if id == "" {
			continue
		}
		if !safeLiteAppID.MatchString(id) || len(id) > 64 {
			return nil, errors.New("invalid LiteApp ID in allowlist")
		}
		if _, duplicate := out[id]; duplicate {
			return nil, errors.New("duplicate LiteApp ID in allowlist")
		}
		envName := "LILE_MCP_APP_CALLER_" + strings.ToUpper(strings.ReplaceAll(id, "-", "_"))
		token, ok := lookup(envName)
		if !ok || len(token) != 64 {
			return nil, errors.New("missing LiteApp caller token in environment configuration")
		}
		if _, err := hex.DecodeString(token); err != nil || token != strings.ToLower(token) {
			return nil, errors.New("invalid LiteApp caller token in environment configuration")
		}
		out[id] = token
	}
	if len(out) == 0 {
		return nil, errors.New("LiteApps MCP requires an explicit nonempty app allowlist")
	}
	return out, nil
}
