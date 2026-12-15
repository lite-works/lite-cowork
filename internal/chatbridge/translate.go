package chatbridge

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sort"
	"strconv"
	"strings"
	"time"
)

// chatChunk is one Chat Completions stream chunk.
type chatChunk struct {
	ID      string       `json:"id"`
	Object  string       `json:"object"`
	Created int64        `json:"created"`
	Model   string       `json:"model"`
	Choices []chatChoice `json:"choices"`
	Usage   *chatUsage   `json:"usage"`
	Error   *chatError   `json:"error"`
}

type chatChoice struct {
	Index        int        `json:"index"`
	Delta        chatDelta  `json:"delta"`
	Message      *chatDelta `json:"message"`
	FinishReason *string    `json:"finish_reason"`
}

type chatDelta struct {
	Role      string     `json:"role"`
	Content   string     `json:"content"`
	Reasoning string     `json:"reasoning_content"`
	ToolCalls []toolCall `json:"tool_calls"`
}

type chatUsage struct {
	PromptTokens     int `json:"prompt_tokens"`
	CompletionTokens int `json:"completion_tokens"`
	TotalTokens      int `json:"total_tokens"`
}

type chatError struct {
	Message string `json:"message"`
	Type    string `json:"type"`
	Code    string `json:"code"`
}

// toolState tracks a streamed tool call.
type toolState struct {
	chatIndex        int
	outputIndexValue int
	itemID           string
	callID           string
	name             string
	args             strings.Builder
	open             bool
	done             bool
}

// translator converts a Chat Completions stream into Responses API events.
type translator struct {
	w     io.Writer
	model string

	respID    string
	createdAt int64
	started   bool
	finished  bool

	nextIndex int

	messageID    string
	messageIndex int
	messageOpen  bool
	messageDone  bool
	text         strings.Builder

	tools     []*toolState
	toolIndex map[int]*toolState

	usage *chatUsage
}

// Translate converts a Chat Completions response into the Responses API event
// stream that the Codex client consumes.
//
// The input may be either an SSE stream ("data: {...}" frames) or a single
// Chat Completions JSON body. The output is always an SSE stream of Responses
// API events, so the Codex client sees a consistent protocol regardless of
// what the upstream provider produced.
func Translate(input io.Reader, output io.Writer, model string) error {
	if input == nil || output == nil {
		return errors.New("chatbridge: nil input or output")
	}
	br := bufio.NewReader(input)
	t := &translator{w: output, model: model, toolIndex: map[int]*toolState{}, messageIndex: -1}

	if isJSONStream(br) {
		return t.translateJSON(br)
	}
	return t.translateSSE(br)
}

// isJSONStream reports whether the stream starts with a JSON object rather
// than an SSE frame.
func isJSONStream(br *bufio.Reader) bool {
	head, _ := br.Peek(16)
	for _, c := range head {
		switch c {
		case ' ', '\t', '\r', '\n':
			continue
		default:
			return c == '{'
		}
	}
	return false
}

// translateJSON handles a non-streaming Chat Completions body.
func (t *translator) translateJSON(br *bufio.Reader) error {
	body, err := io.ReadAll(br)
	if err != nil {
		return fmt.Errorf("chatbridge: read chat response: %w", err)
	}
	var completion struct {
		ID      string       `json:"id"`
		Created int64        `json:"created"`
		Model   string       `json:"model"`
		Choices []chatChoice `json:"choices"`
		Usage   *chatUsage   `json:"usage"`
		Error   *chatError   `json:"error"`
	}
	if err := json.Unmarshal(body, &completion); err != nil {
		return fmt.Errorf("chatbridge: parse chat response: %w", err)
	}
	if completion.Error != nil {
		return t.emitError(completion.Error)
	}
	if t.model == "" {
		t.model = completion.Model
	}
	chunk := &chatChunk{ID: completion.ID, Created: completion.Created, Model: completion.Model, Usage: completion.Usage}
	for _, choice := range completion.Choices {
		if choice.Index != 0 {
			continue
		}
		delta := choice.Delta
		if choice.Message != nil {
			delta = *choice.Message
		}
		chunk.Choices = append(chunk.Choices, chatChoice{Index: 0, Delta: delta, FinishReason: choice.FinishReason})
		break
	}
	if err := t.handleChunk(chunk); err != nil {
		return err
	}
	return t.finish()
}

// translateSSE handles a Chat Completions SSE stream.
func (t *translator) translateSSE(br *bufio.Reader) error {
	for {
		line, err := br.ReadString('\n')
		trimmed := strings.TrimRight(line, "\r\n")
		if trimmed != "" {
			if strings.HasPrefix(trimmed, "data:") {
				payload := strings.TrimSpace(strings.TrimPrefix(trimmed, "data:"))
				if payload != "" && payload != "[DONE]" {
					var chunk chatChunk
					if jsonErr := json.Unmarshal([]byte(payload), &chunk); jsonErr != nil {
						return fmt.Errorf("chatbridge: parse chat chunk: %w", jsonErr)
					}
					if handleErr := t.handleChunk(&chunk); handleErr != nil {
						return handleErr
					}
				} else if payload == "[DONE]" {
					break
				}
			}
			// "event:", "id:" and "retry:" frames carry no information for the
			// Responses protocol and are ignored.
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return fmt.Errorf("chatbridge: read chat stream: %w", err)
		}
	}
	if !t.started {
		return ErrEmptyStream
	}
	return t.finish()
}

