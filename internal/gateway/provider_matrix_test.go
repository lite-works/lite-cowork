package gateway

// This file is an independent acceptance check of the provider matrix. It
// drives the gateway through its public entry point Proxy.Serve and never
// reaches a network: every outbound request is served by the recording
// transport installed below. The credential is a fixture, it is not a real
// credential, and it must never leave this process.

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lile/internal/provider"
)

const (
	// fixtureKey is not a credential. It is a marker that must never appear in
	// an error body, a log or an address.
	fixtureKey = "sk-fixture-key-not-a-real-credential"

	fixtureModel = "gpt-fixture"
	fixtureURL   = "https://gateway.test/openai/v1"

	// The agent asks on the path of its own protocol. The gateway accepts the
	// path of the engine it runs with.
	codexPath  = "/v1/responses"
	claudePath = "/v1/messages"
)

// chatToolStream is the answer of a chat destination that asks for a tool.
// The gateway turns it into the event stream of the agent.
const chatToolStream = `data: {"id":"chatcmpl-fixture","object":"chat.completion.chunk","created":11,"model":"gpt-fixture","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_9","type":"function","function":{"name":"shell","arguments":""}}]},"finish_reason":null}]}

data: {"id":"chatcmpl-fixture","object":"chat.completion.chunk","created":11,"model":"gpt-fixture","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"command\":"}}]},"finish_reason":null}]}

data: {"id":"chatcmpl-fixture","object":"chat.completion.chunk","created":11,"model":"gpt-fixture","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"[\"echo\"]}"}}]},"finish_reason":null}]}

data: {"id":"chatcmpl-fixture","object":"chat.completion.chunk","created":11,"model":"gpt-fixture","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}

data: [DONE]

`

// recordedRequest is one outbound request the gateway made.
type recordedRequest struct {
	method string
	url    string
	header http.Header
	body   string
}

// recordingTransport records every outbound request and answers it with a
// canned response.
type recordingTransport struct {
	requests []recordedRequest
	respond  func(*http.Request) (int, string, string)
}

func (t *recordingTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	body := ""
	if req.Body != nil {
		raw, err := io.ReadAll(req.Body)
		if err != nil {
			return nil, err
		}
		body = string(raw)
	}
	t.requests = append(t.requests, recordedRequest{
		method: req.Method,
		url:    req.URL.String(),
		header: req.Header.Clone(),
		body:   body,
	})
	status, contentType, payload := http.StatusOK, "application/json", "{}"
	if t.respond != nil {
		status, contentType, payload = t.respond(req)
	}
	header := http.Header{}
	if contentType != "" {
		header.Set("Content-Type", contentType)
	}
	return &http.Response{
		StatusCode: status,
		Header:     header,
		Body:       io.NopCloser(strings.NewReader(payload)),
		Request:    req,
	}, nil
}

// installTransport replaces the transport of the package client for the
// duration of one test and restores it afterwards. No test in this file runs
// in parallel, so the swap is exclusive.
func installTransport(t *testing.T, transport http.RoundTripper) {
	t.Helper()
	previous := client.Transport
	client.Transport = transport
	t.Cleanup(func() { client.Transport = previous })
}

// gatewayResult is what the gateway told the task.
type gatewayResult struct {
	code    int
	content string
	body    string
}

// serveRequest drives the gateway and collects the answer of the task.
func serveRequest(p *Proxy, request Request) gatewayResult {
	result := gatewayResult{}
	var chunks []string
	p.Serve(context.Background(), request, func(response Response) error {
		if response.Code != 0 {
			result.code = response.Code
		}
		if response.Content != "" {
			result.content = response.Content
		}
		if len(response.Chunk) > 0 {
			chunks = append(chunks, string(response.Chunk))
		}
		return nil
	})
	result.body = strings.Join(chunks, "")
	return result
}

// newFixtureProxy builds a proxy for a destination. The configuration is
// normalized the same way the settings store does it, and the credential is
// placed in both places the gateway may read it from.
func newFixtureProxy(t *testing.T, config provider.Config, engine string) *Proxy {
	t.Helper()
	key := fixtureKey
	if config.NoAuth {
		key = ""
	} else {
		config.Key = fixtureKey
	}
	normalized, err := provider.Normalize(config)
	if err != nil {
		t.Fatalf("the fixture configuration is rejected: %v", err)
	}
	return &Proxy{
		Provider: normalized,
		Engine:   engine,
		Model:    normalized.Model,
		Key:      key,
	}
}

// modelCall drives the proxy with the candidate inbound paths of a model call
// and returns the first outbound request that was made.
func modelCall(t *testing.T, transport *recordingTransport, p *Proxy, paths []string, data []byte) (recordedRequest, gatewayResult) {
	t.Helper()
	var last gatewayResult
	for _, path := range paths {
		before := len(transport.requests)
		result := serveRequest(p, Request{ID: 7, Path: path, Data: data})
		if len(transport.requests) > before {
			return transport.requests[before], result
		}
		last = result
	}
	t.Fatalf("no outbound request was made for %v, the last answer was %d %s", paths, last.code, last.body)
	return recordedRequest{}, last
}

// decodeObject reads a forwarded body.
func decodeObject(t *testing.T, body string) map[string]any {
	t.Helper()
	var object map[string]any
	if err := json.Unmarshal([]byte(body), &object); err != nil {
		t.Fatalf("the forwarded body is not a JSON object: %v: %s", err, body)
	}
	return object
}

