package chatbridge

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

// event is one parsed Responses API SSE frame.
type event struct {
	Name string
	Data map[string]any
}

// parseEvents splits a Responses SSE stream into its frames.
func parseEvents(t *testing.T, raw string) []event {
	t.Helper()
	var out []event
	for _, frame := range strings.Split(raw, "\n\n") {
		frame = strings.TrimSpace(frame)
		if frame == "" {
			continue
		}
		var name string
		var data string
		for _, line := range strings.Split(frame, "\n") {
			switch {
			case strings.HasPrefix(line, "event: "):
				name = strings.TrimPrefix(line, "event: ")
			case strings.HasPrefix(line, "data: "):
				data = strings.TrimPrefix(line, "data: ")
			}
		}
		if name == "" {
			continue
		}
		ev := event{Name: name}
		if data != "" {
			if err := json.Unmarshal([]byte(data), &ev.Data); err != nil {
				t.Fatalf("decode event %s: %v", name, err)
			}
		}
		out = append(out, ev)
	}
	return out
}

func eventNames(events []event) []string {
	names := make([]string, 0, len(events))
	for _, e := range events {
		names = append(names, e.Name)
	}
	return names
}

func findEvent(t *testing.T, events []event, name string) event {
	t.Helper()
	for _, e := range events {
		if e.Name == name {
			return e
		}
	}
	t.Fatalf("event %s not found in %v", name, eventNames(events))
	return event{}
}

func TestRequestMapsInstructionsAndInput(t *testing.T) {
	body := []byte(`{
		"model":"gpt-x",
		"instructions":"be brief",
		"input":[
			{"type":"message","role":"user","content":[{"type":"input_text","text":"hello"}]},
			{"type":"message","role":"assistant","content":[{"type":"output_text","text":"hi"}]}
		],
		"stream":true
	}`)
	out, err := Request(body)
	if err != nil {
		t.Fatalf("Request: %v", err)
	}
	var chat map[string]any
	if err := json.Unmarshal(out, &chat); err != nil {
		t.Fatalf("decode chat request: %v", err)
	}
	if chat["model"] != "gpt-x" {
		t.Fatalf("model = %v", chat["model"])
	}
	if chat["stream"] != true {
		t.Fatalf("stream = %v", chat["stream"])
	}
	opts, _ := chat["stream_options"].(map[string]any)
	if opts == nil || opts["include_usage"] != true {
		t.Fatalf("stream_options = %v", chat["stream_options"])
	}
	messages, _ := chat["messages"].([]any)
	if len(messages) != 3 {
		t.Fatalf("messages = %v", messages)
	}
	first, _ := messages[0].(map[string]any)
	if first["role"] != "system" || first["content"] != "be brief" {
		t.Fatalf("system message = %v", first)
	}
	second, _ := messages[1].(map[string]any)
	if second["role"] != "user" || second["content"] != "hello" {
		t.Fatalf("user message = %v", second)
	}
	third, _ := messages[2].(map[string]any)
	if third["role"] != "assistant" || third["content"] != "hi" {
		t.Fatalf("assistant message = %v", third)
	}
}

