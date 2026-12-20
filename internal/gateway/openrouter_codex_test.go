package gateway

// This file proves the route the Advisor selected for the standard native
// OpenRouter destination: the Codex engine speaks the responses protocol to
// the gateway and the gateway reaches OpenRouter through the canonical chat
// completions address and the responses-to-chat bridge.
//
// Every destination is a local mock. No live call, no credential and no
// network is used.

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"lile/internal/provider"
)

// openRouterCodexChatStream is the answer of a chat destination that reports
// the cost of the call and the generation it belongs to.
const openRouterCodexChatStream = "data: {\"id\":\"gen-openrouter-fixture\",\"object\":\"chat.completion.chunk\",\"created\":11,\"model\":\"gpt-fixture\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"pong\"},\"finish_reason\":null}]}\n\n" +
	"data: {\"id\":\"gen-openrouter-fixture\",\"object\":\"chat.completion.chunk\",\"created\":11,\"model\":\"gpt-fixture\",\"choices\":[],\"usage\":{\"prompt_tokens\":11,\"completion_tokens\":6,\"total_tokens\":17,\"cost\":0.0042}}\n\n" +
	"data: [DONE]\n\n"

// chatUpstream is a local mock of a chat completions destination. It records
// the requests it receives and answers them with a scripted event stream.
type chatUpstream struct {
	mu       sync.Mutex
	requests []map[string]any
	paths    []string
	headers  []http.Header
	canceled bool

	// The destination records the cancellation on the goroutine of its own
	// handler. The signal closes when that record was written, so a test
	// waits for it instead of racing with the handler.
	signalMu       sync.Mutex
	canceledSignal chan struct{}
	signalClosed   bool

	generation string
	cost       string
	prompt     int
	completion int
	text       string
	parts      []string
	mode       string
	fail       string
	delay      time.Duration
	hold       bool
}

// ServeHTTP implements http.Handler.
func (u *chatUpstream) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	var decoded map[string]any
	_ = json.Unmarshal(raw, &decoded)

	u.mu.Lock()
	u.requests = append(u.requests, decoded)
	u.paths = append(u.paths, r.URL.Path)
	u.headers = append(u.headers, r.Header.Clone())
	hasResult := chatHasToolResult(decoded)
	u.mu.Unlock()

	flusher, _ := w.(http.Flusher)
	w.Header().Set("Content-Type", "text/event-stream")
	w.WriteHeader(http.StatusOK)
	if flusher != nil {
		flusher.Flush()
	}

	write := func(payload map[string]any) bool {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return false
		}
		if _, err := fmt.Fprintf(w, "data: %s\n\n", encoded); err != nil {
			return false
		}
		if flusher != nil {
			flusher.Flush()
		}
		return true
	}

	if u.hold {
		<-r.Context().Done()
		u.markCanceled()
		return
	}
	if u.delay > 0 {
		select {
		case <-time.After(u.delay):
		case <-r.Context().Done():
			u.markCanceled()
			return
		}
	}
	if u.fail != "" {
		write(map[string]any{"error": map[string]any{
			"message": u.fail,
			"type":    "invalid_request_error",
			"code":    "mock_failure",
		}})
		fmt.Fprint(w, "data: [DONE]\n\n")
		return
	}
	if hasResult || u.mode != "tool" {
		for _, piece := range u.pieces() {
			write(u.chunk(map[string]any{"content": piece}))
		}
		write(u.chunk(map[string]any{}))
		write(u.usage())
		fmt.Fprint(w, "data: [DONE]\n\n")
		return
	}
	// The first turn of a tool loop asks for the tool.
	write(map[string]any{
		"id":      u.generation,
		"object":  "chat.completion.chunk",
		"created": 11,
		"model":   "gpt-fixture",
		"choices": []any{map[string]any{
			"index": 0,
			"delta": map[string]any{"tool_calls": []any{map[string]any{
				"index":    0,
				"id":       "call_fixture_1",
				"type":     "function",
				"function": map[string]any{"name": "shell", "arguments": "{\"command\":[\"echo\",\"hello\"]}"},
			}}},
			"finish_reason": nil,
		}},
	})
	write(map[string]any{
		"id":      u.generation,
		"object":  "chat.completion.chunk",
		"created": 11,
		"model":   "gpt-fixture",
		"choices": []any{map[string]any{"index": 0, "delta": map[string]any{}, "finish_reason": "tool_calls"}},
	})
	write(u.usage())
	fmt.Fprint(w, "data: [DONE]\n\n")
}