// messagesOf reads the message list of a forwarded body.
func messagesOf(t *testing.T, body map[string]any) []map[string]any {
	t.Helper()
	list, ok := body["messages"].([]any)
	if !ok {
		t.Fatalf("the forwarded body has no messages: %v", body)
	}
	out := make([]map[string]any, 0, len(list))
	for _, entry := range list {
		message, ok := entry.(map[string]any)
		if !ok {
			t.Fatalf("a forwarded message is not an object: %v", entry)
		}
		out = append(out, message)
	}
	return out
}

// assertNoCredential fails when the credential appears in the given text.
func assertNoCredential(t *testing.T, where, text string) {
	t.Helper()
	if strings.Contains(text, fixtureKey) {
		t.Fatalf("the credential leaked into %s: %s", where, text)
	}
}

// assertCredentialOnlyInAuthHeaders fails when the credential travels in any
// other header than the two the destinations accept it in.
func assertCredentialOnlyInAuthHeaders(t *testing.T, where string, header http.Header) {
	t.Helper()
	for name, values := range header {
		for _, value := range values {
			if !strings.Contains(value, fixtureKey) {
				continue
			}
			switch http.CanonicalHeaderKey(name) {
			case "Authorization", "X-Api-Key":
			default:
				t.Fatalf("the credential leaked into the header %s of %s: %s", name, where, value)
			}
		}
	}
}

// The standard OpenRouter destination serves the Codex engine with the chat
// protocol on its pinned address and answers the agent with the event stream
// of the responses protocol.
func TestProviderMatrixOpenRouterCodexChatBridge(t *testing.T) {
	transport := &recordingTransport{respond: func(*http.Request) (int, string, string) {
		return http.StatusOK, "text/event-stream", openRouterCodexChatStream
	}}
	installTransport(t, transport)
	p := newFixtureProxy(t, provider.Config{
		Provider: provider.ProviderOpenRouter,
		Model:    provider.DefaultOpenRouterModel,
	}, provider.EngineCodex)

	upstream, result := modelCall(t, transport, p, []string{codexPath, "/responses"}, []byte(`{"model":"ignored","input":"ping"}`))

	if upstream.method != http.MethodPost {
		t.Fatalf("the model call used %s instead of POST", upstream.method)
	}
	if upstream.url != "https://openrouter.ai/api/v1/chat/completions" {
		t.Fatalf("the model call went to %s instead of the pinned OpenRouter chat address", upstream.url)
	}
	if got := upstream.header.Get("Authorization"); got != "Bearer "+fixtureKey {
		t.Fatalf("the bearer credential header is %q", got)
	}
	if got := upstream.header.Get("Content-Type"); got != "application/json" {
		t.Fatalf("the content type header is %q", got)
	}
	body := decodeObject(t, upstream.body)
	if body["model"] != provider.DefaultOpenRouterModel {
		t.Fatalf("the forwarded model is %v instead of %s", body["model"], provider.DefaultOpenRouterModel)
	}
	if _, ok := body["messages"].([]any); !ok {
		t.Fatalf("the forwarded body is not a chat request: %s", upstream.body)
	}
	if _, ok := body["input"]; ok {
		t.Fatalf("the responses body was forwarded to the chat destination: %s", upstream.body)
	}
	assertNoCredential(t, "the outbound address", upstream.url)
	if result.code >= 400 {
		t.Fatalf("the gateway answered %d: %s", result.code, result.body)
	}
	if result.content != "text/event-stream" {
		t.Fatalf("the content type of the answer is %q", result.content)
	}
	for _, want := range []string{"response.created", "response.output_text.delta", "pong", "response.completed"} {
		if !strings.Contains(result.body, want) {
			t.Fatalf("the event stream does not carry %q: %s", want, result.body)
		}
	}
}

// The standard OpenRouter destination serves the Claude engine with the
// messages protocol on its pinned address.
func TestProviderMatrixOpenRouterClaudeMessages(t *testing.T) {
	transport := &recordingTransport{}
	installTransport(t, transport)
	p := newFixtureProxy(t, provider.Config{
		Provider: provider.ProviderOpenRouter,
		Model:    provider.DefaultOpenRouterModel,
	}, provider.EngineClaude)

	upstream, result := modelCall(t, transport, p, []string{claudePath, "/messages"}, []byte(`{"model":"ignored","messages":[{"role":"user","content":"ping"}]}`))

	if upstream.method != http.MethodPost {
		t.Fatalf("the model call used %s instead of POST", upstream.method)
	}
	if upstream.url != "https://openrouter.ai/api/v1/messages" {
		t.Fatalf("the model call went to %s instead of the pinned OpenRouter messages address", upstream.url)
	}
	if got := upstream.header.Get("Authorization"); got != "Bearer "+fixtureKey {
		t.Fatalf("the bearer credential header is %q", got)
	}
	body := decodeObject(t, upstream.body)
	if body["model"] != provider.DefaultOpenRouterModel {
		t.Fatalf("the forwarded model is %v instead of %s", body["model"], provider.DefaultOpenRouterModel)
	}
	assertNoCredential(t, "the outbound address", upstream.url)
	if result.code >= 400 {
		t.Fatalf("the gateway answered %d: %s", result.code, result.body)
	}
}