// handleChunk consumes one Chat Completions chunk.
func (t *translator) handleChunk(chunk *chatChunk) error {
	if chunk.Error != nil {
		return t.emitError(chunk.Error)
	}
	if !t.started {
		t.started = true
		t.respID = responseID(chunk.ID)
		t.createdAt = chunk.Created
		if t.createdAt == 0 {
			t.createdAt = time.Now().Unix()
		}
		if t.model == "" {
			t.model = chunk.Model
		}
		if err := t.emit("response.created", map[string]any{
			"response": t.responseObject("in_progress"),
		}); err != nil {
			return err
		}
		if err := t.emit("response.in_progress", map[string]any{
			"response": t.responseObject("in_progress"),
		}); err != nil {
			return err
		}
	}
	if chunk.Usage != nil {
		t.usage = chunk.Usage
	}
	for _, choice := range chunk.Choices {
		if choice.Index != 0 {
			continue
		}
		if choice.Delta.Content != "" {
			if err := t.appendText(choice.Delta.Content); err != nil {
				return err
			}
		}
		for _, call := range choice.Delta.ToolCalls {
			if err := t.appendToolCall(call); err != nil {
				return err
			}
		}
	}
	return nil
}

// appendText emits the Responses events for a text delta.
func (t *translator) appendText(text string) error {
	if !t.messageOpen {
		t.messageID = "msg_" + t.respID + "_" + strconv.Itoa(t.nextIndex)
		t.messageIndex = t.nextIndex
		t.nextIndex++
		t.messageOpen = true
		if err := t.emit("response.output_item.added", map[string]any{
			"output_index": t.indexOfMessage(),
			"item": map[string]any{
				"id":      t.messageID,
				"type":    "message",
				"status":  "in_progress",
				"role":    "assistant",
				"content": []any{},
			},
		}); err != nil {
			return err
		}
		if err := t.emit("response.content_part.added", map[string]any{
			"item_id":       t.messageID,
			"output_index":  t.indexOfMessage(),
			"content_index": 0,
			"part": map[string]any{
				"type":        "output_text",
				"text":        "",
				"annotations": []any{},
			},
		}); err != nil {
			return err
		}
	}
	t.text.WriteString(text)
	return t.emit("response.output_text.delta", map[string]any{
		"item_id":       t.messageID,
		"output_index":  t.indexOfMessage(),
		"content_index": 0,
		"delta":         text,
	})
}

// appendToolCall emits the Responses events for a streamed tool call.
func (t *translator) appendToolCall(call toolCall) error {
	index := 0
	if call.Index != nil {
		index = *call.Index
	}
	state, ok := t.toolIndex[index]
	if !ok {
		state = &toolState{chatIndex: index}
		if call.ID != "" {
			state.callID = call.ID
		}
		state.name = call.Function.Name
		base := strings.ReplaceAll(state.callID, "-", "_")
		if base == "" {
			base = fmt.Sprintf("%s_%d", t.respID, index)
		}
		state.itemID = "fc_" + base + "_" + strconv.Itoa(t.nextIndex)
		state.outputIndexValue = t.nextIndex
		t.nextIndex++
		t.toolIndex[index] = state
		t.tools = append(t.tools, state)
	}
	if call.ID != "" && state.callID == "" {
		state.callID = call.ID
	}
	if call.Function.Name != "" && state.name == "" {
		state.name = call.Function.Name
	}
	if call.Function.Arguments != "" {
		state.args.WriteString(call.Function.Arguments)
	}
	if !state.open {
		state.open = true
		return t.emit("response.output_item.added", map[string]any{
			"output_index": state.outputIndex(),
			"item": map[string]any{
				"id":        state.itemID,
				"type":      "function_call",
				"status":    "in_progress",
				"call_id":   state.callID,
				"name":      state.name,
				"arguments": "",
			},
		})
	}
	if call.Function.Arguments == "" {
		return nil
	}
	return t.emit("response.function_call_arguments.delta", map[string]any{
		"item_id":      state.itemID,
		"output_index": state.outputIndex(),
		"delta":        call.Function.Arguments,
	})
}

