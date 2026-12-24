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
	claude := Stream{Emit: func(string, string) { t.Fatal("unexpected event") }}
	claude.Line(`{"type":"result","is_error":true,"result":"failure"}`)
	if claude.Failed != "Claude Code reported a failure" {
		t.Fatalf("Claude failure was not normalized: %q", claude.Failed)
	}
	codex := Stream{Emit: func(string, string) { t.Fatal("unexpected event") }}
	codex.Line(`{"type":"turn.failed","error":{"message":"failure"}}`)
	if codex.Failed != "failure" {
		t.Fatalf("lost Codex failure: %q", codex.Failed)
	}
}

func TestClaudeMaxTurnsFailureIsClassifiedAndSanitized(t *testing.T) {
	s := Stream{Emit: func(string, string) { t.Fatal("unexpected event") }}
	s.Line(`{"type":"result","is_error":true,"subtype":"error_max_turns","num_turns":15,"errors":["Reached maximum number of turns (14); request secret must not be stored"],"result":"request secret must not be stored"}`)
	if !s.Complete || s.Failed != "Claude Code reached its configured turn limit after 15 turns" {
		t.Fatalf("unexpected max-turn result: complete=%v failed=%q", s.Complete, s.Failed)
	}
	if strings.Contains(s.Failed, "secret") || strings.Contains(s.Failed, "14") {
		t.Fatalf("unsafe details leaked: %q", s.Failed)
	}
}

func TestClaudeUnknownFailureIsGeneric(t *testing.T) {
	s := Stream{Emit: func(string, string) { t.Fatal("unexpected event") }}
	s.Line(`{"type":"result","is_error":true,"subtype":"unknown_private_subtype","result":"private provider details"}`)
	if s.Failed != "Claude Code reported a failure" || strings.Contains(s.Failed, "private") {
		t.Fatalf("unknown failure was not safely normalized: %q", s.Failed)
	}
}
