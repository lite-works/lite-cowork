package agent

import (
	"strings"
	"testing"
)

func TestClaudeStreaming(t *testing.T) {
	var text, tools strings.Builder
	s := Stream{Emit: func(kind, v string) {
		if kind == "tool" {
			tools.WriteString(v)
		} else {
			text.WriteString(v)
		}
	}}
	for _, v := range []string{
		`{"type":"stream_event","event":{"content_block":{"name":"Bash"}}}`,
		`{"type":"stream_event","event":{"delta":{"text":"A"}}}`,
		`{"type":"user","message":{"content":[{"type":"tool_result","content":"OK"}]}}`,
		`{"type":"stream_event","event":{"delta":{"text":"B"}}}`,
		`{"type":"result","result":"AB"}`,
	} {
		s.Line(v)
	}
	if !s.Complete || s.Failed != "" || text.String() != "AB" || tools.String() != "BashOK" {
		t.Fatal(s, text.String(), tools.String())
	}
}
func TestCodexActivityAndResult(t *testing.T) {
	var events []string
	s := Stream{Emit: func(kind, v string) { events = append(events, kind+" "+v) }}
	s.Line(`{"type":"item.started","item":{"type":"command_execution","command":"python3 report.py"}}`)
	s.Line(`{"type":"item.completed","item":{"type":"command_execution","status":"completed","aggregated_output":"OK"}}`)
	s.Line(`{"type":"item.completed","item":{"type":"agent_message","text":"30"}}`)
	s.Line(`{"type":"turn.completed"}`)
	if len(events) != 3 || !strings.Contains(events[1], "OK") || events[2] != "text 30\n" || !s.Complete {
		t.Fatal(s, events)
	}
}
func TestTerminalError(t *testing.T) {
	for _, row := range []string{`{"type":"result","is_error":true,"result":"failure"}`, `{"type":"turn.failed","error":{"message":"failure"}}`} {
		s := Stream{Emit: func(string, string) { t.Fatal("unexpected event") }}
		s.Line(row)
		if s.Failed != "failure" {
			t.Fatalf("lost failure: %s", row)
		}
	}
}
