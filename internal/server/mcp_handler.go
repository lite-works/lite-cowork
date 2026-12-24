package server

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/dop251/goja"
	"lile/internal/miniapp"
)

const (
	mcpHandlerScriptLimit  = 8 << 20
	mcpHandlerStorageLimit = 32 << 20
	mcpHandlerResultLimit  = 4 << 20
)

// invokeSignedHandler runs the signed bundle's pure synchronous handler with a
// snapshot of this app's own storage. The caller must supply the tool from the
// already verified installed manifest and reauthorize must recheck the live
// installation and external caller grant.
func invokeSignedHandler(db *sql.DB, appID, caller string, script []byte, tool miniapp.MCPTool, args json.RawMessage, reauthorize func() error) (any, error) {
	return invokeSignedHandlerWithConfirm(db, appID, caller, script, tool, args, reauthorize, confirmMCPWrite)
}

func invokeSignedHandlerWithConfirm(db *sql.DB, appID, caller string, script []byte, tool miniapp.MCPTool, args json.RawMessage, reauthorize func() error, confirm func(appID, toolName, preview string) bool) (any, error) {
	if db == nil || appID == "" || caller == "" || reauthorize == nil {
		return nil, errors.New("handler authorization context is incomplete")
	}
	if len(script) == 0 || len(script) > mcpHandlerScriptLimit || tool.Shape != "handler" || tool.Resource != "app.handler" || len(tool.Fields) != 1 || tool.Fields[0] != "result" || (tool.Risk != "read" && tool.Risk != "write" && tool.Risk != "confirm") || (tool.Risk == "write" && tool.ReadOnly) || (tool.Risk == "read" && !tool.ReadOnly) {
		return nil, errors.New("invalid signed handler declaration")
	}
	var schema map[string]any
	if json.Unmarshal(tool.InputSchema, &schema) != nil || schema == nil || !validateMCPArgs(schema, args) {
		return nil, errors.New("handler arguments do not match the signed tool schema")
	}
	var input map[string]any
	if err := json.Unmarshal(args, &input); err != nil || input == nil {
		return nil, errors.New("handler arguments must be an object")
	}
	canonicalArgs, err := json.Marshal(input)
	if err != nil {
		return nil, errors.New("handler arguments could not be normalized")
	}
	isWrite := !tool.ReadOnly
	if isWrite {
		if _, ok := input["requestId"].(string); !ok || strings.TrimSpace(input["requestId"].(string)) == "" {
			return nil, errors.New("write requestId is required")
		}
		if _, ok := input["expectedRevision"].(string); !ok || strings.TrimSpace(input["expectedRevision"].(string)) == "" {
			return nil, errors.New("write expectedRevision is required")
		}
	}
	if err := reauthorize(); err != nil {
		return nil, errors.New("app authorization is no longer valid")
	}

	// Persist idempotency replies in the same database as app-scoped storage.
	if _, err := db.Exec(`CREATE TABLE IF NOT EXISTS liteapp_mcp_requests(app_id TEXT NOT NULL,caller TEXT NOT NULL,script_sha256 TEXT NOT NULL,tool_name TEXT NOT NULL,request_id TEXT NOT NULL,args_sha256 TEXT NOT NULL,response TEXT NOT NULL,PRIMARY KEY(app_id,caller,script_sha256,tool_name,request_id))`); err != nil {
		return nil, err
	}
	scriptDigest := sha256.Sum256(script)
	scriptHash := hex.EncodeToString(scriptDigest[:])
	argsDigest := sha256.Sum256(canonicalArgs)
	argsHash := hex.EncodeToString(argsDigest[:])
	callerDigest := sha256.Sum256([]byte(caller))
	callerHash := hex.EncodeToString(callerDigest[:])
	requestID, _ := input["requestId"].(string)
	if isWrite {
		var oldArgs, response string
		err := db.QueryRow(`SELECT args_sha256,response FROM liteapp_mcp_requests WHERE app_id=? AND caller=? AND script_sha256=? AND tool_name=? AND request_id=?`, appID, callerHash, scriptHash, tool.Name, requestID).Scan(&oldArgs, &response)
		if err == nil {
			if oldArgs != argsHash {
				return nil, errors.New("requestId was already used with different arguments")
			}
			var cached any
			if json.Unmarshal([]byte(response), &cached) != nil {
				return nil, errors.New("stored idempotency response is invalid")
			}
			return cached, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
	}

	storage, revision, err := appStorageSnapshot(db, appID)
	if err != nil {
		return nil, err
	}
	if isWrite && input["expectedRevision"] != revision {
		return nil, errors.New("app storage changed; refresh before retrying")
	}
	vm := goja.New()
	vm.SetMaxCallStackSize(128)
	if err := installLiteAppTextEncoder(vm); err != nil {
		return nil, errors.New("handler runtime could not initialize UTF-8 encoding")
	}
	done := make(chan struct{})
	go func() {
		select {
		case <-time.After(1500 * time.Millisecond):
			vm.Interrupt("handler execution timed out")
		case <-done:
		}
	}()
	defer close(done)
	if _, err = vm.RunScript("mcp.js", string(script)); err != nil {
		return nil, fmt.Errorf("handler bundle failed: %w", err)
	}
	fn, ok := goja.AssertFunction(vm.Get("liteInvoke"))
	if !ok {
		return nil, errors.New("signed handler does not export globalThis.liteInvoke")
	}
	inputValue, err := vm.RunString("JSON.parse(" + strconv.Quote(string(canonicalArgs)) + ")")
	if err != nil {
		return nil, errors.New("handler input could not be encoded")
	}
	storageBytes, err := json.Marshal(storage)
	if err != nil {
		return nil, err
	}
	storageValue, err := vm.RunString("JSON.parse(" + strconv.Quote(string(storageBytes)) + ")")
	if err != nil {
		return nil, errors.New("handler storage could not be encoded")
	}
	value, err := fn(goja.Undefined(), vm.ToValue(tool.Name), inputValue, storageValue)
	if err != nil {
		return nil, fmt.Errorf("handler invocation failed: %w", err)
	}
	var envelope struct {
		Result any                        `json:"result"`
		Writes map[string]json.RawMessage `json:"writes"`
	}
	encoded, err := json.Marshal(value.Export())
	if err != nil || len(encoded) > mcpHandlerResultLimit || json.Unmarshal(encoded, &envelope) != nil || envelope.Result == nil {
		return nil, errors.New("handler returned an invalid result")
	}
	if !isWrite && len(envelope.Writes) != 0 {
		return nil, errors.New("read-only handler attempted to write storage")
	}
	if isWrite && len(envelope.Writes) == 0 {
		return nil, errors.New("write handler returned no storage changes")
	}
	for key, raw := range envelope.Writes {
		if !validStorageKey(key) || len(raw) == 0 || len(raw) > maxCapabilityBody || !json.Valid(raw) {
			return nil, errors.New("handler returned an invalid storage write")
		}
	}
	response := map[string]any{"result": envelope.Result, "revision": revision}
	if tool.Risk == "confirm" {
		if confirm == nil {
			return nil, errors.New("confirmation is unavailable")
		}
		preview, _ := json.Marshal(mcpConfirmationDisplayFor(appID, tool, input))
		if !confirm(appID, tool.Name, string(preview)) {
			return nil, errors.New("explicit native confirmation was not granted")
		}
		if err = reauthorize(); err != nil {
			return nil, errors.New("app authorization changed during confirmation")
		}
		_, confirmedRevision, snapshotErr := appStorageSnapshot(db, appID)
		if snapshotErr != nil || confirmedRevision != revision {
			return nil, errors.New("app storage changed during confirmation")
		}
	}
	if isWrite {
		changedKeys := make([]string, 0, len(envelope.Writes))
		for key := range envelope.Writes {
			changedKeys = append(changedKeys, key)
		}
		sort.Strings(changedKeys)
		response["changedKeys"] = changedKeys
		if err = reauthorize(); err != nil {
			return nil, errors.New("app authorization changed before commit")
		}
		committed, err := applyAppStorageWrites(db, appID, callerHash, scriptHash, tool.Name, requestID, argsHash, revision, envelope.Writes, response)
		if err != nil {
			return nil, err
		}
		return committed, nil
	}
	return response, nil
}

// LiteApp bundles use TextEncoder for byte-size limits and stable UTF-8
// hashes. Goja intentionally has no browser globals, so provide only the
// standard, deterministic UTF-8 encoder without exposing host APIs.
func installLiteAppTextEncoder(vm *goja.Runtime) error {
	_, err := vm.RunString(`globalThis.TextEncoder = class TextEncoder {
  encode(input = "") {
    const text = String(input);
    const bytes = [];
    for (let i = 0; i < text.length; i++) {
      let cp = text.charCodeAt(i);
      if (cp >= 0xD800 && cp <= 0xDBFF) {
        const low = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
        if (low >= 0xDC00 && low <= 0xDFFF) {
          cp = 0x10000 + ((cp - 0xD800) << 10) + (low - 0xDC00);
          i++;
        } else cp = 0xFFFD;
      } else if (cp >= 0xDC00 && cp <= 0xDFFF) cp = 0xFFFD;
      if (cp <= 0x7F) bytes.push(cp);
      else if (cp <= 0x7FF) bytes.push(0xC0 | (cp >> 6), 0x80 | (cp & 0x3F));
      else if (cp <= 0xFFFF) bytes.push(0xE0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
      else bytes.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3F), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
    }
    return new Uint8Array(bytes);
  }
};`)
	return err
}

type mcpConfirmationDisplay struct {
	Title   string `json:"title"`
	Message string `json:"message"`
}

// mcpConfirmationDisplayFor creates a confirmation from signed metadata and
// a small allowlist of object identifiers. Handler output and write payloads
// are intentionally excluded because they may contain private content.
func mcpConfirmationDisplayFor(appID string, tool miniapp.MCPTool, args map[string]any) mcpConfirmationDisplay {
	app := map[string]string{"ordering": "Cellar", "news": "News"}[appID]
	if app == "" {
		app = "LiteApp " + appID
	}
	action := map[string]string{
		"stories_list": "查看新闻列表", "read_story": "查看新闻内容", "read_source": "查看新闻内容",
		"create_draft": "创建草稿", "edit_draft": "修改草稿", "approve_draft": "审核新闻稿", "export_story": "导出新闻稿",
		"cellar_state": "查看订货状态", "cellar_calculate": "生成订货建议", "cellar_edit": "修改订货记录", "cellar_commit": "保存已审核的订货草稿",
	}[tool.Name]
	if action == "" {
		action = "执行应用操作（" + tool.Name + "）"
	}
	title, impact := "小一 · 读取确认", "只读取此应用中的相关数据，不更改数据。"
	reviewAction := strings.Contains(strings.ToLower(tool.Name), "approve") || strings.Contains(strings.ToLower(tool.Name), "review")
	if reviewAction {
		title, impact = "小一 · 审核操作确认", "将对所选对象执行审核操作；可能更新审核状态。"
		if tool.Name == "approve_draft" {
			impact = "将所选稿件标为已审核。不会发布稿件。"
		}
	} else if !tool.ReadOnly {
		title, impact = "小一 · 提交操作确认", "将更改写入此应用的本地数据。"
		if tool.Name == "cellar_commit" {
			impact = "草稿将保存在本机。不会向供应商下单。"
		}
	} else if tool.Risk == "confirm" {
		title, impact = "小一 · 敏感读取确认", "将读取此应用中的相关敏感数据，不更改数据。"
	}
	object := "此应用中的相关数据"
	for _, key := range []string{"articleId", "draftId", "store", "id"} {
		if value, ok := args[key].(string); ok && safeMCPObjectID(value) {
			labels := map[string]string{"articleId": "文章编号", "draftId": "草稿编号", "store": "门店", "id": "对象编号"}
			object = labels[key] + "：" + value
			break
		}
	}
	return mcpConfirmationDisplay{Title: title, Message: "应用：" + app + "\n操作：" + action + "\n对象：" + object + "\n影响：" + impact}
}

func safeMCPObjectID(value string) bool {
	if len(value) == 0 || len(value) > 64 {
		return false
	}
	for _, r := range value {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("._:-", r)) {
			return false
		}
	}
	return true
}

