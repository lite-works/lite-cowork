package chatbridge

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// responsesRequest is the subset of the Responses API request body that has a
// meaningful Chat Completions counterpart.
type responsesRequest struct {
	Model             string            `json:"model"`
	Instructions      string            `json:"instructions"`
	Input             json.RawMessage   `json:"input"`
	Tools             []json.RawMessage `json:"tools"`
	ToolChoice        json.RawMessage   `json:"tool_choice"`
	ParallelToolCalls *bool             `json:"parallel_tool_calls"`
	MaxOutputTokens   *int              `json:"max_output_tokens"`
	Temperature       *float64          `json:"temperature"`
	TopP              *float64          `json:"top_p"`
	Stream            *bool             `json:"stream"`
	Reasoning         *reasoningSpec    `json:"reasoning"`
}

type reasoningSpec struct {
	Effort string `json:"effort"`
}

// chatRequest is the Chat Completions request body produced by Request.
type chatRequest struct {
	Model               string        `json:"model"`
	Messages            []chatMessage `json:"messages"`
	Tools               []chatTool    `json:"tools,omitempty"`
	ToolChoice          any           `json:"tool_choice,omitempty"`
	ParallelToolCalls   *bool         `json:"parallel_tool_calls,omitempty"`
	MaxCompletionTokens *int          `json:"max_completion_tokens,omitempty"`
	Temperature         *float64      `json:"temperature,omitempty"`
	TopP                *float64      `json:"top_p,omitempty"`
	Stream              bool          `json:"stream"`
	StreamOptions       *streamOption `json:"stream_options,omitempty"`
	ReasoningEffort     string        `json:"reasoning_effort,omitempty"`
}

type streamOption struct {
	IncludeUsage bool `json:"include_usage"`
}

type chatMessage struct {
	Role       string     `json:"role"`
	Content    any        `json:"content,omitempty"`
	Name       string     `json:"name,omitempty"`
	ToolCalls  []toolCall `json:"tool_calls,omitempty"`
	ToolCallID string     `json:"tool_call_id,omitempty"`
}

type toolCall struct {
	Index    *int             `json:"index,omitempty"`
	ID       string           `json:"id"`
	Type     string           `json:"type"`
	Function toolCallFunction `json:"function"`
}

type toolCallFunction struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type chatTool struct {
	Type     string       `json:"type"`
	Function chatToolFunc `json:"function"`
}

type chatToolFunc struct {
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	Parameters  json.RawMessage `json:"parameters,omitempty"`
	Strict      *bool           `json:"strict,omitempty"`
}

// Request converts a Responses API request body into a Chat Completions
// request body.
//
// The fields that only the responses protocol knows are dropped, because a
// chat completions destination does not understand them:
//
//   - store, include, previous_response_id, background, service_tier,
//     metadata, user, prompt_cache_key and text (the response format)
//   - the reasoning summary and the encrypted reasoning content; only the
//     reasoning effort survives, as reasoning_effort
//   - the input items that carry replayed state instead of conversation
//     content: reasoning, reasoning_summary, compaction, local_shell_call,
//     local_shell_call_output, computer_call, computer_call_output,
//     web_search_call, file_search_call and image_generation_call
//   - the built-in server tools, which have no chat counterpart
//   - the tool choice of the allowed tools, which keeps only its automatic
//     subset
//
// The fields are renamed where the chat protocol names them differently:
// max_output_tokens becomes max_completion_tokens, reasoning.effort becomes
// reasoning_effort and the content parts of a message become plain text or
// image parts.
//
// The conversion preserves the model name, the system instructions, the
// conversation items, function and custom tool declarations, the tool choice,
// the parallel tool calls, the output limit, the temperature, the top p and
// the stream choice. Streaming is enabled unless the caller explicitly asked
// for a non-streaming Responses request.
func Request(data []byte) ([]byte, error) {
	if len(data) == 0 {
		return nil, errors.New("chatbridge: empty request body")
	}
	var in responsesRequest
	if err := json.Unmarshal(data, &in); err != nil {
		return nil, fmt.Errorf("chatbridge: parse responses request: %w", err)
	}

	out := chatRequest{Model: in.Model}
	messages, err := convertInput(in.Input)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(in.Instructions) != "" {
		messages = append([]chatMessage{{Role: "system", Content: in.Instructions}}, messages...)
	}
	out.Messages = messages

	tools, err := convertTools(in.Tools)
	if err != nil {
		return nil, err
	}
	out.Tools = tools

	choice, err := convertToolChoice(in.ToolChoice)
	if err != nil {
		return nil, err
	}
	out.ToolChoice = choice

	out.ParallelToolCalls = in.ParallelToolCalls
	out.MaxCompletionTokens = in.MaxOutputTokens
	out.Temperature = in.Temperature
	out.TopP = in.TopP
	out.Stream = true
	if in.Stream != nil {
		out.Stream = *in.Stream
	}
	if out.Stream {
		out.StreamOptions = &streamOption{IncludeUsage: true}
	}
	if in.Reasoning != nil && in.Reasoning.Effort != "" {
		out.ReasoningEffort = in.Reasoning.Effort
	}

	encoded, err := json.Marshal(out)
	if err != nil {
		return nil, fmt.Errorf("chatbridge: encode chat request: %w", err)
	}
	return encoded, nil
}