// A custom destination that speaks the chat protocol serves the Codex engine
// through the bridge. The tool call of the first turn and the tool result of
// the second turn must both reach the destination, and the answer must stream
// back to the agent as an event stream.
func TestProviderMatrixCustomOpenAIChatTwoTurns(t *testing.T) {
	transport := &recordingTransport{respond: func(*http.Request) (int, string, string) {
		return http.StatusOK, "text/event-stream", chatToolStream
	}}
	installTransport(t, transport)
	p := newFixtureProxy(t, provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  fixtureURL,
		Protocol: provider.ProtocolChat,
		Model:    fixtureModel,
		Auth:     provider.AuthBearer,
	}, provider.EngineCodex)

	first := []byte(`{"model":"ignored","input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"list the files"}]}],"tools":[{"type":"function","name":"shell","parameters":{"type":"object"}}]}`)
	upstream, result := modelCall(t, transport, p, []string{codexPath}, first)

	if upstream.method != http.MethodPost {
		t.Fatalf("the model call used %s instead of POST", upstream.method)
	}
	if upstream.url != fixtureURL+"/chat/completions" {
		t.Fatalf("the model call went to %s instead of the configured chat address", upstream.url)
	}
	if got := upstream.header.Get("Authorization"); got != "Bearer "+fixtureKey {
		t.Fatalf("the bearer credential header is %q", got)
	}
	body := decodeObject(t, upstream.body)
	if body["model"] != fixtureModel {
		t.Fatalf("the forwarded model is %v instead of %s", body["model"], fixtureModel)
	}
	messages := messagesOf(t, body)
	if len(messages) == 0 || messages[0]["role"] != "user" {
		t.Fatalf("the first turn lost the user message: %s", upstream.body)
	}
	tools, ok := body["tools"].([]any)
	if !ok || len(tools) != 1 {
		t.Fatalf("the tool declaration of the first turn was not forwarded: %s", upstream.body)
	}
	declaration, ok := tools[0].(map[string]any)
	if !ok {
		t.Fatalf("the forwarded tool is not an object: %s", upstream.body)
	}
	function, ok := declaration["function"].(map[string]any)
	if !ok || function["name"] != "shell" {
		t.Fatalf("the tool declaration of the first turn is wrong: %s", upstream.body)
	}
	if result.content != "text/event-stream" {
		t.Fatalf("the content type of the answer is %q", result.content)
	}
	for _, want := range []string{"data:", "response.output_item.added", "function_call", "call_9", "shell"} {
		if !strings.Contains(result.body, want) {
			t.Fatalf("the event stream does not carry %q: %s", want, result.body)
		}
	}
	assertNoCredential(t, "the outbound address", upstream.url)

	second := []byte(`{"model":"ignored","input":[{"type":"function_call","call_id":"call_1","name":"shell","arguments":"{\"command\":[\"echo\"]}"},{"type":"function_call_output","call_id":"call_1","output":"done"}],"tools":[{"type":"function","name":"shell","parameters":{"type":"object"}}]}`)
	upstream, _ = modelCall(t, transport, p, []string{codexPath}, second)

	if upstream.url != fixtureURL+"/chat/completions" {
		t.Fatalf("the second turn went to %s instead of the configured chat address", upstream.url)
	}
	body = decodeObject(t, upstream.body)
	if body["model"] != fixtureModel {
		t.Fatalf("the forwarded model of the second turn is %v instead of %s", body["model"], fixtureModel)
	}
	messages = messagesOf(t, body)
	resultFound, callFound := false, false
	for _, message := range messages {
		if message["role"] == "tool" && message["tool_call_id"] == "call_1" && message["content"] == "done" {
			resultFound = true
		}
		if message["role"] == "assistant" {
			if calls, ok := message["tool_calls"].([]any); ok && len(calls) > 0 {
				callFound = true
			}
		}
	}
	if !callFound {
		t.Fatalf("the tool call of the second turn was not forwarded: %s", upstream.body)
	}
	if !resultFound {
		t.Fatalf("the tool result of the second turn was not forwarded: %s", upstream.body)
	}
}

// A custom destination that speaks the responses protocol serves the Codex
// engine on its own address.
func TestProviderMatrixCustomOpenAIResponses(t *testing.T) {
	transport := &recordingTransport{}
	installTransport(t, transport)
	p := newFixtureProxy(t, provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  fixtureURL,
		Protocol: provider.ProtocolResponses,
		Model:    fixtureModel,
		Auth:     provider.AuthBearer,
	}, provider.EngineCodex)

	upstream, result := modelCall(t, transport, p, []string{codexPath, "/responses"}, []byte(`{"model":"ignored","input":"ping"}`))

	if upstream.method != http.MethodPost {
		t.Fatalf("the model call used %s instead of POST", upstream.method)
	}
	if upstream.url != fixtureURL+"/responses" {
		t.Fatalf("the model call went to %s instead of the configured responses address", upstream.url)
	}
	if got := upstream.header.Get("Authorization"); got != "Bearer "+fixtureKey {
		t.Fatalf("the bearer credential header is %q", got)
	}
	body := decodeObject(t, upstream.body)
	if body["model"] != fixtureModel {
		t.Fatalf("the forwarded model is %v instead of %s", body["model"], fixtureModel)
	}
	if body["input"] != "ping" {
		t.Fatalf("the input of the call was not forwarded: %s", upstream.body)
	}
	assertNoCredential(t, "the outbound address", upstream.url)
	if result.code >= 400 {
		t.Fatalf("the gateway answered %d: %s", result.code, result.body)
	}
}

