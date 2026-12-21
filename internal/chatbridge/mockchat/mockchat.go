// Package mockchat provides a deterministic Chat Completions upstream used by
// the chatbridge tests. It never performs network calls: it records the
// requests it receives and replays a scripted SSE stream.
package mockchat

import (
	"encoding/json"
	"fmt"
	"net/http"
	"runtime"
	"strings"
	"sync"
)

// Request is one recorded Chat Completions request.
type Request struct {
	Method string
	Path   string
	Raw    []byte
	Body   map[string]any
}

// Messages returns the decoded "messages" array of the request.
func (r Request) Messages() []map[string]any {
	raw, ok := r.Body["messages"].([]any)
	if !ok {
		return nil
	}
	out := make([]map[string]any, 0, len(raw))
	for _, item := range raw {
		if m, ok := item.(map[string]any); ok {
			out = append(out, m)
		}
	}
	return out
}

// Script describes the answers produced by the mock.
type Script struct {
	// Text is the final assistant answer.
	Text string
	// ToolName overrides the automatic tool selection.
	ToolName string
	// ToolArguments overrides the synthesised tool arguments.
	ToolArguments string
	// Fail makes the upstream answer with an error payload.
	Fail string
}

// Server is a mock Chat Completions upstream.
type Server struct {
	mu       sync.Mutex
	script   Script
	requests []Request
}

// New returns a mock server using the given script.
func New(script Script) *Server {
	if script.Text == "" {
		script.Text = "done"
	}
	return &Server{script: script}
}

// Requests returns the recorded requests.
func (s *Server) Requests() []Request {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Request, len(s.requests))
	copy(out, s.requests)
	return out
}

// ServeHTTP implements http.Handler.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body := make([]byte, 0)
	if r.Body != nil {
		buf := make([]byte, 0, 4096)
		tmp := make([]byte, 4096)
		for {
			n, err := r.Body.Read(tmp)
			buf = append(buf, tmp[:n]...)
			if err != nil {
				break
			}
		}
		body = buf
	}
	decoded := map[string]any{}
	_ = json.Unmarshal(body, &decoded)

	s.mu.Lock()
	s.requests = append(s.requests, Request{Method: r.Method, Path: r.URL.Path, Raw: body, Body: decoded})
	script := s.script
	s.mu.Unlock()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	flusher, _ := w.(http.Flusher)

	chunk := func(payload map[string]any) {
		encoded, _ := json.Marshal(payload)
		fmt.Fprintf(w, "data: %s\n\n", encoded)
		if flusher != nil {
			flusher.Flush()
		}
	}

	if script.Fail != "" {
		chunk(map[string]any{"error": map[string]any{"message": script.Fail, "type": "invalid_request_error", "code": "mock_failure"}})
		fmt.Fprint(w, "data: [DONE]\n\n")
		return
	}

	// The mock answers a follow-up (a request that already carries a tool
	// result) with the final text and otherwise asks for a tool call.
	if hasToolResult(decoded) {
		for _, piece := range splitText(script.Text) {
			chunk(textChunk(piece, false, ""))
		}
		chunk(textChunk("", true, "stop"))
		chunk(usageChunk(decoded))
		fmt.Fprint(w, "data: [DONE]\n\n")
		return
	}

	name, args, ok := selectTool(decoded, script)
	if !ok {
		for _, piece := range splitText(script.Text) {
			chunk(textChunk(piece, false, ""))
		}
		chunk(textChunk("", true, "stop"))
		chunk(usageChunk(decoded))
		fmt.Fprint(w, "data: [DONE]\n\n")
		return
	}

	chunk(toolChunk(name, args, 0))
	chunk(finishChunk("tool_calls"))
	chunk(usageChunk(decoded))
	fmt.Fprint(w, "data: [DONE]\n\n")
}

// hasToolResult reports whether the request already contains the result of a
// previous tool call.
func hasToolResult(body map[string]any) bool {
	raw, ok := body["messages"].([]any)
	if !ok {
		return false
	}
	for _, item := range raw {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if role, _ := m["role"].(string); role == "tool" {
			return true
		}
	}
	return false
}

