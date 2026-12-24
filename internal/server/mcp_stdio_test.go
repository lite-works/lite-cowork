package server

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

func TestServeMCPStdioManifestToolsAndRejectUndeclared(t *testing.T) {
	input := `{"jsonrpc":"2.0","method":"notifications/initialized"}` + "\n" + `{"jsonrpc":"2.0","method":"tools/call","params":{"name":"orders_read","arguments":{"query":"no-id"}}}` + "\n" + `{"jsonrpc":"2.0","id":1,"method":"tools/list"}` + "\n" + `{"jsonrpc":"2.0","id":1,"method":"initialize"}` + "\n" + `{"jsonrpc":"2.0","id":2,"method":"tools/list"}` + "\n" + `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"orders_read","arguments":{"query":"today"}}}` + "\n" + `{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"orders_write","arguments":{}}}` + "\n"
	var out bytes.Buffer
	calls := 0
	err := ServeMCPStdio(strings.NewReader(input), &out, "ordering", []MCPTool{{Name: "orders_read", Description: "Read orders", InputSchema: json.RawMessage(`{"type":"object"}`)}}, func(name string, args json.RawMessage) (any, error) { calls++; return map[string]any{"match": 1}, nil })
	if err != nil {
		t.Fatal(err)
	}
	if calls != 1 {
		t.Fatalf("read callback count %d", calls)
	}
	for _, want := range []string{`"protocolVersion":"2024-11-05"`, `"orders_read"`, `\"match\":1`, `tool is not declared by the app`} {
		if !strings.Contains(out.String(), want) {
			t.Fatalf("missing %s in %s", want, out.String())
		}
	}
}

func TestMCPStdioStrictSchemaPingAndParseErrors(t *testing.T) {
	input := `not-json` + "\n" + `{"jsonrpc":"2.0","id":1,"method":"ping"}` + "\n" + `{"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}` + "\n" + `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"edit","arguments":{"mode":"safe","options":{"enabled":true}}}}` + "\n" + `{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"edit","arguments":{"mode":"bad","options":{"enabled":true}}}}` + "\n" + `{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"edit","arguments":{"mode":"safe","options":{"enabled":"yes"}}}}` + "\n" + `{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"edit","arguments":{"mode":"safe","options":{"enabled":true,"extra":1}}}}` + "\n"
	tool := MCPTool{Name: "edit", InputSchema: json.RawMessage(`{"type":"object","properties":{"mode":{"type":"string","enum":["safe","fast"]},"options":{"type":"object","properties":{"enabled":{"type":"boolean"}},"required":["enabled"],"additionalProperties":false}},"required":["mode","options"],"additionalProperties":false}`)}
	var out bytes.Buffer
	calls := 0
	if err := ServeMCPStdio(strings.NewReader(input), &out, "news", []MCPTool{tool}, func(string, json.RawMessage) (any, error) { calls++; return map[string]bool{"ok": true}, nil }); err != nil {
		t.Fatal(err)
	}
	if calls != 1 {
		t.Fatalf("invalid arguments invoked callback: %d", calls)
	}
	var replies []map[string]json.RawMessage
	for _, line := range strings.Split(strings.TrimSpace(out.String()), "\n") {
		var reply map[string]json.RawMessage
		if err := json.Unmarshal([]byte(line), &reply); err != nil {
			t.Fatal(err)
		}
		replies = append(replies, reply)
	}
	if len(replies) != 7 {
		t.Fatalf("got %d replies: %s", len(replies), out.String())
	}
	for _, index := range []int{4, 5, 6} {
		var id int
		_ = json.Unmarshal(replies[index]["id"], &id)
		var rpcErr struct {
			Code int `json:"code"`
		}
		_ = json.Unmarshal(replies[index]["error"], &rpcErr)
		if id != index || rpcErr.Code != -32602 {
			t.Fatalf("reply %d: id=%d error=%d", index, id, rpcErr.Code)
		}
	}
	if !strings.Contains(out.String(), `"code":-32700`) || !strings.Contains(out.String(), `"protocolVersion":"2024-11-05"`) {
		t.Fatalf("missing parse error/init reply: %s", out.String())
	}
}