// parts returns the text of the answer in the pieces it is streamed with.
func (u *chatUpstream) pieces() []string {
	if len(u.parts) > 0 {
		return u.parts
	}
	if u.text == "" {
		return []string{"ok"}
	}
	return []string{u.text}
}

// chunk renders one chat completions chunk.
func (u *chatUpstream) chunk(delta map[string]any) map[string]any {
	return map[string]any{
		"id":      u.generation,
		"object":  "chat.completion.chunk",
		"created": 11,
		"model":   "gpt-fixture",
		"choices": []any{map[string]any{"index": 0, "delta": delta, "finish_reason": nil}},
	}
}

// usage renders the chunk that reports the tokens and the cost of the call.
func (u *chatUpstream) usage() map[string]any {
	usage := map[string]any{
		"prompt_tokens":     u.prompt,
		"completion_tokens": u.completion,
		"total_tokens":      u.prompt + u.completion,
	}
	if u.cost != "" {
		usage["cost"] = u.cost
	}
	return map[string]any{
		"id":      u.generation,
		"object":  "chat.completion.chunk",
		"created": 11,
		"model":   "gpt-fixture",
		"choices": []any{},
		"usage":   usage,
	}
}

// markCanceled records that the destination saw the cancellation.
func (u *chatUpstream) markCanceled() {
	u.mu.Lock()
	u.canceled = true
	u.mu.Unlock()
	u.closeCancelSignal()
}

// closeCancelSignal closes the signal of the cancellation exactly once.
func (u *chatUpstream) closeCancelSignal() {
	u.signalMu.Lock()
	defer u.signalMu.Unlock()
	if u.canceledSignal == nil {
		u.canceledSignal = make(chan struct{})
	}
	if !u.signalClosed {
		u.signalClosed = true
		close(u.canceledSignal)
	}
}

// cancelSignal returns the channel that is closed when the destination saw
// the cancellation. The same channel is returned before and after the
// cancellation, so a waiter never misses the signal.
func (u *chatUpstream) cancelSignal() <-chan struct{} {
	u.signalMu.Lock()
	defer u.signalMu.Unlock()
	if u.canceledSignal == nil {
		u.canceledSignal = make(chan struct{})
	}
	return u.canceledSignal
}

// count returns the number of requests the destination received.
func (u *chatUpstream) count() int {
	u.mu.Lock()
	defer u.mu.Unlock()
	return len(u.requests)
}

// request returns one recorded request.
func (u *chatUpstream) request(index int) map[string]any {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.requests[index]
}

// path returns the path one request was sent to.
func (u *chatUpstream) path(index int) string {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.paths[index]
}

// header returns the headers one request carried.
func (u *chatUpstream) header(index int) http.Header {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.headers[index]
}

// wasCanceled reports whether the destination saw the cancellation.
func (u *chatUpstream) wasCanceled() bool {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.canceled
}

// chatHasToolResult reports whether a chat request already carries the result
// of a previous tool call.
func chatHasToolResult(body map[string]any) bool {
	list, ok := body["messages"].([]any)
	if !ok {
		return false
	}
	for _, item := range list {
		message, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if role, _ := message["role"].(string); role == "tool" {
			return true
		}
	}
	return false
}

// localTransport sends every request of the gateway to the local mock, so the
// route under test stays the real one and no network is used.
type localTransport struct {
	target *url.URL
}

// RoundTrip implements http.RoundTripper.
func (t *localTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	clone := req.Clone(req.Context())
	clone.URL.Scheme = t.target.Scheme
	clone.URL.Host = t.target.Host
	clone.Host = t.target.Host
	return http.DefaultTransport.RoundTrip(clone)
}

// newLocalGateway starts a local mock destination and returns a proxy that
// reaches it. The address of the destination is the real one; only the
// transport is redirected.
func newLocalGateway(t *testing.T, upstream *chatUpstream, config provider.Config) *Proxy {
	t.Helper()
	server := httptest.NewServer(upstream)
	t.Cleanup(server.Close)
	target, err := url.Parse(server.URL)
	if err != nil {
		t.Fatalf("the mock address is invalid: %v", err)
	}
	installTransport(t, &localTransport{target: target})
	config.Key = fixtureKey
	normalized, err := provider.Normalize(config)
	if err != nil {
		t.Fatalf("the fixture configuration is rejected: %v", err)
	}
	return &Proxy{
		Provider: normalized,
		Engine:   provider.EngineCodex,
		Model:    normalized.Model,
		Key:      fixtureKey,
	}
}