// selectTool picks the tool the mock calls and synthesises its arguments.
func selectTool(body map[string]any, script Script) (string, string, bool) {
	raw, _ := body["tools"].([]any)
	if len(raw) == 0 {
		return "", "", false
	}
	var chosen map[string]any
	for _, item := range raw {
		tool, ok := item.(map[string]any)
		if !ok {
			continue
		}
		fn, ok := tool["function"].(map[string]any)
		if !ok {
			continue
		}
		name, _ := fn["name"].(string)
		if script.ToolName != "" {
			if name == script.ToolName {
				chosen = fn
				break
			}
			continue
		}
		if strings.Contains(name, "shell") || strings.Contains(name, "exec") {
			chosen = fn
			break
		}
		if chosen == nil {
			chosen = fn
		}
	}
	if chosen == nil {
		return "", "", false
	}
	name, _ := chosen["name"].(string)
	if name == "" {
		return "", "", false
	}
	arguments := script.ToolArguments
	if arguments == "" {
		parameters, _ := chosen["parameters"].(map[string]any)
		arguments = synthArguments(parameters)
	}
	return name, arguments, true
}

// synthArguments builds a minimal argument object that satisfies the tool
// schema.
func synthArguments(parameters map[string]any) string {
	properties, _ := parameters["properties"].(map[string]any)
	required := []string{}
	if list, ok := parameters["required"].([]any); ok {
		for _, item := range list {
			if name, ok := item.(string); ok {
				required = append(required, name)
			}
		}
	}
	if len(required) == 0 {
		for name := range properties {
			required = append(required, name)
		}
	}
	object := map[string]any{}
	for _, name := range required {
		spec, _ := properties[name].(map[string]any)
		object[name] = synthValue(spec, name)
	}
	encoded, _ := json.Marshal(object)
	return string(encoded)
}

// synthValue produces a deterministic value for one schema property.
func synthValue(spec map[string]any, name string) any {
	kind, _ := spec["type"].(string)
	switch kind {
	case "array":
		items, _ := spec["items"].(map[string]any)
		itemKind, _ := items["type"].(string)
		if itemKind == "string" {
			if name == "command" || name == "cmd" {
				return commandValue()
			}
			return []string{"hello"}
		}
		return []any{}
	case "object":
		return synthArguments(spec)
	case "number", "integer":
		return 1
	case "boolean":
		return true
	case "string":
		if name == "cmd" || name == "command" {
			return "echo hello"
		}
		return "hello"
	default:
		return "hello"
	}
}

// commandValue returns a portable, side effect free shell command.
func commandValue() []string {
	if runtime.GOOS == "windows" {
		return []string{"cmd", "/c", "echo", "hello"}
	}
	return []string{"echo", "hello"}
}

func splitText(text string) []string {
	if text == "" {
		return nil
	}
	const size = 12
	var out []string
	runes := []rune(text)
	for len(runes) > size {
		out = append(out, string(runes[:size]))
		runes = runes[size:]
	}
	if len(runes) > 0 {
		out = append(out, string(runes))
	}
	return out
}

func textChunk(text string, last bool, finish string) map[string]any {
	delta := map[string]any{}
	if !last {
		delta["content"] = text
	}
	choice := map[string]any{"index": 0, "delta": delta}
	if finish != "" {
		choice["finish_reason"] = finish
	} else {
		choice["finish_reason"] = nil
	}
	return map[string]any{
		"id":      "chatcmpl-mock",
		"object":  "chat.completion.chunk",
		"created": 1700000000,
		"model":   "mock-model",
		"choices": []any{choice},
	}
}

func toolChunk(name, arguments string, index int) map[string]any {
	call := map[string]any{"index": index, "type": "function"}
	if name != "" {
		call["id"] = "call_mock_1"
		call["function"] = map[string]any{"name": name, "arguments": arguments}
	} else {
		call["function"] = map[string]any{"arguments": ""}
	}
	payload := map[string]any{
		"id":      "chatcmpl-mock",
		"object":  "chat.completion.chunk",
		"created": 1700000000,
		"model":   "mock-model",
		"choices": []any{map[string]any{"index": 0, "delta": map[string]any{"tool_calls": []any{call}}, "finish_reason": nil}},
	}
	return payload
}

// finishChunk emits the terminal chunk of a choice.
func finishChunk(reason string) map[string]any {
	return map[string]any{
		"id":      "chatcmpl-mock",
		"object":  "chat.completion.chunk",
		"created": 1700000000,
		"model":   "mock-model",
		"choices": []any{map[string]any{"index": 0, "delta": map[string]any{}, "finish_reason": reason}},
	}
}

func usageChunk(body map[string]any) map[string]any {
	prompt := 12
	if model, ok := body["model"].(string); ok && model != "" {
		prompt = len(model)
	}
	return map[string]any{
		"id":      "chatcmpl-mock",
		"object":  "chat.completion.chunk",
		"created": 1700000000,
		"model":   "mock-model",
		"choices": []any{},
		"usage": map[string]any{
			"prompt_tokens":     prompt,
			"completion_tokens": 7,
			"total_tokens":      prompt + 7,
		},
	}
}
