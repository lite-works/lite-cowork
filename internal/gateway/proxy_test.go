package gateway

import (
	"strings"
	"testing"

	"lile/internal/provider"
)

// legacy returns the settings of a task that predates the provider settings.
func legacy(t *testing.T) provider.Config {
	t.Helper()
	c, err := Effective(provider.Config{}, "", "")
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestDestinations(t *testing.T) {
	c := legacy(t)
	p := Proxy{Engine: "claude", Model: "test"}
	for _, s := range []string{"//example.com", "/npm/../../", "/packages/%2e%2e/", "/v1/key", "/v1/responses", "/npm/a:b", "/simple/abc/%5c/"} {
		if _, err := p.route(c, Request{Path: s}); err == nil {
			t.Fatal(s)
		}
	}
	pl, err := p.route(c, Request{Path: "/v1/messages?beta=true", Data: []byte(`{"model":"other","provider":{"only":["x"]}}`)})
	if err != nil || pl.target != "https://openrouter.ai/api/v1/messages" || strings.Contains(string(pl.body), "other") || strings.Contains(string(pl.body), "provider") {
		t.Fatal(pl.target, string(pl.body), err)
	}
}

func TestMirrorRoutesStayOffline(t *testing.T) {
	c := legacy(t)
	p := Proxy{Engine: "codex"}
	for path, want := range map[string]string{
		"/simple/six/":     "https://pypi.org/simple/six/",
		"/packages/ab.tgz": "https://files.pythonhosted.org/packages/ab.tgz",
		"/npm/is-number":   "https://registry.npmjs.org/is-number",
	} {
		pl, err := p.route(c, Request{Path: path})
		if err != nil || pl.target != want || pl.body != nil {
			t.Fatal(path, pl.target, err)
		}
	}
}
