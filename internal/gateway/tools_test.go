package gateway

import (
	"strings"
	"testing"
)

func TestOnlyLocalToolsReachPreset(t *testing.T) {
	p := Proxy{Engine: "codex", Model: "@preset/auto"}
	u, b, e := p.route(Request{Path: "/v1/responses", Data: []byte(`{"model":"ignored","tools":[{"type":"web_search"},{"type":"function","name":"shell"}]}`)})
	if e != nil || u != "https://openrouter.ai/api/v1/responses" || strings.Contains(string(b), "web_search") || !strings.Contains(string(b), "shell") || !strings.Contains(string(b), "@preset/auto") {
		t.Fatal(e, string(b))
	}
}