func TestRequestMapsFunctionCallAndOutput(t *testing.T) {
	body := []byte(`{
		"model":"gpt-x",
		"input":[
			{"type":"message","role":"user","content":[{"type":"input_text","text":"run"}]},
			{"type":"function_call","call_id":"call_1","name":"shell","arguments":"{\"command\":[\"echo\"]}"},
			{"type":"function_call_output","call_id":"call_1","output":"done"}
		]
	}`)
	out, err := Request(body)
	if err != nil {
		t.Fatalf("Request: %v", err)
	}
	var chat struct {
		Messages []struct {
			Role      string `json:"role"`
			Content   any    `json:"content"`
			ToolCalls []struct {
				ID       string `json:"id"`
				Function struct {
					Name      string `json:"name"`
					Arguments string `json:"arguments"`
				} `json:"function"`
			} `json:"tool_calls"`
			ToolCallID string `json:"tool_call_id"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(out, &chat); err != nil {
		t.Fatalf("decode chat request: %v", err)
	}
	if len(chat.Messages) != 3 {
		t.Fatalf("messages = %+v", chat.Messages)
	}
	assistant := chat.Messages[1]
	if assistant.Role != "assistant" || len(assistant.ToolCalls) != 1 {
		t.Fatalf("assistant message = %+v", assistant)
	}
	if assistant.ToolCalls[0].ID != "call_1" || assistant.ToolCalls[0].Function.Name != "shell" {
		t.Fatalf("tool call = %+v", assistant.ToolCalls[0])
	}
	tool := chat.Messages[2]
	if tool.Role != "tool" || tool.ToolCallID != "call_1" || tool.Content != "done" {
		t.Fatalf("tool message = %+v", tool)
	}
}

func TestRequestMapsTools(t *testing.T) {
	body := []byte(`{
		"model":"gpt-x",
		"input":[{"type":"message","role":"user","content":"hi"}],
		"tools":[
			{"type":"function","name":"shell","description":"run","parameters":{"type":"object"}},
			{"type":"custom","name":"apply_patch","description":"patch"},
			{"type":"namespace","name":"ns","tools":[{"type":"function","name":"inner","parameters":{"type":"object"}}]},
			{"type":"web_search_preview"}
		]
	}`)
	out, err := Request(body)
	if err != nil {
		t.Fatalf("Request: %v", err)
	}
	var chat struct {
		Tools []struct {
			Type     string `json:"type"`
			Function struct {
				Name       string          `json:"name"`
				Parameters json.RawMessage `json:"parameters"`
			} `json:"function"`
		} `json:"tools"`
	}
	if err := json.Unmarshal(out, &chat); err != nil {
		t.Fatalf("decode chat request: %v", err)
	}
	if len(chat.Tools) != 3 {
		t.Fatalf("tools = %+v", chat.Tools)
	}
	if chat.Tools[0].Function.Name != "shell" {
		t.Fatalf("tool 0 = %+v", chat.Tools[0])
	}
	if chat.Tools[1].Function.Name != "apply_patch" {
		t.Fatalf("tool 1 = %+v", chat.Tools[1])
	}
	var custom map[string]any
	if err := json.Unmarshal(chat.Tools[1].Function.Parameters, &custom); err != nil {
		t.Fatalf("custom parameters: %v", err)
	}
	if custom["type"] != "object" {
		t.Fatalf("custom parameters = %v", custom)
	}
	if chat.Tools[2].Function.Name != "inner" {
		t.Fatalf("namespaced tool = %+v", chat.Tools[2])
	}
}

func TestRequestMapsToolChoice(t *testing.T) {
	out, err := Request([]byte(`{"model":"m","tool_choice":{"type":"function","name":"shell"}}`))
	if err != nil {
		t.Fatalf("Request: %v", err)
	}
	var chat map[string]any
	if err := json.Unmarshal(out, &chat); err != nil {
		t.Fatalf("decode chat request: %v", err)
	}
	choice, _ := chat["tool_choice"].(map[string]any)
	if choice == nil || choice["type"] != "function" {
		t.Fatalf("tool_choice = %v", chat["tool_choice"])
	}
	fn, _ := choice["function"].(map[string]any)
	if fn == nil || fn["name"] != "shell" {
		t.Fatalf("tool_choice function = %v", choice)
	}
}

func TestRequestDropsResponseOnlyFields(t *testing.T) {
	out, err := Request([]byte(`{
		"model":"m",
		"input":"hello",
		"store":false,
		"include":["reasoning.encrypted_content"],
		"previous_response_id":"resp_1",
		"background":true,
		"metadata":{"k":"v"},
		"user":"u",
		"service_tier":"auto",
		"prompt_cache_key":"k",
		"text":{"format":{"type":"text"}},
		"max_output_tokens":512
	}`))
	if err != nil {
		t.Fatalf("Request: %v", err)
	}
	for _, banned := range []string{`"store"`, `"include"`, `"previous_response_id"`, `"background"`, `"metadata"`, `"user":"u"`, `"service_tier"`, `"prompt_cache_key"`, `"text"`} {
		if strings.Contains(string(out), banned) {
			t.Fatalf("request still contains %s: %s", banned, out)
		}
	}
	if !strings.Contains(string(out), `"max_completion_tokens":512`) {
		t.Fatalf("max tokens not mapped: %s", out)
	}
	if !strings.Contains(string(out), `"content":"hello"`) {
		t.Fatalf("string input not mapped: %s", out)
	}
}

func TestRequestRejectsInvalidBody(t *testing.T) {
	if _, err := Request([]byte("not json")); err == nil {
		t.Fatal("expected error for invalid body")
	}
	if _, err := Request(nil); err == nil {
		t.Fatal("expected error for empty body")
	}
}

const textStream = `data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":10,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"Hel"},"finish_reason":null}]}

data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":10,"model":"m","choices":[{"index":0,"delta":{"content":"lo"},"finish_reason":null}]}

data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":10,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}

data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":10,"model":"m","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}

data: [DONE]

`

func TestTranslateTextStream(t *testing.T) {
	var out bytes.Buffer
	if err := Translate(strings.NewReader(textStream), &out, "m"); err != nil {
		t.Fatalf("Translate: %v", err)
	}
	events := parseEvents(t, out.String())
	names := eventNames(events)
	want := []string{
		"response.created",
		"response.in_progress",
		"response.output_item.added",
		"response.content_part.added",
		"response.output_text.delta",
		"response.output_text.delta",
		"response.output_text.done",
		"response.content_part.done",
		"response.output_item.done",
		"response.completed",
	}
	if strings.Join(names, ",") != strings.Join(want, ",") {
		t.Fatalf("events = %v", names)
	}
	delta := findEvent(t, events, "response.output_text.delta")
	if delta.Data["delta"] != "Hel" {
		t.Fatalf("delta = %v", delta.Data)
	}
	done := findEvent(t, events, "response.output_text.done")
	if done.Data["text"] != "Hello" {
		t.Fatalf("done text = %v", done.Data)
	}
	completed := findEvent(t, events, "response.completed")
	response, _ := completed.Data["response"].(map[string]any)
	if response["status"] != "completed" {
		t.Fatalf("status = %v", response["status"])
	}
	output, _ := response["output"].([]any)
	if len(output) != 1 {
		t.Fatalf("output = %v", output)
	}
	item, _ := output[0].(map[string]any)
	if item["type"] != "message" {
		t.Fatalf("item = %v", item)
	}
	content, _ := item["content"].([]any)
	part, _ := content[0].(map[string]any)
	if part["text"] != "Hello" {
		t.Fatalf("part = %v", part)
	}
	usage, _ := response["usage"].(map[string]any)
	if usage["input_tokens"] != float64(5) || usage["output_tokens"] != float64(2) {
		t.Fatalf("usage = %v", usage)
	}
}

const toolStream = `data: {"id":"chatcmpl-2","object":"chat.completion.chunk","created":11,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_9","type":"function","function":{"name":"shell","arguments":""}}]},"finish_reason":null}]}

data: {"id":"chatcmpl-2","object":"chat.completion.chunk","created":11,"model":"m","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"command\":"}}]},"finish_reason":null}]}