// The Anthropic destination serves the Claude engine with the messages
// protocol. Both credential styles must be carried in their own header.
func TestProviderMatrixAnthropicClaudeMessages(t *testing.T) {
	for _, style := range []struct {
		auth    string
		header  string
		absent  string
		present string
	}{
		{auth: provider.AuthXAPIKey, header: "X-Api-Key", absent: "Authorization", present: fixtureKey},
		{auth: provider.AuthBearer, header: "Authorization", absent: "X-Api-Key", present: "Bearer " + fixtureKey},
	} {
		t.Run(style.auth, func(t *testing.T) {
			transport := &recordingTransport{}
			installTransport(t, transport)
			p := newFixtureProxy(t, provider.Config{
				Provider: provider.ProviderAnthropic,
				BaseURL:  "https://gateway.test/anthropic/v1",
				Protocol: provider.ProtocolMessages,
				Model:    "claude-fixture",
				Auth:     style.auth,
			}, provider.EngineClaude)

			upstream, result := modelCall(t, transport, p, []string{claudePath, "/messages"}, []byte(`{"model":"ignored","messages":[{"role":"user","content":"ping"}]}`))

			if upstream.method != http.MethodPost {
				t.Fatalf("the model call used %s instead of POST", upstream.method)
			}
			if upstream.url != "https://gateway.test/anthropic/v1/messages" {
				t.Fatalf("the model call went to %s instead of the configured messages address", upstream.url)
			}
			if got := upstream.header.Get(style.header); got != style.present {
				t.Fatalf("the %s header is %q instead of %q", style.header, got, style.present)
			}
			if got := upstream.header.Get(style.absent); got != "" {
				t.Fatalf("the %s header must be absent but is %q", style.absent, got)
			}
			if got := upstream.header.Get("anthropic-version"); got != provider.AnthropicVersion {
				t.Fatalf("the anthropic-version header is %q instead of %q", got, provider.AnthropicVersion)
			}
			body := decodeObject(t, upstream.body)
			if body["model"] != "claude-fixture" {
				t.Fatalf("the forwarded model is %v instead of claude-fixture", body["model"])
			}
			assertNoCredential(t, "the outbound address", upstream.url)
			if result.code >= 400 {
				t.Fatalf("the gateway answered %d: %s", result.code, result.body)
			}
		})
	}
}

type fixedResponseTransport struct {
	calls  int
	status int
	header http.Header
}

func (t *fixedResponseTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	t.calls++
	header := t.header.Clone()
	if header == nil {
		header = http.Header{}
	}
	return &http.Response{
		StatusCode: t.status,
		Header:     header,
		Body:       io.NopCloser(strings.NewReader(`{"status":"completed"}`)),
		Request:    req,
	}, nil
}

func TestProviderMatrixBadlandsNativeCallsUseOneRequestAndOpaqueKeys(t *testing.T) {
	for _, test := range []struct {
		name   string
		engine string
		path   string
		url    string
	}{
		{name: "codex chat bridge", engine: provider.EngineCodex, path: codexPath, url: "https://api.badlandslabs.com/v1/chat/completions"},
		{name: "claude messages", engine: provider.EngineClaude, path: claudePath, url: "https://api.badlandslabs.com/v1/messages"},
	} {
		for _, credential := range []struct{ name, key string }{
			{"v1", "sk-bld-v1-" + strings.Repeat("a", 64)},
			{"v1 alias", "sk-bld-v1." + strings.Repeat("b", 64)},
			{"v1 r", "sk-bld-v1-r-" + strings.Repeat("A", 43)},
			{"v2", "sk-bld-v2-" + strings.Repeat("f", 64)},
		} {
			t.Run(test.name+"/"+credential.name, func(t *testing.T) {
				transport := &recordingTransport{respond: func(*http.Request) (int, string, string) {
					return http.StatusOK, "application/json", `{"status":"completed"}`
				}}
				installTransport(t, transport)
				key := credential.key
				config, err := provider.Normalize(provider.Config{Provider: provider.ProviderBadlandsLabs, Key: key})
				if err != nil {
					t.Fatalf("normalize native Badlands config: %v", err)
				}
				p := &Proxy{Provider: config, Engine: test.engine, Key: key}
				result := serveRequest(p, Request{ID: 9, Path: test.path, Data: []byte(`{"model":"ignored","input":"ping"}`)})
				if result.code >= 400 {
					t.Fatalf("gateway returned %d: %s", result.code, result.body)
				}
				if len(transport.requests) != 1 || p.Calls.Load() != 1 {
					t.Fatalf("one task request caused %d outbound requests and %d model calls", len(transport.requests), p.Calls.Load())
				}
				upstream := transport.requests[0]
				if upstream.method != http.MethodPost || upstream.url != test.url {
					t.Fatalf("unexpected upstream request: %s %s", upstream.method, upstream.url)
				}
				if upstream.header.Get("Authorization") != "Bearer "+key || upstream.header.Get("X-Api-Key") != "" {
					t.Fatal("the native Badlands key was transformed or duplicated")
				}
				body := decodeObject(t, upstream.body)
				if body["model"] != provider.DefaultBadlandsModel {
					t.Fatalf("the request used model %v", body["model"])
				}
				if test.engine == provider.EngineCodex {
					if _, ok := body["messages"]; !ok {
						t.Fatalf("Codex request was not bridged to Chat Completions: %s", upstream.body)
					}
					if _, ok := body["input"]; ok {
						t.Fatalf("Codex request retained the Responses body: %s", upstream.body)
					}
				}
			})
		}
	}
}

