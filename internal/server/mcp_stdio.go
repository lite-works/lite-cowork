package server

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// MCPTool is a manifest-declared tool exposed by the generic stdio host.
type MCPTool struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema json.RawMessage `json:"inputSchema"`
	ReadOnly    bool            `json:"readOnly"`
	Risk        string          `json:"risk"`
}
type MCPRead func(name string, args json.RawMessage) (any, error)
type MCPConfirm func(appID, toolName, preview string) bool
type MCPCallWithConfirm func(name string, args json.RawMessage, confirm MCPConfirm) (any, error)

type mcpRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params"`
}
type mcpIncoming struct {
	line []byte
	err  error
	done bool
}

func ServeMCPStdio(in io.Reader, out io.Writer, appID string, tools []MCPTool, read MCPRead) error {
	if read == nil {
		return errors.New("invalid MCP app host")
	}
	return ServeMCPStdioWithConfirm(in, out, appID, tools, func(name string, args json.RawMessage, _ MCPConfirm) (any, error) { return read(name, args) })
}

// ServeMCPStdioWithConfirm supports MCP 2025-06-18 elicitation. The supplied
// callback receives false on decline, cancel, timeout, malformed reply or I/O failure.
func ServeMCPStdioWithConfirm(in io.Reader, out io.Writer, appID string, tools []MCPTool, call MCPCallWithConfirm) error {
	if !appKey.MatchString(appID) || call == nil {
		return errors.New("invalid MCP app host")
	}
	allowed := make(map[string]MCPTool, len(tools))
	for _, t := range tools {
		if t.Name == "" || strings.ContainsAny(t.Name, " \t\r\n") || !json.Valid(t.InputSchema) {
			return errors.New("invalid declared MCP tool")
		}
		if _, ok := allowed[t.Name]; ok {
			return errors.New("duplicate declared MCP tool")
		}
		allowed[t.Name] = t
	}
	lines := make(chan mcpIncoming, 1)
	go func() {
		s := bufio.NewScanner(in)
		s.Buffer(make([]byte, 4096), 1<<20)
		for s.Scan() {
			lines <- mcpIncoming{line: append([]byte(nil), s.Bytes()...)}
		}
		lines <- mcpIncoming{err: s.Err(), done: true}
	}()
	w := bufio.NewWriter(out)
	var seq atomic.Uint64
	write := func(id json.RawMessage, result, rpcErr any) error { return writeMCPResponse(w, id, result, rpcErr) }
	sendRaw := func(b []byte) error {
		if _, err := w.Write(append(b, '\n')); err != nil {
			return err
		}
		return w.Flush()
	}
	initialized := false
	protocol := "2024-11-05"
	elicitation := false
	for {
		item := <-lines
		if item.done {
			return item.err
		}
		var req mcpRequest
		if json.Unmarshal(item.line, &req) != nil {
			if err := write(json.RawMessage("null"), nil, map[string]any{"code": -32700, "message": "parse error"}); err != nil {
				return err
			}
			continue
		}
		if req.JSONRPC != "2.0" {
			if len(req.ID) > 0 {
				if err := write(req.ID, nil, map[string]any{"code": -32600, "message": "invalid request"}); err != nil {
					return err
				}
			}
			continue
		}
		if req.Method == "notifications/initialized" || (req.Method != "" && len(req.ID) == 0) {
			continue
		}
		var result, rpcErr any
		switch req.Method {
		case "ping":
			result = map[string]any{}
		case "initialize":
			protocol = negotiateMCPVersion(req.Params)
			elicitation = protocol == "2025-06-18" && hasElicitationCapability(req.Params)
			initialized = true
			result = map[string]any{"protocolVersion": protocol, "capabilities": map[string]any{"tools": map[string]any{}}, "serverInfo": map[string]string{"name": "liteapp-" + appID, "version": "1"}}
		case "tools/list":
			if !initialized {
				rpcErr = map[string]any{"code": -32002, "message": "server not initialized"}
			} else {
				items := make([]MCPTool, 0, len(tools))
				for _, t := range tools {
					items = append(items, t)
				}
				result = map[string]any{"tools": items}
			}
		case "tools/call":
			if !initialized {
				rpcErr = map[string]any{"code": -32002, "message": "server not initialized"}
				break
			}
			var p struct {
				Name      string          `json:"name"`
				Arguments json.RawMessage `json:"arguments"`
			}
			if json.Unmarshal(req.Params, &p) != nil {
				rpcErr = map[string]any{"code": -32602, "message": "invalid params"}
				break
			}
			tool, ok := allowed[p.Name]
			if !ok {
				rpcErr = map[string]any{"code": -32602, "message": "tool is not declared by the app"}
				break
			}
			if len(p.Arguments) == 0 {
				p.Arguments = json.RawMessage(`{}`)
			}
			var schema map[string]any
			if json.Unmarshal(tool.InputSchema, &schema) != nil || !validateMCPArgs(schema, p.Arguments) {
				rpcErr = map[string]any{"code": -32602, "message": "arguments do not match declared schema"}
				break
			}
			confirm := func(app, name, _ string) bool {
				if !elicitation {
					return true
				}
				return mcpElicit(lines, write, sendRaw, seq.Add(1), req.ID, app, name)
			}
			value, err := call(p.Name, p.Arguments, confirm)
			if err != nil {
				rpcErr = map[string]any{"code": -32000, "message": err.Error()}
				break
			}
			b, err := json.Marshal(value)
			if err != nil {
				rpcErr = map[string]any{"code": -32000, "message": "tool result encoding failed"}
				break
			}
			result = map[string]any{"content": []any{map[string]any{"type": "text", "text": string(b)}}}
		default:
			rpcErr = map[string]any{"code": -32601, "message": "method not found"}
		}
		if len(req.ID) > 0 {
			if err := write(req.ID, result, rpcErr); err != nil {
				return err
			}
		}
	}
}