data: {"id":"chatcmpl-2","object":"chat.completion.chunk","created":11,"model":"m","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"[\"echo\"]}"}}]},"finish_reason":null}]}

data: {"id":"chatcmpl-2","object":"chat.completion.chunk","created":11,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}

data: [DONE]

`

func TestTranslateToolCallStream(t *testing.T) {
	var out bytes.Buffer
	if err := Translate(strings.NewReader(toolStream), &out, "m"); err != nil {
		t.Fatalf("Translate: %v", err)
	}
	events := parseEvents(t, out.String())
	names := eventNames(events)
	for _, want := range []string{
		"response.output_item.added",
		"response.function_call_arguments.delta",
		"response.function_call_arguments.done",
		"response.output_item.done",
		"response.completed",
	} {
		if !contains(names, want) {
			t.Fatalf("missing %s in %v", want, names)
		}
	}
	added := findEvent(t, events, "response.output_item.added")
	item, _ := added.Data["item"].(map[string]any)
	if item["type"] != "function_call" || item["call_id"] != "call_9" || item["name"] != "shell" {
		t.Fatalf("item = %v", item)
	}
	args := findEvent(t, events, "response.function_call_arguments.done")
	if args.Data["arguments"] != `{"command":["echo"]}` {
		t.Fatalf("arguments = %v", args.Data)
	}
	completed := findEvent(t, events, "response.completed")
	response, _ := completed.Data["response"].(map[string]any)
	output, _ := response["output"].([]any)
	if len(output) != 1 {
		t.Fatalf("output = %v", output)
	}
	call, _ := output[0].(map[string]any)
	if call["type"] != "function_call" || call["arguments"] != `{"command":["echo"]}` {
		t.Fatalf("call item = %v", call)
	}
}

func TestTranslateJSONBody(t *testing.T) {
	body := `{"id":"chatcmpl-3","object":"chat.completion","created":12,"model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"Hello"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}`
	var out bytes.Buffer
	if err := Translate(strings.NewReader(body), &out, "m"); err != nil {
		t.Fatalf("Translate: %v", err)
	}
	events := parseEvents(t, out.String())
	completed := findEvent(t, events, "response.completed")
	response, _ := completed.Data["response"].(map[string]any)
	output, _ := response["output"].([]any)
	if len(output) != 1 {
		t.Fatalf("output = %v", output)
	}
	item, _ := output[0].(map[string]any)
	content, _ := item["content"].([]any)
	part, _ := content[0].(map[string]any)
	if part["text"] != "Hello" {
		t.Fatalf("part = %v", part)
	}
}

