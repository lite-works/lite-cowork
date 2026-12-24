package miniapp

import (
	"encoding/json"
	"testing"
)

func validMCPManifest() Manifest {
	return Manifest{ID: "ordering", Version: "1.0.0", Name: map[string]string{"en": "Cellar"}, Permissions: []string{"storage", "mcp"}, MCP: &MCPManifest{Tools: []MCPTool{{Name: "orders_read", ReadOnly: true, Resource: "cellar.workspace.v1", Fields: []string{"reviewedDrafts"}, InputSchema: json.RawMessage(`{"type":"object","properties":{},"additionalProperties":false}`)}}}}
}
func TestMCPManifestRejectsUnsafeDeclarations(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(*Manifest)
	}{
		{"missing storage", func(m *Manifest) { m.Permissions = []string{"mcp"} }},
		{"duplicate fields", func(m *Manifest) { m.MCP.Tools[0].Fields = []string{"reviewedDrafts", "reviewedDrafts"} }},
		{"unsafe resource", func(m *Manifest) { m.MCP.Tools[0].Resource = "../secret" }},
		{"null schema", func(m *Manifest) { m.MCP.Tools[0].InputSchema = json.RawMessage(`null`) }},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			m := validMCPManifest()
			c.mutate(&m)
			if ValidateManifest(m) == nil {
				t.Fatal("expected rejection")
			}
		})
	}
}

func TestMCPManifestAllowsGenericStringListResource(t *testing.T) {
	m := validMCPManifest()
	m.MCP.Tools[0].Resource = "newsroom:v2:draft-index"
	m.MCP.Tools[0].Shape = "string-list"
	m.MCP.Tools[0].Fields = []string{"ids"}
	if err := ValidateManifest(m); err != nil {
		t.Fatalf("valid string-list resource rejected: %v", err)
	}
	m.MCP.Tools[0].Fields = []string{"ids", "hidden"}
	if err := ValidateManifest(m); err == nil {
		t.Fatal("string-list resource accepted fields beyond ids")
	}
}