// convertInput turns the Responses "input" field into Chat messages. The
// input may be a plain string, an array of items or absent.
func convertInput(raw json.RawMessage) ([]chatMessage, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return nil, nil
	}
	var text string
	if err := json.Unmarshal(raw, &text); err == nil {
		if text == "" {
			return nil, nil
		}
		return []chatMessage{{Role: "user", Content: text}}, nil
	}
	var items []json.RawMessage
	if err := json.Unmarshal(raw, &items); err != nil {
		return nil, fmt.Errorf("chatbridge: parse responses input: %w", err)
	}
	messages := make([]chatMessage, 0, len(items))
	for i, item := range items {
		converted, err := convertItem(item)
		if err != nil {
			return nil, fmt.Errorf("chatbridge: input item %d: %w", i, err)
		}
		messages = append(messages, converted...)
	}
	return messages, nil
}

// convertItem converts a single Responses input item into zero or more Chat
// messages.
func convertItem(item json.RawMessage) ([]chatMessage, error) {
	if len(item) == 0 {
		return nil, nil
	}
	var head struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(item, &head); err != nil {
		return nil, fmt.Errorf("parse item: %w", err)
	}
	switch head.Type {
	case "", "message":
		return convertMessageItem(item)
	case "function_call":
		return convertFunctionCall(item)
	case "function_call_output":
		return convertFunctionCallOutput(item)
	case "custom_tool_call":
		return convertCustomToolCall(item)
	case "custom_tool_call_output":
		return convertCustomToolCallOutput(item)
	case "reasoning", "reasoning_summary", "compaction", "local_shell_call",
		"local_shell_call_output", "computer_call", "computer_call_output",
		"web_search_call", "file_search_call", "image_generation_call":
		// These have no Chat Completions counterpart; they are replayed state,
		// not conversation content.
		return nil, nil
	default:
		return nil, nil
	}
}

func convertMessageItem(item json.RawMessage) ([]chatMessage, error) {
	var m struct {
		Role    string          `json:"role"`
		Content json.RawMessage `json:"content"`
	}
	if err := json.Unmarshal(item, &m); err != nil {
		return nil, fmt.Errorf("parse message: %w", err)
	}
	role := m.Role
	switch role {
	case "system", "developer":
		role = "system"
	case "user", "assistant", "tool":
	default:
		if role == "" {
			role = "user"
		}
	}
	content, err := convertContent(m.Content)
	if err != nil {
		return nil, err
	}
	return []chatMessage{{Role: role, Content: content}}, nil
}

func convertFunctionCall(item json.RawMessage) ([]chatMessage, error) {
	var c struct {
		CallID    string `json:"call_id"`
		ID        string `json:"id"`
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	}
	if err := json.Unmarshal(item, &c); err != nil {
		return nil, fmt.Errorf("parse function call: %w", err)
	}
	id := c.CallID
	if id == "" {
		id = c.ID
	}
	arguments := c.Arguments
	if arguments == "" {
		arguments = "{}"
	}
	return []chatMessage{{
		Role:      "assistant",
		ToolCalls: []toolCall{{ID: id, Type: "function", Function: toolCallFunction{Name: c.Name, Arguments: arguments}}},
	}}, nil
}