func TestTranslateErrorPayload(t *testing.T) {
	body := `data: {"error":{"message":"boom","type":"server_error","code":"oops"}}

data: [DONE]

`
	var out bytes.Buffer
	if err := Translate(strings.NewReader(body), &out, "m"); err != nil {
		t.Fatalf("Translate: %v", err)
	}
	events := parseEvents(t, out.String())
	failed := findEvent(t, events, "response.failed")
	response, _ := failed.Data["response"].(map[string]any)
	if response["status"] != "failed" {
		t.Fatalf("status = %v", response["status"])
	}
	errObj, _ := response["error"].(map[string]any)
	if errObj["message"] != "boom" || errObj["code"] != "oops" {
		t.Fatalf("error = %v", errObj)
	}
}

func TestTranslateEmptyStream(t *testing.T) {
	var out bytes.Buffer
	err := Translate(strings.NewReader("data: [DONE]\n\n"), &out, "m")
	if err == nil {
		t.Fatal("expected error for empty stream")
	}
}

func TestTranslateIgnoresUnknownFrames(t *testing.T) {
	stream := ": keep-alive\n\nevent: ping\ndata: {\"id\":\"x\"}\n\n" + textStream
	var out bytes.Buffer
	if err := Translate(strings.NewReader(stream), &out, "m"); err != nil {
		t.Fatalf("Translate: %v", err)
	}
	events := parseEvents(t, out.String())
	if !contains(eventNames(events), "response.completed") {
		t.Fatalf("events = %v", eventNames(events))
	}
}

func contains(list []string, want string) bool {
	for _, item := range list {
		if item == want {
			return true
		}
	}
	return false
}

func TestRequestQualifiesDuplicateNamespaceToolNames(t *testing.T) {
	body := []byte(`{
		"model":"m",
		"tools":[
			{"type":"namespace","name":"a","tools":[{"type":"function","name":"shared","parameters":{}}]},
			{"type":"namespace","name":"b","tools":[{"type":"function","name":"shared","parameters":{}}]}
		]
	}`)
	out, err := Request(body)
	if err != nil {
		t.Fatalf("Request: %v", err)
	}
	var chat struct {
		Tools []struct {
			Function struct {
				Name string `json:"name"`
			} `json:"function"`
		} `json:"tools"`
	}
	if err := json.Unmarshal(out, &chat); err != nil {
		t.Fatalf("decode chat request: %v", err)
	}
	if len(chat.Tools) != 2 {
		t.Fatalf("tools = %+v", chat.Tools)
	}
	if chat.Tools[0].Function.Name != "shared" {
		t.Fatalf("first tool = %+v", chat.Tools[0])
	}
	if chat.Tools[1].Function.Name != "b__shared" {
		t.Fatalf("second tool = %+v", chat.Tools[1])
	}
}
