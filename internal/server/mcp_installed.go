package server

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"lile/internal/miniapp"
	_ "modernc.org/sqlite"
)

// ServeInstalledAppMCP verifies the currently installed signed package before
// exposing only its declared tools over stdio.
func ServeInstalledAppMCP(dir, appID, caller string, in io.Reader, out io.Writer) error {
	return serveInstalledAppMCP(dir, appID, caller, in, out, confirmMCPWrite)
}

func serveInstalledAppMCP(dir, appID, caller string, in io.Reader, out io.Writer, localConfirm MCPConfirm) error {
	if !appKey.MatchString(appID) {
		return errors.New("invalid app ID")
	}
	if !regexp.MustCompile(`^[0-9a-f]{64}$`).MatchString(caller) {
		return errors.New("LILE_MCP_CALLER must contain the caller token")
	}
	root := filepath.Join(appsRoot(), appID)
	path := filepath.Join(root, "package.liteapp")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return errors.New("app is not installed")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	m, files, err := miniapp.Verify(b)
	if err != nil || m.ID != appID || m.MCP == nil || !hasPermission(m.Permissions, "mcp") || !hasPermission(m.Permissions, "storage") {
		return errors.New("installed app does not authorize MCP storage access")
	}
	launchDigest := sha256.Sum256(b)
	instance, err := os.ReadFile(filepath.Join(root, ".mcp-instance"))
	if err != nil {
		return errors.New("installation instance is unavailable")
	}
	allowed := map[string]miniapp.MCPTool{}
	for _, t := range m.MCP.Tools {
		if len(t.Fields) == 0 {
			return errors.New("invalid MCP declaration")
		}
		if t.Shape != "handler" && (t.Resource == "" || !t.ReadOnly) {
			return errors.New("invalid read-only MCP resource declaration")
		}
		allowed[t.Name] = t
	}
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(filepath.Join(dir, "lile.sqlite"))+"?mode=rw")
	if err != nil {
		return err
	}
	defer db.Close()
	tokenHash := sha256.Sum256([]byte(caller))
	var savedInstance, savedDigest, access string
	if err = db.QueryRow(`SELECT instance_id,package_sha256,access FROM liteapp_mcp_authorizations WHERE app_id=? AND token_hash=?`, appID, hex.EncodeToString(tokenHash[:])).Scan(&savedInstance, &savedDigest, &access); err != nil || savedInstance != string(instance) || savedDigest != hex.EncodeToString(launchDigest[:]) || (access != "read" && access != "write") {
		return errors.New("external MCP access is not authorized for this installation and caller")
	}
	tools := make([]MCPTool, 0, len(m.MCP.Tools))
	for _, t := range m.MCP.Tools {
		if access == "read" && !t.ReadOnly {
			continue
		}
		risk := t.Risk
		if risk == "" && t.Shape != "handler" && t.ReadOnly {
			risk = "read"
		}
		tools = append(tools, MCPTool{Name: t.Name, Description: t.Description, InputSchema: t.InputSchema, ReadOnly: t.ReadOnly, Risk: risk})
	}
	reauthorize := func() error {
		currentInfo, currentErr := os.Lstat(path)
		if currentErr != nil || !currentInfo.Mode().IsRegular() {
			return errors.New("app is no longer installed")
		}
		currentBytes, currentErr := os.ReadFile(path)
		if currentErr != nil {
			return errors.New("app is no longer installed")
		}
		current, _, currentErr := miniapp.Verify(currentBytes)
		currentInstance, instanceErr := os.ReadFile(filepath.Join(root, ".mcp-instance"))
		var liveInstance, liveDigest, liveAccess string
		liveAuthErr := db.QueryRow(`SELECT instance_id,package_sha256,access FROM liteapp_mcp_authorizations WHERE app_id=? AND token_hash=?`, appID, hex.EncodeToString(tokenHash[:])).Scan(&liveInstance, &liveDigest, &liveAccess)
		if currentErr != nil || current.ID != appID || current.MCP == nil || sha256.Sum256(currentBytes) != launchDigest || instanceErr != nil || string(currentInstance) != string(instance) || liveAuthErr != nil || liveInstance != string(instance) || liveDigest != hex.EncodeToString(launchDigest[:]) || liveAccess != access {
			return errors.New("app authorization is no longer valid")
		}
		return nil
	}
	return ServeMCPStdioWithConfirm(in, out, appID, tools, func(name string, args json.RawMessage, clientConfirm MCPConfirm) (any, error) {
		if err := reauthorize(); err != nil {
			return nil, err
		}
		tool, ok := allowed[name]
		if !ok || (access == "read" && !tool.ReadOnly) {
			return nil, errors.New("tool is not authorized")
		}
		if tool.Shape == "handler" {
			script := files["dist/mcp.js"]
			if len(script) == 0 {
				return nil, errors.New("signed app handler is unavailable")
			}
			confirm := combineMCPConfirmations(clientConfirm, localConfirm)
			return invokeSignedHandlerWithConfirm(db, appID, hex.EncodeToString(tokenHash[:]), script, tool, args, reauthorize, confirm)
		}
		if tool.Resource == "" {
			return nil, errors.New("tool resource is unavailable")
		}
		if !validStorageKey(tool.Resource) {
			return nil, errors.New("storage key is invalid")
		}
		var stored string
		if err := db.QueryRow("SELECT value FROM miniapp_storage WHERE app_id=? AND key=?", appID, tool.Resource).Scan(&stored); err != nil {
			return nil, errors.New("resource is unavailable")
		}
		if tool.Shape == "string-list" {
			if len(tool.Fields) != 1 || tool.Fields[0] != "ids" {
				return nil, errors.New("invalid string-list declaration")
			}
			var ids []string
			if json.Unmarshal([]byte(stored), &ids) != nil || ids == nil {
				return nil, errors.New("resource is not a string list")
			}
			return map[string][]string{"ids": ids}, nil
		}
		value := json.RawMessage(stored)
		var object map[string]json.RawMessage
		if json.Unmarshal(value, &object) != nil || object == nil {
			return nil, errors.New("resource is not a JSON object")
		}
		result := map[string]json.RawMessage{}
		for _, field := range tool.Fields {
			if strings.Contains(field, ".") || field == "" {
				return nil, errors.New("invalid output field")
			}
			if v, exists := object[field]; exists {
				result[field] = v
			}
		}
		return result, nil
	})
}

func combineMCPConfirmations(clientConfirm, localConfirm MCPConfirm) MCPConfirm {
	return func(appID, toolName, preview string) bool {
		if clientConfirm == nil || !clientConfirm(appID, toolName, preview) {
			return false
		}
		return localConfirm != nil && localConfirm(appID, toolName, preview)
	}
}

func hasPermission(permissions []string, want string) bool {
	for _, p := range permissions {
		if p == want {
			return true
		}
	}
	return false
}