func convertFunctionCallOutput(item json.RawMessage) ([]chatMessage, error) {
	var o struct {
		CallID string `json:"call_id"`
		ID     string `json:"id"`
		Output string `json:"output"`
	}
	if err := json.Unmarshal(item, &o); err != nil {
		return nil, fmt.Errorf("parse function call output: %w", err)
	}
	id := o.CallID
	if id == "" {
		id = o.ID
	}
	return []chatMessage{{Role: "tool", ToolCallID: id, Content: o.Output}}, nil
}

func convertCustomToolCall(item json.RawMessage) ([]chatMessage, error) {
	var c struct {
		CallID string `json:"call_id"`
		ID     string `json:"id"`
		Name   string `json:"name"`
		Input  string `json:"input"`
	}
	if err := json.Unmarshal(item, &c); err != nil {
		return nil, fmt.Errorf("parse custom tool call: %w", err)
	}
	id := c.CallID
	if id == "" {
		id = c.ID
	}
	arguments, err := json.Marshal(map[string]string{"input": c.Input})
	if err != nil {
		return nil, fmt.Errorf("chatbridge: encode custom tool call: %w", err)
	}
	return []chatMessage{{
		Role:      "assistant",
		ToolCalls: []toolCall{{ID: id, Type: "function", Function: toolCallFunction{Name: c.Name, Arguments: string(arguments)}}},
	}}, nil
}

func convertCustomToolCallOutput(item json.RawMessage) ([]chatMessage, error) {
	var o struct {
		CallID string `json:"call_id"`
		ID     string `json:"id"`
		Output string `json:"output"`
	}
	if err := json.Unmarshal(item, &o); err != nil {
		return nil, fmt.Errorf("parse custom tool call output: %w", err)
	}
	id := o.CallID
	if id == "" {
		id = o.ID
	}
	return []chatMessage{{Role: "tool", ToolCallID: id, Content: o.Output}}, nil
}

// chatContentPart is one element of a multi-part Chat message.
type chatContentPart struct {
	Type     string        `json:"type"`
	Text     string        `json:"text,omitempty"`
	ImageURL *chatImageURL `json:"image_url,omitempty"`
}

type chatImageURL struct {
	URL string `json:"url"`
}

// convertContent maps Responses content (string or array of parts) onto Chat
// content. Plain text is collapsed into a single string so that providers
// receive the simplest possible payload.
func convertContent(raw json.RawMessage) (any, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return nil, nil
	}
	var text string
	if err := json.Unmarshal(raw, &text); err == nil {
		return text, nil
	}
	var parts []json.RawMessage
	if err := json.Unmarshal(raw, &parts); err != nil {
		return nil, fmt.Errorf("chatbridge: parse content: %w", err)
	}
	var out []chatContentPart
	var texts []string
	for _, p := range parts {
		var part struct {
			Type     string          `json:"type"`
			Text     string          `json:"text"`
			ImageURL json.RawMessage `json:"image_url"`
		}
		if err := json.Unmarshal(p, &part); err != nil {
			return nil, fmt.Errorf("chatbridge: parse content part: %w", err)
		}
		switch part.Type {
		case "input_text", "output_text", "text", "summary_text", "refusal":
			if part.Text != "" {
				texts = append(texts, part.Text)
			}
		case "input_image", "image_url":
			url := imageURL(part.ImageURL)
			if url != "" {
				out = append(out, chatContentPart{Type: "image_url", ImageURL: &chatImageURL{URL: url}})
			}
		default:
			if part.Text != "" {
				texts = append(texts, part.Text)
			}
		}
	}
	if len(out) == 0 {
		if len(texts) == 0 {
			return nil, nil
		}
		return strings.Join(texts, "\n"), nil
	}
	if len(texts) > 0 {
		out = append([]chatContentPart{{Type: "text", Text: strings.Join(texts, "\n")}}, out...)
	}
	return out, nil
}