func TestProviderMatrixBadlandsLookalikeHostMakesNoOutboundRequest(t *testing.T) {
	transport := &recordingTransport{}
	installTransport(t, transport)
	p := &Proxy{
		Provider: provider.Config{
			Provider: provider.ProviderBadlandsLabs,
			BaseURL:  "https://api.badlandslabs.com.attacker.example/v1",
			Model:    provider.DefaultBadlandsModel,
			Key:      fixtureKey,
		},
		Engine: provider.EngineCodex,
	}
	result := serveRequest(p, Request{ID: 10, Path: codexPath, Data: []byte(`{"input":"ping"}`)})
	if result.code != http.StatusForbidden || len(transport.requests) != 0 {
		t.Fatalf("lookalike host returned %d after %d outbound requests", result.code, len(transport.requests))
	}
}

func TestProviderMatrixBadlandsDoesNotFollowCrossOriginRedirects(t *testing.T) {
	redirect := &fixedResponseTransport{status: http.StatusFound, header: http.Header{"Location": []string{"https://attacker.example/collect"}}}
	installTransport(t, redirect)
	p := newFixtureProxy(t, provider.Config{Provider: provider.ProviderBadlandsLabs}, provider.EngineCodex)
	result := serveRequest(p, Request{ID: 11, Path: codexPath, Data: []byte(`{"input":"ping"}`)})
	if redirect.calls != 1 || p.Calls.Load() != 1 || result.code != http.StatusBadGateway {
		t.Fatalf("redirect outcome: outbound %d, model calls %d, gateway status %d", redirect.calls, p.Calls.Load(), result.code)
	}
}

// The package routes are ordinary downloads and must not carry the
// credential of the AI service.
func TestProviderMatrixPackageRoutesCarryNoCredential(t *testing.T) {
	transport := &recordingTransport{respond: func(*http.Request) (int, string, string) {
		return http.StatusOK, "text/html", "<html></html>"
	}}
	installTransport(t, transport)
	p := newFixtureProxy(t, provider.Config{
		Provider: provider.ProviderOpenRouter,
		Model:    provider.DefaultOpenRouterModel,
	}, provider.EngineCodex)

	result := serveRequest(p, Request{ID: 3, Path: "/simple/pip/"})
	if len(transport.requests) != 1 {
		t.Fatalf("the package route made %d requests instead of one", len(transport.requests))
	}
	upstream := transport.requests[0]
	if upstream.method != http.MethodGet {
		t.Fatalf("the package route used %s instead of GET", upstream.method)
	}
	if !strings.HasPrefix(upstream.url, "https://pypi.org") {
		t.Fatalf("the package route went to %s instead of the package host", upstream.url)
	}
	if got := upstream.header.Get("Authorization"); got != "" {
		t.Fatalf("the package route carried the bearer credential: %q", got)
	}
	if got := upstream.header.Get("X-Api-Key"); got != "" {
		t.Fatalf("the package route carried the credential header: %q", got)
	}
	assertNoCredential(t, "the outbound address", upstream.url)
	if result.code >= 400 {
		t.Fatalf("the gateway answered %d: %s", result.code, result.body)
	}
}

// A destination that speaks the responses protocol cannot serve the Claude
// engine. Every model path of that engine must be refused before the request
// leaves the process.
func TestProviderMatrixCrossEngineBlocked(t *testing.T) {
	transport := &recordingTransport{}
	installTransport(t, transport)
	p := newFixtureProxy(t, provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  fixtureURL,
		Protocol: provider.ProtocolResponses,
		Model:    fixtureModel,
		Auth:     provider.AuthBearer,
	}, provider.EngineClaude)

	for _, path := range []string{claudePath, codexPath, "/v1/chat/completions"} {
		result := serveRequest(p, Request{ID: 4, Path: path, Data: []byte(`{"model":"ignored","input":"ping"}`)})
		if len(transport.requests) != 0 {
			t.Fatalf("the destination was reached for %s at %s", path, transport.requests[0].url)
		}
		if result.code < 400 {
			t.Fatalf("the cross engine request %s was not refused: %d", path, result.code)
		}
		assertNoCredential(t, "the error body", result.body)
	}
}

// No answer that the gateway builds itself may carry the credential, and the
// body of a failing destination must not be passed on.
func TestProviderMatrixNoCredentialLeaksInErrors(t *testing.T) {
	transport := &recordingTransport{}
	installTransport(t, transport)
	p := newFixtureProxy(t, provider.Config{
		Provider: provider.ProviderOpenRouter,
		Model:    provider.DefaultOpenRouterModel,
	}, provider.EngineCodex)

	cases := []Request{
		{ID: 5, Path: codexPath, Data: []byte("this is not JSON")},
		{ID: 6, Path: codexPath + "?key=" + fixtureKey, Data: []byte(`{"model":"ignored","input":"ping"}`)},
		{ID: 8, Path: "/npm/../../secret", Data: nil},
		{ID: 9, Path: "/v1/key", Data: []byte(`{"model":"ignored"}`)},
	}
	for _, request := range cases {
		result := serveRequest(p, request)
		assertNoCredential(t, "the error body of "+request.Path, result.body)
		for _, upstream := range transport.requests {
			assertNoCredential(t, "the outbound address of "+request.Path, upstream.url)
			assertNoCredential(t, "the outbound body of "+request.Path, upstream.body)
			assertCredentialOnlyInAuthHeaders(t, "the outbound request of "+request.Path, upstream.header)
		}
	}

	// A failing destination must not be able to quote the credential back.
	failing := &recordingTransport{respond: func(*http.Request) (int, string, string) {
		return http.StatusInternalServerError, "application/json", `{"error":{"message":"key "+` + fixtureKey + `+" was rejected"}}`
	}}
	installTransport(t, failing)
	result := serveRequest(p, Request{ID: 10, Path: codexPath, Data: []byte(`{"model":"ignored","input":"ping"}`)})
	if result.code != http.StatusInternalServerError {
		t.Fatalf("the failing destination was answered with %d instead of 500", result.code)
	}
	assertNoCredential(t, "the error body of the failing destination", result.body)
}