// codexRequest builds the request the Codex client sends to the gateway.
func codexRequest(input []any) map[string]any {
	return map[string]any{
		"model":        "ignored-by-the-gateway",
		"instructions": "You are the Lite Cowork agent.",
		"input":        input,
		"tools": []any{map[string]any{
			"type":        "function",
			"name":        "shell",
			"description": "Run a shell command.",
			"parameters": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"command": map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
				},
				"required": []any{"command"},
			},
			"strict": false,
		}},
		"tool_choice":         "auto",
		"parallel_tool_calls": true,
		"reasoning":           map[string]any{"effort": "medium", "summary": "auto"},
		"include":             []any{"reasoning.encrypted_content"},
		"store":               false,
		"stream":              true,
		"max_output_tokens":   4096,
		"prompt_cache_key":    "fixture-cache-key",
	}
}

// codexUserItem is one user message of the Codex client.
func codexUserItem(text string) map[string]any {
	return map[string]any{
		"type": "message",
		"role": "user",
		"content": []any{map[string]any{
			"type": "input_text",
			"text": text,
		}},
	}
}

// codexSession drives the gateway the way the Codex client does: it sends
// responses requests and reads the event stream of the answers.
type codexSession struct {
	t      *testing.T
	proxy  *Proxy
	events []map[string]any
}

// send performs one turn of the agent and collects the events of the answer.
func (s *codexSession) send(ctx context.Context, body map[string]any) {
	s.t.Helper()
	payload, err := json.Marshal(body)
	if err != nil {
		s.t.Fatalf("the request cannot be encoded: %v", err)
	}
	var chunks []string
	s.proxy.Serve(ctx, Request{ID: 1, Path: codexPath, Data: payload}, func(response Response) error {
		if len(response.Chunk) > 0 {
			chunks = append(chunks, string(response.Chunk))
		}
		return nil
	})
	s.events = parseResponseEvents(s.t, strings.Join(chunks, ""))
}

// text returns the answer the agent read.
func (s *codexSession) text() string {
	var out strings.Builder
	for _, event := range s.events {
		if eventType(event) != "response.output_text.delta" {
			continue
		}
		delta, _ := event["delta"].(string)
		out.WriteString(delta)
	}
	return out.String()
}

// toolCall returns the finished tool call of the answer.
func (s *codexSession) toolCall() map[string]any {
	for _, event := range s.events {
		if eventType(event) != "response.output_item.done" {
			continue
		}
		item, _ := event["item"].(map[string]any)
		if item == nil {
			continue
		}
		if kind, _ := item["type"].(string); kind == "function_call" {
			return item
		}
	}
	return nil
}

// completed returns the response object of the terminal event.
func (s *codexSession) completed() map[string]any {
	for _, event := range s.events {
		if eventType(event) != "response.completed" {
			continue
		}
		response, _ := event["response"].(map[string]any)
		return response
	}
	return nil
}

// failed returns the response object of a failed turn.
func (s *codexSession) failed() map[string]any {
	for _, event := range s.events {
		if eventType(event) != "response.failed" {
			continue
		}
		response, _ := event["response"].(map[string]any)
		return response
	}
	return nil
}

// parseResponseEvents reads the events of an answer.
func parseResponseEvents(t *testing.T, stream string) []map[string]any {
	t.Helper()
	var events []map[string]any
	for _, frame := range strings.Split(stream, "\n\n") {
		for _, line := range strings.Split(frame, "\n") {
			if !strings.HasPrefix(line, "data:") {
				continue
			}
			payload := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
			if payload == "" || payload == "[DONE]" {
				continue
			}
			var event map[string]any
			if err := json.Unmarshal([]byte(payload), &event); err != nil {
				t.Fatalf("the event stream holds an invalid event: %v: %s", err, payload)
			}
			events = append(events, event)
		}
	}
	return events
}

// eventType returns the type of an event.
func eventType(event map[string]any) string {
	kind, _ := event["type"].(string)
	return kind
}

