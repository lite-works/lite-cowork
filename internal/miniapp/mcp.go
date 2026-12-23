package miniapp

import (
	"encoding/json"
	"errors"
	"regexp"
	"strings"
)

var mcpResourcePattern = regexp.MustCompile(`^[a-z][a-z0-9-]*(?:[.:][a-z][a-z0-9-]*)+$`)

func validateMCPManifest(m Manifest) error {
	if m.MCP == nil {
		return nil
	}
	if !containsPermission(m.Permissions, "mcp") || !containsPermission(m.Permissions, "storage") || len(m.MCP.Tools) == 0 {
		return errors.New("MCP tools require storage and mcp permissions and at least one tool")
	}
	seen := map[string]bool{}
	for _, t := range m.MCP.Tools {
		var schema map[string]json.RawMessage
		if t.Name == "" || strings.ContainsAny(t.Name, " \t\r\n") || seen[t.Name] || len(t.InputSchema) == 0 || string(t.InputSchema) == "null" || json.Unmarshal(t.InputSchema, &schema) != nil || schema == nil || string(schema["type"]) != "\"object\"" {
			return errors.New("invalid MCP tool declaration")
		}
		seen[t.Name] = true
		if !mcpResourcePattern.MatchString(t.Resource) || len(t.Fields) == 0 {
			return errors.New("MCP tool requires a resource and fields")
		}
		if t.Shape == "string-list" {
			if len(t.Fields) != 1 || t.Fields[0] != "ids" || !t.ReadOnly {
				return errors.New("string-list MCP resources require read-only ids")
			}
		} else if t.Shape == "handler" {
			if t.Resource != "app.handler" || len(t.Fields) != 1 || t.Fields[0] != "result" || (t.Risk != "read" && t.Risk != "write" && t.Risk != "confirm") || (t.Risk == "read" && !t.ReadOnly) || (t.Risk == "write" && t.ReadOnly) {
				return errors.New("invalid handler declaration or risk")
			}
		} else if t.Shape != "" && t.Shape != "object" || !t.ReadOnly {
			return errors.New("resource MCP tools must be read-only")
		}
		fieldSeen := map[string]bool{}
		for _, f := range t.Fields {
			if f == "" || strings.ContainsAny(f, "./\\") || fieldSeen[f] {
				return errors.New("invalid MCP field declaration")
			}
			fieldSeen[f] = true
		}
	}
	return nil
}
func containsPermission(p []string, v string) bool {
	for _, x := range p {
		if x == v {
			return true
		}
	}
	return false
}
