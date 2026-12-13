package gateway

import (
	"strings"
	"testing"
)

func TestDestinations(t *testing.T) {
	p := Proxy{Engine: "claude", Model: "test"}
	for _, s := range []string{"//example.com", "/npm/../../", "/packages/%2e%2e/", "/v1/key", "/v1/responses", "/npm/a:b", "/simple/abc/%5c/"} {
		if _, _, err := p.route(Request{Path: s}); err == nil {
			t.Fatal(s)
		}
	}
	u, b, err := p.route(Request{Path: "/v1/messages?beta=true", Data: []byte(`{"model":"other","provider":{"only":["x"]}}`)})
	if err != nil || u != "https://openrouter.ai/api/v1/messages" || strings.Contains(string(b), "other") || strings.Contains(string(b), "provider") {
		t.Fatal(u, string(b), err)
	}
}