// The Codex engine reaches the standard native destination through the chat
// address and the bridge, and the cost and the generation the local fixture
// reports reach the billing of the task.
func TestOpenRouterCodexUsesTheChatBridgeAndBillsTheLocalFixture(t *testing.T) {
	upstream := &chatUpstream{
		generation: "gen-openrouter-fixture",
		cost:       "0.0042",
		prompt:     11,
		completion: 6,
		text:       "pong",
	}
	p := newLocalGateway(t, upstream, provider.Config{
		Provider: provider.ProviderOpenRouter,
		Model:    provider.DefaultOpenRouterModel,
	})
	session := &codexSession{t: t, proxy: p}
	session.send(context.Background(), codexRequest([]any{codexUserItem("ping")}))

	if upstream.count() != 1 {
		t.Fatalf("the destination received %d requests instead of one", upstream.count())
	}
	if got := upstream.path(0); got != "/api/v1/chat/completions" {
		t.Fatalf("the destination was called on %q instead of the canonical chat address", got)
	}
	if got := upstream.header(0).Get("Authorization"); got != "Bearer "+fixtureKey {
		t.Fatalf("the bearer credential header is %q", got)
	}
	if got := upstream.header(0).Get(provider.TitleHeader); got != provider.TitleValue {
		t.Fatalf("the title header is %q", got)
	}
	body := upstream.request(0)
	if _, ok := body["input"]; ok {
		t.Fatalf("the responses body was forwarded to the chat destination: %v", body)
	}
	if _, ok := body["messages"].([]any); !ok {
		t.Fatalf("the forwarded body is not a chat request: %v", body)
	}
	if session.text() != "pong" {
		t.Fatalf("the agent read %q instead of the answer of the destination", session.text())
	}
	completed := session.completed()
	if completed == nil {
		t.Fatal("the turn ended without a completed response")
	}
	records := p.Billing()
	if len(records) != 1 {
		t.Fatalf("the gateway kept %d billing records instead of one", len(records))
	}
	record := records[0]
	if record.CostUSD == nil || *record.CostUSD != "0.0042" {
		t.Fatalf("the reported cost is %v instead of 0.0042", record.CostUSD)
	}
	if record.GenerationID != "gen-openrouter-fixture" {
		t.Fatalf("the generation identifier is %q instead of gen-openrouter-fixture", record.GenerationID)
	}
	if record.PromptTokens != 11 || record.CompletionTokens != 6 {
		t.Fatalf("the reported tokens are %d and %d", record.PromptTokens, record.CompletionTokens)
	}
}

// Every field the agent runtime needs survives the translation to the chat
// protocol and the answer keeps the shape the Codex client reads.
func TestOpenRouterCodexBridgeKeepsTheFieldsTheAgentNeeds(t *testing.T) {
	upstream := &chatUpstream{
		generation: "gen-fields",
		cost:       "0.001",
		prompt:     5,
		completion: 3,
		text:       "ok",
	}
	p := newLocalGateway(t, upstream, provider.Config{
		Provider: provider.ProviderOpenRouter,
		Model:    provider.DefaultOpenRouterModel,
	})
	session := &codexSession{t: t, proxy: p}
	session.send(context.Background(), codexRequest([]any{codexUserItem("list the files")}))

	body := upstream.request(0)
	if body["model"] != provider.DefaultOpenRouterModel {
		t.Fatalf("the forwarded model is %v instead of %s", body["model"], provider.DefaultOpenRouterModel)
	}
	messages, ok := body["messages"].([]any)
	if !ok || len(messages) < 2 {
		t.Fatalf("the conversation was not forwarded: %v", body)
	}
	system, _ := messages[0].(map[string]any)
	if system["role"] != "system" {
		t.Fatalf("the instructions were not forwarded as a system message: %v", messages[0])
	}
	if content, _ := system["content"].(string); !strings.Contains(content, "Lite Cowork agent") {
		t.Fatalf("the instructions were lost: %v", messages[0])
	}
	user, _ := messages[1].(map[string]any)
	if user["role"] != "user" {
		t.Fatalf("the user message was not forwarded: %v", messages[1])
	}
	if content, _ := user["content"].(string); content != "list the files" {
		t.Fatalf("the text of the user message is %v", messages[1])
	}
	tools, ok := body["tools"].([]any)
	if !ok || len(tools) != 1 {
		t.Fatalf("the tool declaration was not forwarded: %v", body)
	}
	declaration, _ := tools[0].(map[string]any)
	function, _ := declaration["function"].(map[string]any)
	if function["name"] != "shell" {
		t.Fatalf("the tool name is %v", function)
	}
	parameters, _ := function["parameters"].(map[string]any)
	if parameters["type"] != "object" {
		t.Fatalf("the tool schema was lost: %v", function)
	}
	if body["tool_choice"] != "auto" {
		t.Fatalf("the tool choice is %v", body["tool_choice"])
	}
	if body["parallel_tool_calls"] != true {
		t.Fatalf("the parallel tool calls choice is %v", body["parallel_tool_calls"])
	}
	if body["max_completion_tokens"] != float64(8192) {
		t.Fatalf("the output limit is %v", body["max_completion_tokens"])
	}
	if body["reasoning_effort"] != "medium" {
		t.Fatalf("the reasoning effort is %v", body["reasoning_effort"])
	}
	if body["stream"] != true {
		t.Fatalf("the stream choice is %v", body["stream"])
	}
	options, _ := body["stream_options"].(map[string]any)
	if options["include_usage"] != true {
		t.Fatalf("the usage of the call is not requested: %v", body["stream_options"])
	}
	// The answer keeps the shape of the responses protocol.
	completed := session.completed()
	if completed == nil {
		t.Fatal("the turn ended without a completed response")
	}
	usage, _ := completed["usage"].(map[string]any)
	if usage["input_tokens"] != float64(5) || usage["output_tokens"] != float64(3) {
		t.Fatalf("the usage of the answer is %v", usage)
	}
}