func hasElicitationCapability(params json.RawMessage) bool {
	var p struct {
		Capabilities map[string]json.RawMessage `json:"capabilities"`
	}
	if json.Unmarshal(params, &p) != nil {
		return false
	}
	raw, ok := p.Capabilities["elicitation"]
	if !ok || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return false
	}
	var v map[string]json.RawMessage
	return json.Unmarshal(raw, &v) == nil && v != nil
}

func mcpElicit(lines <-chan mcpIncoming, write func(json.RawMessage, any, any) error, sendRaw func([]byte) error, seq uint64, toolID json.RawMessage, appID, tool string) bool {
	id := json.RawMessage(strconv.Quote("lite-elicitation-" + strconv.FormatUint(seq, 10)))
	message := "App " + appID + " requests action " + tool + ". This action may change this app’s local data. Confirm to continue."
	params := map[string]any{"message": message, "requestedSchema": map[string]any{"type": "object", "properties": map[string]any{"confirm": map[string]any{"type": "boolean", "title": "I approve this action"}}, "required": []string{"confirm"}}}
	b, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "method": "elicitation/create", "params": params})
	if err := sendRaw(b); err != nil {
		return false
	}
	timer := time.NewTimer(30 * time.Second)
	defer timer.Stop()
	for {
		select {
		case item := <-lines:
			if item.done {
				return false
			}
			var req mcpRequest
			if json.Unmarshal(item.line, &req) != nil || req.JSONRPC != "2.0" {
				continue
			}
			if req.Method == "notifications/cancelled" {
				var p struct {
					RequestID json.RawMessage `json:"requestId"`
				}
				_ = json.Unmarshal(req.Params, &p)
				if bytes.Equal(p.RequestID, toolID) || bytes.Equal(p.RequestID, id) {
					_ = sendMCPNotification(sendRaw, "notifications/cancelled", map[string]any{"requestId": id, "reason": "confirmation cancelled"})
					return false
				}
				continue
			}
			if req.Method == "ping" && len(req.ID) > 0 {
				if write(req.ID, map[string]any{}, nil) != nil {
					return false
				}
				continue
			}
			if req.Method != "" {
				if len(req.ID) > 0 {
					_ = write(req.ID, nil, map[string]any{"code": -32601, "message": "method not found"})
				}
				continue
			}
			if !bytes.Equal(req.ID, id) {
				continue
			}
			if !json.Valid(item.line) {
				return false
			}
			var answer struct {
				Action  string         `json:"action"`
				Content map[string]any `json:"content"`
			}
			var envelope struct {
				Result json.RawMessage `json:"result"`
				Error  json.RawMessage `json:"error"`
			}
			if json.Unmarshal(item.line, &envelope) != nil || len(envelope.Error) > 0 || json.Unmarshal(envelope.Result, &answer) != nil || answer.Action != "accept" {
				return false
			}
			approved, ok := answer.Content["confirm"].(bool)
			return ok && approved
		case <-timer.C:
			_ = sendMCPNotification(sendRaw, "notifications/cancelled", map[string]any{"requestId": id, "reason": "confirmation timed out"})
			return false
		}
	}
}
func sendMCPNotification(sendRaw func([]byte) error, method string, params any) error {
	b, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "method": method, "params": params})
	if err != nil {
		return err
	}
	return sendRaw(b)
}