func appStorageSnapshot(db *sql.DB, appID string) (map[string]any, string, error) {
	rows, err := db.Query(`SELECT key,value FROM miniapp_storage WHERE app_id=? ORDER BY key`, appID)
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()
	storage := map[string]any{}
	canonical := make(map[string]json.RawMessage)
	total := 0
	for rows.Next() {
		var key, raw string
		if err := rows.Scan(&key, &raw); err != nil {
			return nil, "", err
		}
		total += len(key) + len(raw)
		if total > mcpHandlerStorageLimit || !validStorageKey(key) || !json.Valid([]byte(raw)) {
			return nil, "", errors.New("app storage snapshot is invalid or too large")
		}
		var value any
		if json.Unmarshal([]byte(raw), &value) != nil {
			return nil, "", errors.New("app storage contains invalid JSON")
		}
		storage[key] = value
		canonical[key] = json.RawMessage(raw)
	}
	if err = rows.Err(); err != nil {
		return nil, "", err
	}
	data, err := json.Marshal(canonical)
	if err != nil {
		return nil, "", err
	}
	digest := sha256.Sum256(data)
	return storage, hex.EncodeToString(digest[:]), nil
}

func applyAppStorageWrites(db *sql.DB, appID, caller, scriptHash, toolName, requestID, argsHash, expected string, writes map[string]json.RawMessage, response map[string]any) (any, error) {
	if _, err := db.Exec(`CREATE TABLE IF NOT EXISTS liteapp_mcp_storage_locks(app_id TEXT PRIMARY KEY)`); err != nil {
		return nil, err
	}
	tx, err := db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	// Insert a per-app lock row even when the app has not stored anything yet.
	// SQLite's write lock then covers revision revalidation and the full update.
	if _, err = tx.Exec(`INSERT INTO liteapp_mcp_storage_locks(app_id) VALUES(?) ON CONFLICT(app_id) DO NOTHING`, appID); err != nil {
		return nil, err
	}
	var priorArgs, priorResponse string
	priorErr := tx.QueryRow(`SELECT args_sha256,response FROM liteapp_mcp_requests WHERE app_id=? AND caller=? AND script_sha256=? AND tool_name=? AND request_id=?`, appID, caller, scriptHash, toolName, requestID).Scan(&priorArgs, &priorResponse)
	if priorErr == nil {
		if priorArgs != argsHash {
			return nil, errors.New("requestId was already used with different arguments")
		}
		var cached any
		if json.Unmarshal([]byte(priorResponse), &cached) != nil {
			return nil, errors.New("stored idempotency response is invalid")
		}
		if err = tx.Rollback(); err != nil {
			return nil, err
		}
		return cached, nil
	}
	if !errors.Is(priorErr, sql.ErrNoRows) {
		return nil, priorErr
	}
	// Lock the current snapshot with a no-op update so version checking and all
	// writes are serialized against other LiteApp storage writers.
	if _, err = tx.Exec(`UPDATE miniapp_storage SET value=value WHERE app_id=? AND key=(SELECT key FROM miniapp_storage WHERE app_id=? ORDER BY key LIMIT 1)`, appID, appID); err != nil {
		return nil, err
	}
	storage, current, err := appStorageSnapshotTx(tx, appID)
	_ = storage
	if err != nil {
		return nil, err
	}
	if current != expected {
		return nil, errors.New("app storage changed before commit")
	}
	for key, raw := range writes {
		if _, err = tx.Exec(`INSERT INTO miniapp_storage(app_id,key,value) VALUES(?,?,?) ON CONFLICT(app_id,key) DO UPDATE SET value=excluded.value`, appID, key, string(raw)); err != nil {
			return nil, err
		}
	}
	storage, next, err := appStorageSnapshotTx(tx, appID)
	_ = storage
	if err != nil {
		return nil, err
	}
	response["revision"] = next
	responseBytes, err := json.Marshal(response)
	if err != nil || len(responseBytes) > mcpHandlerResultLimit {
		return nil, errors.New("handler response is too large")
	}
	if _, err = tx.Exec(`INSERT INTO liteapp_mcp_requests(app_id,caller,script_sha256,tool_name,request_id,args_sha256,response) VALUES(?,?,?,?,?,?,?)`, appID, caller, scriptHash, toolName, requestID, argsHash, string(responseBytes)); err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	return response, nil
}

func appStorageSnapshotTx(tx *sql.Tx, appID string) (map[string]any, string, error) {
	rows, err := tx.Query(`SELECT key,value FROM miniapp_storage WHERE app_id=? ORDER BY key`, appID)
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()
	values := map[string]any{}
	canonical := map[string]json.RawMessage{}
	total := 0
	for rows.Next() {
		var k, raw string
		if err := rows.Scan(&k, &raw); err != nil {
			return nil, "", err
		}
		total += len(k) + len(raw)
		if total > mcpHandlerStorageLimit {
			return nil, "", errors.New("app storage snapshot is too large")
		}
		var v any
		if !validStorageKey(k) || json.Unmarshal([]byte(raw), &v) != nil {
			return nil, "", errors.New("app storage snapshot is invalid")
		}
		values[k] = v
		canonical[k] = json.RawMessage(raw)
	}
	if err := rows.Err(); err != nil {
		return nil, "", err
	}
	data, err := json.Marshal(canonical)
	if err != nil {
		return nil, "", err
	}
	digest := sha256.Sum256(data)
	return values, hex.EncodeToString(digest[:]), nil
}