// The agent reads a streamed answer in the parts the destination sent.
func TestOpenRouterCodexBridgeStreamsTheAnswerInParts(t *testing.T) {
	upstream := &chatUpstream{
		generation: "gen-stream",
		cost:       "0.002",
		prompt:     3,
		completion: 4,
		parts:      []string{"the tool ", "ran"},
	}
	p := newLocalGateway(t, upstream, provider.Config{
		Provider: provider.ProviderOpenRouter,
		Model:    provider.DefaultOpenRouterModel,
	})
	session := &codexSession{t: t, proxy: p}
	session.send(context.Background(), codexRequest([]any{codexUserItem("run it")}))

	deltas := 0
	for _, event := range session.events {
		if eventType(event) == "response.output_text.delta" {
			deltas++
		}
	}
	if deltas < 2 {
		t.Fatalf("the answer arrived in %d parts instead of more than one", deltas)
	}
	if session.text() != "the tool ran" {
		t.Fatalf("the agent read %q instead of the whole answer", session.text())
	}
}

// The tool call of the first turn and the result of the tool reach the
// destination, so the state of the agent survives the translation.
func TestOpenRouterCodexAgentLoopKeepsTheToolCallAndItsResult(t *testing.T) {
	upstream := &chatUpstream{
		generation: "gen-loop",
		cost:       "0.003",
		prompt:     8,
		completion: 5,
		mode:       "tool",
		parts:      []string{"the tool ", "ran"},
	}
	p := newLocalGateway(t, upstream, provider.Config{
		Provider: provider.ProviderOpenRouter,
		Model:    provider.DefaultOpenRouterModel,
	})
	session := &codexSession{t: t, proxy: p}
	session.send(context.Background(), codexRequest([]any{codexUserItem("run the command")}))

	item := session.toolCall()
	if item == nil {
		t.Fatalf("the agent did not receive a tool call: %v", session.events)
	}
	callID, _ := item["call_id"].(string)
	name, _ := item["name"].(string)
	arguments, _ := item["arguments"].(string)
	if callID != "call_fixture_1" {
		t.Fatalf("the call identifier is %q instead of call_fixture_1", callID)
	}
	if name != "shell" {
		t.Fatalf("the tool name is %q instead of shell", name)
	}
	if !strings.Contains(arguments, "echo") {
		t.Fatalf("the arguments of the tool are %q", arguments)
	}

	// The agent runs the tool and answers with its result.
	second := codexRequest([]any{
		codexUserItem("run the command"),
		map[string]any{"type": "function_call", "call_id": callID, "name": name, "arguments": arguments},
		map[string]any{"type": "function_call_output", "call_id": callID, "output": "hello\n"},
	})
	session.send(context.Background(), second)

	if upstream.count() != 2 {
		t.Fatalf("the destination received %d requests instead of two", upstream.count())
	}
	messages, _ := upstream.request(1)["messages"].([]any)
	callFound, resultFound := false, false
	for _, entry := range messages {
		message, _ := entry.(map[string]any)
		switch message["role"] {
		case "assistant":
			calls, _ := message["tool_calls"].([]any)
			for _, call := range calls {
				declaration, _ := call.(map[string]any)
				if declaration["id"] == callID {
					callFound = true
				}
			}
		case "tool":
			if message["tool_call_id"] == callID && message["content"] == "hello\n" {
				resultFound = true
			}
		}
	}
	if !callFound {
		t.Fatalf("the tool call of the first turn did not reach the destination: %v", messages)
	}
	if !resultFound {
		t.Fatalf("the result of the tool did not reach the destination: %v", messages)
	}
	if session.text() != "the tool ran" {
		t.Fatalf("the agent read %q instead of the answer of the second turn", session.text())
	}
	records := p.Billing()
	if len(records) != 2 {
		t.Fatalf("the gateway kept %d billing records instead of two", len(records))
	}
	for _, record := range records {
		if record.CostUSD == nil || *record.CostUSD != "0.003" {
			t.Fatalf("the reported cost of call %d is %v", record.Call, record.CostUSD)
		}
	}
}

