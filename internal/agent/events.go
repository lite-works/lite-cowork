package agent

import (
	"encoding/json"
	"fmt"
	"strings"
)

type Stream struct {
	Emit     func(string, string)
	Failed   string
	partial  bool
	Complete bool
}

func (s *Stream) Line(line string) {
	var e struct {
		Type            string
		IsError         bool   `json:"is_error"`
		Subtype         string `json:"subtype"`
		NumTurns        int    `json:"num_turns"`
		Result, Message json.RawMessage
		Item            struct {
			Type, Text, Command, Status, AggregatedOutput string
			Output                                        string `json:"aggregated_output"`
			Changes                                       []struct{ Path string }
		}
		Event struct {
			Type  string
			Delta struct{ Text string }
			Block struct{ Name string } `json:"content_block"`
		}
		Error struct{ Message string }
	}
	if json.Unmarshal([]byte(line), &e) != nil {
		return
	}
	str := func(v json.RawMessage) string { var text string; json.Unmarshal(v, &text); return text }
	switch e.Type {
	case "stream_event":
		if e.Event.Delta.Text != "" {
			s.partial = true
			s.Emit("text", e.Event.Delta.Text)
		}
		if e.Event.Block.Name != "" {
			s.Emit("tool", e.Event.Block.Name)
		}
	case "user":
		var msg struct {
			Content []struct {
				Type    string
				Content json.RawMessage
			}
		}
		if json.Unmarshal(e.Message, &msg) == nil {
			for _, v := range msg.Content {
				if v.Type == "tool_result" {
					if t := str(v.Content); t != "" {
						s.Emit("tool", limit(t))
					}
				}
			}
		}
	case "result":
		s.Complete = true
		if e.IsError {
			s.Failed = safeClaudeFailure(e.Subtype, e.NumTurns)
		} else if !s.partial {
			s.Emit("text", str(e.Result))
		}
	case "item.started":
		if e.Item.Command != "" {
			s.Emit("tool", limit(e.Item.Command))
		}
	case "item.completed":
		switch e.Item.Type {
		case "agent_message":
			s.Emit("text", e.Item.Text+"\n")
		case "command_execution":
			s.Emit("tool", limit(fmt.Sprintf("%s · %s", e.Item.Status, e.Item.Output)))
		case "file_change":
			for _, f := range e.Item.Changes {
				s.Emit("tool", f.Path)
			}
		}
	case "turn.completed":
		s.Complete = true
		s.Failed = ""
	case "turn.failed":
		s.Failed = limit(e.Error.Message)
	case "error":
		s.Failed = limit(str(e.Message))
	}
}

// safeClaudeFailure exposes only a small set of non-sensitive failure classes.
// CLI result text can include request content or provider details, so it is
// deliberately not persisted as a task error.
func safeClaudeFailure(subtype string, numTurns int) string {
	switch subtype {
	case "error_max_turns":
		if numTurns > 0 && numTurns <= 1000 {
			return fmt.Sprintf("Claude Code reached its configured turn limit after %d turns", numTurns)
		}
		return "Claude Code reached its configured turn limit"
	case "error_api_error":
		return "Claude Code received a model service error"
	case "error_during_execution":
		return "Claude Code stopped after an execution error"
	case "error_tool_use":
		return "Claude Code stopped after a tool error"
	case "error_input":
		return "Claude Code rejected the request"
	case "error_interrupt":
		return "Claude Code task was interrupted"
	default:
		return "Claude Code reported a failure"
	}
}

func limit(t string) string {
	t = strings.TrimSpace(t)
	if len(t) > 1800 {
		return t[:1800] + "…"
	}
	return t
}