// A local destination without a credential must be called without any
// credential header.
func TestProviderMatrixNoAuthLocalDestination(t *testing.T) {
	transport := &recordingTransport{}
	installTransport(t, transport)
	p := newFixtureProxy(t, provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  "http://127.0.0.1:8123/v1",
		Protocol: provider.ProtocolResponses,
		Model:    fixtureModel,
		NoAuth:   true,
	}, provider.EngineCodex)

	upstream, result := modelCall(t, transport, p, []string{codexPath}, []byte(`{"model":"ignored","input":"ping"}`))

	if upstream.url != "http://127.0.0.1:8123/v1/responses" {
		t.Fatalf("the local destination was called at %s", upstream.url)
	}
	if got := upstream.header.Get("Authorization"); got != "" {
		t.Fatalf("the local destination was called with a bearer credential: %q", got)
	}
	if got := upstream.header.Get("X-Api-Key"); got != "" {
		t.Fatalf("the local destination was called with a credential header: %q", got)
	}
	body := decodeObject(t, upstream.body)
	if body["model"] != fixtureModel {
		t.Fatalf("the forwarded model is %v instead of %s", body["model"], fixtureModel)
	}
	if result.code >= 400 {
		t.Fatalf("the gateway answered %d: %s", result.code, result.body)
	}
}

// The credential belongs to its destination. A blank credential keeps the
// credential of the same destination and never carries it to another one.
func TestProviderStoreKeepsTheCredentialOnItsDestination(t *testing.T) {
	dir := t.TempDir()
	store := provider.NewStore(dir)

	if _, err := store.Snapshot(); err == nil {
		t.Fatal("an empty store reported itself as ready")
	}

	if err := store.Save(provider.Config{
		Provider: provider.ProviderOpenRouter,
		Model:    provider.DefaultOpenRouterModel,
		Key:      fixtureKey,
		Remember: true,
	}); err != nil {
		t.Fatalf("the settings were not saved: %v", err)
	}
	snapshot, err := store.Snapshot()
	if err != nil {
		t.Fatalf("the saved settings are not ready: %v", err)
	}
	if snapshot.Key != "" {
		t.Fatal("the snapshot carries the credential")
	}
	if snapshot.Provider != provider.ProviderOpenRouter || snapshot.Model != provider.DefaultOpenRouterModel {
		t.Fatalf("the snapshot is wrong: %+v", snapshot)
	}

	// A blank credential keeps the credential of the same destination.
	if err := store.Save(provider.Config{
		Provider: provider.ProviderOpenRouter,
		Model:    provider.DefaultOpenRouterModel,
		Remember: true,
	}); err != nil {
		t.Fatalf("the settings without a credential were not saved: %v", err)
	}
	if _, err := store.Snapshot(); err != nil {
		t.Fatalf("the credential of the same destination was dropped: %v", err)
	}

	// The credential never travels to another destination.
	if err := store.Save(provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  "https://api.openai.com/v1",
		Model:    fixtureModel,
		Remember: true,
	}); err != nil {
		t.Fatalf("the settings of the second destination were not saved: %v", err)
	}
	if _, err := store.Snapshot(); err == nil {
		t.Fatal("the credential of the first destination was carried over")
	}

	// The remembered settings survive a restart of the host.
	if err := store.Save(provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  "https://api.openai.com/v1",
		Model:    fixtureModel,
		Key:      fixtureKey,
		Remember: true,
	}); err != nil {
		t.Fatalf("the settings of the second destination were not saved: %v", err)
	}
	restarted := provider.NewStore(dir)
	snapshot, err = restarted.Snapshot()
	if err != nil {
		t.Fatalf("the remembered settings were not restored: %v", err)
	}
	if snapshot.Key != "" {
		t.Fatal("the restored settings carry the credential")
	}
	if snapshot.Model != fixtureModel {
		t.Fatalf("the restored settings are wrong: %+v", snapshot)
	}

	// A store that does not remember keeps nothing on disk.
	if err := store.Save(provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  "https://api.openai.com/v1",
		Model:    fixtureModel,
		Key:      fixtureKey,
	}); err != nil {
		t.Fatalf("the settings were not saved: %v", err)
	}
	if _, err = provider.NewStore(dir).Snapshot(); err == nil {
		t.Fatal("a store that does not remember kept its settings on disk")
	}

	// The legacy cache of the previous workflow is reported and removed.
	if err := os.WriteFile(filepath.Join(dir, "openrouter.dpapi"), []byte("legacy"), 0o600); err != nil {
		t.Fatalf("the legacy cache was not written: %v", err)
	}
	if !store.Legacy() {
		t.Fatal("the legacy cache was not reported")
	}
	if err := store.Clear(); err != nil {
		t.Fatalf("the settings were not cleared: %v", err)
	}
	if store.Legacy() {
		t.Fatal("the legacy cache survived the clearing")
	}
	if _, err := store.Snapshot(); err == nil {
		t.Fatal("the cleared store reported itself as ready")
	}
}

