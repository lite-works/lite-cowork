package gateway

import (
	"strings"
	"testing"

	"lile/internal/provider"
)

func TestOnlyLocalToolsReachPreset(t *testing.T) {
	c, err := Effective(provider.Config{}, "", "@preset/auto")
	if err != nil {
		t.Fatal(err)
	}
	p := Proxy{Engine: "codex", Model: "@preset/auto"}
	pl, e := p.route(c, Request{Path: "/v1/responses", Data: []byte(`{"model":"ignored","tools":[{"type":"web_search"},{"type":"function","name":"shell"}]}`)})
	if e != nil || pl.target != "https://openrouter.ai/api/v1/chat/completions" || !pl.bridge || pl.protocol != provider.ProtocolChat || strings.Contains(string(pl.body), "web_search") || !strings.Contains(string(pl.body), "shell") || !strings.Contains(string(pl.body), "@preset/auto") {
		t.Fatal(e, string(pl.body), pl.target)
	}
}