// A failure of the destination reaches the agent as a failed response and the
// cost of the call stays unknown. It is never estimated.
func TestOpenRouterCodexBridgeReportsAnUpstreamError(t *testing.T) {
	upstream := &chatUpstream{
		generation: "gen-error",
		fail:       "the model refused the request",
	}
	p := newLocalGateway(t, upstream, provider.Config{
		Provider: provider.ProviderOpenRouter,
		Model:    provider.DefaultOpenRouterModel,
	})
	session := &codexSession{t: t, proxy: p}
	session.send(context.Background(), codexRequest([]any{codexUserItem("ping")}))

	failed := session.failed()
	if failed == nil {
		t.Fatalf("the agent did not receive a failed response: %v", session.events)
	}
	failure, _ := failed["error"].(map[string]any)
	if message, _ := failure["message"].(string); !strings.Contains(message, "the model refused the request") {
		t.Fatalf("the failure of the destination is %v", failure)
	}
	records := p.Billing()
	if len(records) != 1 {
		t.Fatalf("the gateway kept %d billing records instead of one", len(records))
	}
	if records[0].CostKnown() {
		t.Fatalf("the cost of a failed call is %v instead of unknown", records[0].CostUSD)
	}
}

// A cancelled turn ends without a hanging gateway and without a cost that was
// never reported.
func TestOpenRouterCodexBridgeSurvivesACancelledTurn(t *testing.T) {
	upstream := &chatUpstream{
		generation: "gen-cancel",
		hold:       true,
	}
	p := newLocalGateway(t, upstream, provider.Config{
		Provider: provider.ProviderOpenRouter,
		Model:    provider.DefaultOpenRouterModel,
	})
	payload, err := json.Marshal(codexRequest([]any{codexUserItem("ping")}))
	if err != nil {
		t.Fatalf("the request cannot be encoded: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		p.Serve(ctx, Request{ID: 1, Path: codexPath, Data: payload}, func(Response) error { return nil })
	}()

	deadline := time.After(10 * time.Second)
	for upstream.count() == 0 {
		select {
		case <-deadline:
			t.Fatal("the destination was not called")
		default:
			time.Sleep(5 * time.Millisecond)
		}
	}
	cancel()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("the gateway did not return after the cancellation")
	}
	// The destination records the cancellation on the goroutine of its own
	// handler, which may run after the gateway returned. The test waits for
	// that record, so the assertion is the same in every run.
	select {
	case <-upstream.cancelSignal():
	case <-time.After(10 * time.Second):
		t.Fatal("the destination did not see the cancellation")
	}
	if !upstream.wasCanceled() {
		t.Fatal("the destination did not see the cancellation")
	}
	for _, record := range p.Billing() {
		if record.CostKnown() {
			t.Fatalf("the cost of a cancelled call is %v instead of unknown", record.CostUSD)
		}
	}
}