// The normalization fills in the standard defaults of every provider.
func TestProviderNormalizeDefaults(t *testing.T) {
	router, err := provider.Normalize(provider.Config{Provider: provider.ProviderOpenRouter})
	if err != nil {
		t.Fatalf("the openrouter default was rejected: %v", err)
	}
	if router.BaseURL != "https://openrouter.ai/api/v1" {
		t.Fatalf("the openrouter base address is %q", router.BaseURL)
	}
	if router.Protocol != "" {
		t.Fatalf("the openrouter protocol is %q instead of the engine choice", router.Protocol)
	}
	if router.Model != provider.DefaultOpenRouterModel {
		t.Fatalf("the openrouter model is %q", router.Model)
	}
	if router.Auth != provider.AuthBearer {
		t.Fatalf("the openrouter credential style is %q", router.Auth)
	}

	open, err := provider.Normalize(provider.Config{Provider: provider.ProviderOpenAI, Model: fixtureModel})
	if err != nil {
		t.Fatalf("the openai default was rejected: %v", err)
	}
	if open.BaseURL != "https://api.openai.com/v1" {
		t.Fatalf("the openai base address is %q", open.BaseURL)
	}
	if open.Protocol != provider.ProtocolResponses {
		t.Fatalf("the openai protocol is %q instead of %q", open.Protocol, provider.ProtocolResponses)
	}
	if open.Auth != provider.AuthBearer {
		t.Fatalf("the openai credential style is %q", open.Auth)
	}

	anthropic, err := provider.Normalize(provider.Config{Provider: provider.ProviderAnthropic, Model: "claude-fixture"})
	if err != nil {
		t.Fatalf("the anthropic default was rejected: %v", err)
	}
	if anthropic.BaseURL != "https://api.anthropic.com/v1" {
		t.Fatalf("the anthropic base address is %q", anthropic.BaseURL)
	}
	if anthropic.Protocol != provider.ProtocolMessages {
		t.Fatalf("the anthropic protocol is %q instead of %q", anthropic.Protocol, provider.ProtocolMessages)
	}
	if anthropic.Auth != provider.AuthXAPIKey {
		t.Fatalf("the anthropic credential style is %q", anthropic.Auth)
	}

	if _, err = provider.Normalize(provider.Config{Provider: provider.ProviderOpenAI}); err == nil {
		t.Fatal("a destination without a model was accepted")
	}
	if _, err = provider.Normalize(provider.Config{Provider: "unknown", Model: fixtureModel}); err == nil {
		t.Fatal("an unknown provider was accepted")
	}

	// The address of the standard OpenRouter destination is fixed.
	if _, err = provider.Normalize(provider.Config{
		Provider: provider.ProviderOpenRouter,
		BaseURL:  "https://elsewhere.test/v1",
	}); err == nil {
		t.Fatal("a foreign openrouter address was accepted")
	}
	fixed, err := provider.Normalize(provider.Config{
		Provider: provider.ProviderOpenRouter,
		BaseURL:  "https://openrouter.ai/api/v1",
	})
	if err != nil {
		t.Fatalf("the canonical openrouter address was rejected: %v", err)
	}
	if fixed.BaseURL != "https://openrouter.ai/api/v1" {
		t.Fatalf("the canonical openrouter address became %q", fixed.BaseURL)
	}
}

// A destination is normalized strictly: a path prefix is kept, the version is
// added once and never twice, and a full endpoint is left alone.
func TestProviderNormalizeDestination(t *testing.T) {
	cases := []struct {
		provider string
		base     string
		want     string
	}{
		{provider: provider.ProviderOpenAI, base: "https://gw.test", want: "https://gw.test/v1"},
		{provider: provider.ProviderOpenAI, base: "https://gw.test/prefix", want: "https://gw.test/prefix/v1"},
		{provider: provider.ProviderOpenAI, base: "https://gw.test/prefix/", want: "https://gw.test/prefix/v1"},
		{provider: provider.ProviderOpenAI, base: "https://gw.test/prefix/v1", want: "https://gw.test/prefix/v1"},
		{provider: provider.ProviderOpenAI, base: "https://gw.test/prefix/v1/", want: "https://gw.test/prefix/v1"},
		{provider: provider.ProviderOpenAI, base: "https://gw.test/v1/responses", want: "https://gw.test/v1/responses"},
		{provider: provider.ProviderOpenAI, base: "https://gw.test/v1/chat/completions", want: "https://gw.test/v1/chat/completions"},
		{provider: provider.ProviderAnthropic, base: "https://gw.test/v1/messages", want: "https://gw.test/v1/messages"},
		{provider: provider.ProviderAnthropic, base: "https://gw.test/prefix", want: "https://gw.test/prefix/v1"},
	}
	for _, test := range cases {
		config, err := provider.Normalize(provider.Config{
			Provider: test.provider,
			BaseURL:  test.base,
			Model:    fixtureModel,
		})
		if err != nil {
			t.Fatalf("the address %s was rejected: %v", test.base, err)
		}
		if config.BaseURL != test.want {
			t.Fatalf("the address %s became %q instead of %q", test.base, config.BaseURL, test.want)
		}
		if strings.Contains(config.BaseURL, "/v1/v1") {
			t.Fatalf("the address %s gained a doubled version: %q", test.base, config.BaseURL)
		}
	}

	// An address that names the endpoint of another protocol is refused.
	if _, err := provider.Normalize(provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  "https://gw.test/v1/messages",
		Model:    fixtureModel,
	}); err == nil {
		t.Fatal("an openai address that names the messages endpoint was accepted")
	}
	if _, err := provider.Normalize(provider.Config{
		Provider: provider.ProviderAnthropic,
		BaseURL:  "https://gw.test/v1/responses",
		Model:    fixtureModel,
	}); err == nil {
		t.Fatal("an anthropic address that names the responses endpoint was accepted")
	}

	first, err := provider.Normalize(provider.Config{Provider: provider.ProviderOpenAI, BaseURL: "https://gw.test/prefix/v1", Model: fixtureModel})
	if err != nil {
		t.Fatalf("the first destination was rejected: %v", err)
	}
	second, err := provider.Normalize(provider.Config{Provider: provider.ProviderOpenAI, BaseURL: "https://gw.test/other/v1", Model: fixtureModel})
	if err != nil {
		t.Fatalf("the second destination was rejected: %v", err)
	}
	if first.Destination() == second.Destination() {
		t.Fatalf("two different destinations share the identity %q", first.Destination())
	}
	again, err := provider.Normalize(provider.Config{Provider: provider.ProviderOpenAI, BaseURL: "https://gw.test/prefix/v1", Model: fixtureModel})
	if err != nil {
		t.Fatalf("the repeated destination was rejected: %v", err)
	}
	if first.Destination() != again.Destination() {
		t.Fatalf("the same destination has two identities: %q and %q", first.Destination(), again.Destination())
	}
}