// finish closes every open item and emits the terminal response.completed
// event.
func (t *translator) finish() error {
	if t.finished {
		return nil
	}
	t.finished = true
	if t.messageOpen && !t.messageDone {
		t.messageDone = true
		text := t.text.String()
		if err := t.emit("response.output_text.done", map[string]any{
			"item_id":       t.messageID,
			"output_index":  t.indexOfMessage(),
			"content_index": 0,
			"text":          text,
		}); err != nil {
			return err
		}
		if err := t.emit("response.content_part.done", map[string]any{
			"item_id":       t.messageID,
			"output_index":  t.indexOfMessage(),
			"content_index": 0,
			"part": map[string]any{
				"type":        "output_text",
				"text":        text,
				"annotations": []any{},
			},
		}); err != nil {
			return err
		}
		if err := t.emit("response.output_item.done", map[string]any{
			"output_index": t.indexOfMessage(),
			"item": map[string]any{
				"id":      t.messageID,
				"type":    "message",
				"status":  "completed",
				"role":    "assistant",
				"content": []any{map[string]any{"type": "output_text", "text": text, "annotations": []any{}}},
			},
		}); err != nil {
			return err
		}
	}
	for _, state := range t.tools {
		if state.done {
			continue
		}
		state.done = true
		arguments := state.args.String()
		if arguments == "" {
			arguments = "{}"
		}
		if err := t.emit("response.function_call_arguments.done", map[string]any{
			"item_id":      state.itemID,
			"output_index": state.outputIndex(),
			"arguments":    arguments,
		}); err != nil {
			return err
		}
		if err := t.emit("response.output_item.done", map[string]any{
			"output_index": state.outputIndex(),
			"item": map[string]any{
				"id":        state.itemID,
				"type":      "function_call",
				"status":    "completed",
				"call_id":   state.callID,
				"name":      state.name,
				"arguments": arguments,
			},
		}); err != nil {
			return err
		}
	}
	return t.emit("response.completed", map[string]any{
		"response": t.responseObject("completed"),
	})
}

// emitError reports an upstream failure through the Responses protocol.
func (t *translator) emitError(e *chatError) error {
	code := e.Code
	if code == "" {
		code = e.Type
	}
	if code == "" {
		code = "upstream_error"
	}
	message := e.Message
	if message == "" {
		message = "chat upstream error"
	}
	t.started = true
	t.finished = true
	return t.emit("response.failed", map[string]any{
		"response": map[string]any{
			"id":     t.responseID(),
			"object": "response",
			"status": "failed",
			"model":  t.model,
			"error": map[string]any{
				"code":    code,
				"message": message,
			},
		},
	})
}

// emit writes one Responses API event.
func (t *translator) emit(event string, payload map[string]any) error {
	payload["type"] = event
	encoded, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("chatbridge: encode %s: %w", event, err)
	}
	if _, err := fmt.Fprintf(t.w, "event: %s\ndata: %s\n\n", event, encoded); err != nil {
		return fmt.Errorf("chatbridge: write %s: %w", event, err)
	}
	return nil
}

// responseObject renders the response envelope used by the terminal and
// lifecycle events.
func (t *translator) responseObject(status string) map[string]any {
	response := map[string]any{
		"id":         t.responseID(),
		"object":     "response",
		"created_at": t.createdAt,
		"status":     status,
		"model":      t.model,
		"output":     t.outputItems(status),
	}
	if t.usage != nil {
		response["usage"] = map[string]any{
			"input_tokens":  t.usage.PromptTokens,
			"output_tokens": t.usage.CompletionTokens,
			"total_tokens":  t.usage.TotalTokens,
		}
	}
	return response
}

// outputItems renders the finished output items of the response.
func (t *translator) outputItems(status string) []any {
	items := make([]any, 0, len(t.tools)+1)
	type ordered struct {
		index int
		item  any
	}
	var list []ordered
	if t.messageOpen {
		text := t.text.String()
		list = append(list, ordered{t.indexOfMessage(), map[string]any{
			"id":     t.messageID,
			"type":   "message",
			"status": itemStatus(status),
			"role":   "assistant",
			"content": []any{
				map[string]any{"type": "output_text", "text": text, "annotations": []any{}},
			},
		}})
	}
	for _, state := range t.tools {
		arguments := state.args.String()
		if arguments == "" {
			arguments = "{}"
		}
		list = append(list, ordered{state.outputIndexValue, map[string]any{
			"id":        state.itemID,
			"type":      "function_call",
			"status":    itemStatus(status),
			"call_id":   state.callID,
			"name":      state.name,
			"arguments": arguments,
		}})
	}
	sort.SliceStable(list, func(i, j int) bool { return list[i].index < list[j].index })
	for _, o := range list {
		items = append(items, o.item)
	}
	return items
}

func itemStatus(status string) string {
	if status == "completed" {
		return "completed"
	}
	return "in_progress"
}

func (t *translator) responseID() string {
	if t.respID == "" {
		t.respID = "resp_local"
	}
	return t.respID
}

// indexOfMessage returns the output index of the assistant message item.
func (t *translator) indexOfMessage() int {
	if t.messageIndex < 0 {
		return 0
	}
	return t.messageIndex
}

// outputIndex returns the output index of a tool call item.
func (s *toolState) outputIndex() int {
	return s.outputIndexValue
}

// responseID derives a Responses identifier from a Chat Completions id.
func responseID(chatID string) string {
	if chatID == "" {
		return "resp_local"
	}
	return "resp_" + strings.ReplaceAll(chatID, "-", "_")
}