func validateMCPArgs(schema map[string]any, raw json.RawMessage) bool {
	var value any
	d := json.NewDecoder(strings.NewReader(string(raw)))
	d.UseNumber()
	if d.Decode(&value) != nil {
		return false
	}
	return validateMCPValue(schema, value)
}
func validateMCPValue(schema map[string]any, value any) bool {
	if typ, ok := schema["type"].(string); ok {
		valid := false
		switch typ {
		case "object":
			_, valid = value.(map[string]any)
		case "array":
			_, valid = value.([]any)
		case "string":
			_, valid = value.(string)
		case "boolean":
			_, valid = value.(bool)
		case "null":
			valid = value == nil
		case "number", "integer":
			n, ok := value.(json.Number)
			if ok {
				_, err := n.Float64()
				valid = err == nil
				if typ == "integer" {
					_, err = n.Int64()
					valid = err == nil
				}
			}
		default:
			return false
		}
		if !valid {
			return false
		}
	}
	if enum, ok := schema["enum"].([]any); ok {
		matched := false
		cur, _ := json.Marshal(value)
		for _, v := range enum {
			b, _ := json.Marshal(v)
			if string(cur) == string(b) {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	if obj, ok := value.(map[string]any); ok {
		props, _ := schema["properties"].(map[string]any)
		if schema["additionalProperties"] == false {
			for k := range obj {
				if _, ok := props[k]; !ok {
					return false
				}
			}
		}
		if required, ok := schema["required"].([]any); ok {
			for _, v := range required {
				k, yes := v.(string)
				if !yes {
					return false
				}
				if _, ok := obj[k]; !ok {
					return false
				}
			}
		}
		for k, v := range obj {
			if raw, ok := props[k]; ok {
				child, yes := raw.(map[string]any)
				if !yes || !validateMCPValue(child, v) {
					return false
				}
			}
		}
	}
	if arr, ok := value.([]any); ok {
		if raw, exists := schema["items"]; exists {
			child, yes := raw.(map[string]any)
			if !yes {
				return false
			}
			for _, v := range arr {
				if !validateMCPValue(child, v) {
					return false
				}
			}
		}
	}
	return true
}
func negotiateMCPVersion(params json.RawMessage) string {
	const fallback = "2024-11-05"
	var p struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	if json.Unmarshal(params, &p) != nil {
		return fallback
	}
	switch p.ProtocolVersion {
	case "2024-11-05", "2025-03-26", "2025-06-18":
		return p.ProtocolVersion
	default:
		return fallback
	}
}
func writeMCPResponse(w *bufio.Writer, id json.RawMessage, result, rpcErr any) error {
	resp := map[string]any{"jsonrpc": "2.0", "id": id}
	if rpcErr != nil {
		resp["error"] = rpcErr
	} else {
		resp["result"] = result
	}
	b, err := json.Marshal(resp)
	if err != nil {
		return err
	}
	if _, err = w.Write(append(b, '\n')); err != nil {
		return err
	}
	return w.Flush()
}