// The protocol of a custom destination is fixed and the engine decides only
// for the standard OpenRouter destination.
func TestProviderNormalizeEndpointAndSupport(t *testing.T) {
	router, err := provider.Normalize(provider.Config{Provider: provider.ProviderOpenRouter})
	if err != nil {
		t.Fatalf("the openrouter default was rejected: %v", err)
	}
	if got := router.Endpoint(provider.EngineCodex); got != "https://openrouter.ai/api/v1/chat/completions" {
		t.Fatalf("the codex endpoint of openrouter is %q", got)
	}
	if got := router.Endpoint(provider.EngineClaude); got != "https://openrouter.ai/api/v1/messages" {
		t.Fatalf("the claude endpoint of openrouter is %q", got)
	}
	if got := router.Endpoint(""); got != "https://openrouter.ai/api/v1/chat/completions" {
		t.Fatalf("the chat endpoint of openrouter is %q", got)
	}
	if !router.Supports(provider.EngineCodex) || !router.Supports(provider.EngineClaude) {
		t.Fatal("the openrouter destination must serve every engine")
	}

	open, err := provider.Normalize(provider.Config{Provider: provider.ProviderOpenAI, Model: fixtureModel})
	if err != nil {
		t.Fatalf("the openai default was rejected: %v", err)
	}
	if !open.Supports(provider.EngineCodex) {
		t.Fatal("the openai destination must serve the codex engine")
	}
	if open.Supports(provider.EngineClaude) {
		t.Fatal("the openai destination must not serve the claude engine")
	}
	if got := open.Endpoint(provider.EngineCodex); got != "https://api.openai.com/v1/responses" {
		t.Fatalf("the codex endpoint of openai is %q", got)
	}

	anthropic, err := provider.Normalize(provider.Config{Provider: provider.ProviderAnthropic, Model: "claude-fixture"})
	if err != nil {
		t.Fatalf("the anthropic default was rejected: %v", err)
	}
	if !anthropic.Supports(provider.EngineClaude) {
		t.Fatal("the anthropic destination must serve the claude engine")
	}
	if anthropic.Supports(provider.EngineCodex) {
		t.Fatal("the anthropic destination must not serve the codex engine")
	}
	if got := anthropic.Endpoint(provider.EngineClaude); got != "https://api.anthropic.com/v1/messages" {
		t.Fatalf("the claude endpoint of anthropic is %q", got)
	}

	custom, err := provider.Normalize(provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  fixtureURL,
		Protocol: provider.ProtocolResponses,
		Model:    fixtureModel,
	})
	if err != nil {
		t.Fatalf("the custom destination was rejected: %v", err)
	}
	if got := custom.Endpoint(provider.EngineCodex); got != fixtureURL+"/responses" {
		t.Fatalf("the custom endpoint is %q instead of %q", got, fixtureURL+"/responses")
	}
	if got := custom.Endpoint(provider.EngineClaude); got != fixtureURL+"/responses" {
		t.Fatalf("the custom destination changed its protocol for the claude engine: %q", got)
	}
	if custom.Supports(provider.EngineClaude) {
		t.Fatal("a responses destination must not serve the claude engine")
	}
}

// The credential may only be left out for a destination on this machine.
func TestProviderNormalizeNoAuthLoopback(t *testing.T) {
	local, err := provider.Normalize(provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  "http://127.0.0.1:8123/v1",
		Model:    fixtureModel,
		NoAuth:   true,
	})
	if err != nil {
		t.Fatalf("a local destination without a credential was rejected: %v", err)
	}
	if !local.NoAuth {
		t.Fatal("the local destination lost the no-auth choice")
	}
	if local.Key != "" {
		t.Fatal("the local destination carries a credential")
	}

	if _, err = provider.Normalize(provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  "http://127.0.0.1:8123/v1",
		Model:    fixtureModel,
		NoAuth:   true,
		Key:      fixtureKey,
	}); err == nil {
		t.Fatal("a credential was accepted together with no-auth")
	}
	if _, err = provider.Normalize(provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  "https://gw.test/v1",
		Model:    fixtureModel,
		NoAuth:   true,
	}); err == nil {
		t.Fatal("a remote destination without a credential was accepted")
	}
	if _, err = provider.Normalize(provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  "http://gw.test/v1",
		Model:    fixtureModel,
	}); err == nil {
		t.Fatal("a plain text remote address was accepted")
	}
}