func TestMCPToolsListIncludesExplicitWriteMetadata(t *testing.T) {
	input := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}` + "\n" + `{"jsonrpc":"2.0","id":2,"method":"tools/list"}` + "\n"
	var out bytes.Buffer
	tool := MCPTool{Name: "create_draft", ReadOnly: false, Risk: "write", InputSchema: json.RawMessage(`{"type":"object"}`)}
	if err := ServeMCPStdio(strings.NewReader(input), &out, "news", []MCPTool{tool}, func(string, json.RawMessage) (any, error) { return nil, nil }); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), `"readOnly":false`) || !strings.Contains(out.String(), `"risk":"write"`) {
		t.Fatalf("tools/list omitted explicit write metadata: %s", out.String())
	}
}

func TestMCPStdioElicitationFormCorrelationAndConcurrentPing(t *testing.T) {
	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{"elicitation":{}}}}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"write","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":77,"method":"ping"}`,
		`{"jsonrpc":"2.0","id":"unrelated","result":{"action":"accept","content":{"confirm":true}}}`,
		`{"jsonrpc":"2.0","id":"lite-elicitation-1","result":{"action":"accept","content":{"confirm":true}}}`,
	}, "\n") + "\n"
	tool := MCPTool{Name: "write", InputSchema: json.RawMessage(`{"type":"object","properties":{},"additionalProperties":false}`)}
	var out bytes.Buffer
	called, approved := 0, false
	err := ServeMCPStdioWithConfirm(strings.NewReader(input), &out, "news", []MCPTool{tool}, func(name string, _ json.RawMessage, confirm MCPConfirm) (any, error) {
		called++
		approved = confirm("news", name, "PRIVATE_TOOL_PREVIEW")
		return map[string]bool{"approved": approved}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if called != 1 || !approved {
		t.Fatalf("call count=%d approved=%v output=%s", called, approved, out.String())
	}
	for _, want := range []string{`"protocolVersion":"2025-06-18"`, `"method":"elicitation/create"`, `"id":"lite-elicitation-1"`, `"id":77`, `"id":2`} {
		if !strings.Contains(out.String(), want) {
			t.Fatalf("missing %s in %s", want, out.String())
		}
	}
	if strings.Contains(out.String(), "PRIVATE_TOOL_PREVIEW") {
		t.Fatalf("sensitive handler preview was sent to the client: %s", out.String())
	}
}

func TestMCPStdioElicitationDeclineCancelAndErrorsDoNotApprove(t *testing.T) {
	cases := []struct{ name, response string }{
		{"decline", `{"jsonrpc":"2.0","id":"lite-elicitation-1","result":{"action":"decline"}}`},
		{"cancel", `{"jsonrpc":"2.0","id":"lite-elicitation-1","result":{"action":"cancel"}}`},
		{"rpc-error", `{"jsonrpc":"2.0","id":"lite-elicitation-1","error":{"code":-32603,"message":"client error"}}`},
		{"outer-cancel", `{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":2}}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			input := strings.Join([]string{
				`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{"elicitation":{}}}}`,
				`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"write","arguments":{}}}`,
				tc.response,
			}, "\n") + "\n"
			var out bytes.Buffer
			nativeConfirmations := 0
			err := ServeMCPStdioWithConfirm(strings.NewReader(input), &out, "news", []MCPTool{{Name: "write", InputSchema: json.RawMessage(`{"type":"object"}`)}}, func(_ string, _ json.RawMessage, remote MCPConfirm) (any, error) {
				ok := remote("news", "write", "must-not-be-sent")
				if ok {
					nativeConfirmations++
				}
				return map[string]bool{"ok": ok}, nil
			})
			if err != nil {
				t.Fatal(err)
			}
			if nativeConfirmations != 0 {
				t.Fatalf("local confirmation ran after %s; output=%s", tc.name, out.String())
			}
			if tc.name == "outer-cancel" && !strings.Contains(out.String(), `"method":"notifications/cancelled"`) {
				t.Fatalf("server did not cancel pending elicitation: %s", out.String())
			}
		})
	}
}

func TestMCPStdioWithoutElicitationUsesLocalConfirmationPath(t *testing.T) {
	input := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{}}}` + "\n" + `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"write","arguments":{}}}` + "\n"
	var out bytes.Buffer
	nativeConfirmations := 0
	err := ServeMCPStdioWithConfirm(strings.NewReader(input), &out, "news", []MCPTool{{Name: "write", InputSchema: json.RawMessage(`{"type":"object"}`)}}, func(_ string, _ json.RawMessage, remote MCPConfirm) (any, error) {
		if remote("news", "write", "local-only") {
			nativeConfirmations++
		}
		return true, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if nativeConfirmations != 1 || strings.Contains(out.String(), `"method":"elicitation/create"`) {
		t.Fatalf("legacy fallback mismatch: confirmations=%d output=%s", nativeConfirmations, out.String())
	}
}