// imageURL accepts both the string and the object form of image_url.
func imageURL(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return s
	}
	var obj struct {
		URL string `json:"url"`
	}
	if err := json.Unmarshal(raw, &obj); err == nil {
		return obj.URL
	}
	return ""
}

// convertTools maps Responses tool declarations onto Chat function tools.
// Custom tools become functions with a single "input" string parameter and
// namespace tools are flattened into "namespace__tool" functions.
func convertTools(raw []json.RawMessage) ([]chatTool, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var tools []chatTool
	taken := map[string]bool{}
	for i, item := range raw {
		var decl struct {
			Type        string            `json:"type"`
			Name        string            `json:"name"`
			Description string            `json:"description"`
			Parameters  json.RawMessage   `json:"parameters"`
			Strict      *bool             `json:"strict"`
			Format      json.RawMessage   `json:"format"`
			Tools       []json.RawMessage `json:"tools"`
		}
		if err := json.Unmarshal(item, &decl); err != nil {
			return nil, fmt.Errorf("chatbridge: parse tool %d: %w", i, err)
		}
		switch decl.Type {
		case "function", "":
			if decl.Name == "" {
				continue
			}
			taken[decl.Name] = true
			tools = append(tools, chatTool{Type: "function", Function: chatToolFunc{
				Name:        decl.Name,
				Description: decl.Description,
				Parameters:  decl.Parameters,
				Strict:      decl.Strict,
			}})
		case "custom":
			if decl.Name == "" {
				continue
			}
			tools = append(tools, chatTool{Type: "function", Function: chatToolFunc{
				Name:        decl.Name,
				Description: decl.Description,
				Parameters:  customToolParameters(),
			}})
		case "namespace":
			// Codex groups related tools in a namespace and addresses the
			// inner tools by their own name, so the inner names are kept
			// verbatim. A prefix is only added when two namespaces would
			// expose the same name to the upstream provider.
			for _, inner := range decl.Tools {
				var innerDecl struct {
					Type        string          `json:"type"`
					Name        string          `json:"name"`
					Description string          `json:"description"`
					Parameters  json.RawMessage `json:"parameters"`
					Strict      *bool           `json:"strict"`
				}
				if err := json.Unmarshal(inner, &innerDecl); err != nil {
					return nil, fmt.Errorf("chatbridge: parse namespaced tool: %w", err)
				}
				if innerDecl.Name == "" {
					continue
				}
				name := innerDecl.Name
				if taken[name] {
					name = decl.Name + "__" + innerDecl.Name
				}
				params := innerDecl.Parameters
				if innerDecl.Type == "custom" {
					params = customToolParameters()
				}
				taken[name] = true
				tools = append(tools, chatTool{Type: "function", Function: chatToolFunc{
					Name:        name,
					Description: innerDecl.Description,
					Parameters:  params,
					Strict:      innerDecl.Strict,
				}})
			}
		default:
			// Built-in server tools (web_search, computer_use, ...) have no
			// Chat Completions counterpart and are dropped.
			continue
		}
	}
	return tools, nil
}

// customToolParameters is the parameter schema used for Responses custom
// tools, which carry a single free-form text input.
func customToolParameters() json.RawMessage {
	return json.RawMessage(`{"type":"object","properties":{"input":{"type":"string"}},"required":["input"]}`)
}

// convertToolChoice maps a Responses tool choice onto its Chat equivalent.
func convertToolChoice(raw json.RawMessage) (any, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return nil, nil
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		switch s {
		case "auto", "none", "required":
			return s, nil
		default:
			return nil, nil
		}
	}
	var obj struct {
		Type string `json:"type"`
		Name string `json:"name"`
	}
	if err := json.Unmarshal(raw, &obj); err != nil {
		return nil, fmt.Errorf("chatbridge: parse tool choice: %w", err)
	}
	switch obj.Type {
	case "function":
		if obj.Name == "" {
			return nil, nil
		}
		return map[string]any{"type": "function", "function": map[string]string{"name": obj.Name}}, nil
	case "allowed_tools":
		// Only the "auto" subset is representable in Chat Completions.
		return "auto", nil
	default:
		return nil, nil
	}
}
