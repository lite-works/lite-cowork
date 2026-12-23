package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/google/uuid"
	"io"
	"net/http"
	"strings"

	"lile/internal/workspace"
)

const (
	accessAsk  = "ask"
	accessAuto = "auto"
	accessFull = "full"
)

func (a *App) ensureAccessTable() error {
	_, err := a.db.Exec(`CREATE TABLE IF NOT EXISTS access_settings (
		key TEXT PRIMARY KEY,
		mode TEXT NOT NULL CHECK(mode IN ('ask','auto','full'))
	)`)
	return err
}

// mode returns the persisted host access mode. Missing or unreadable state
// fails closed to ask.
func (a *App) mode() string {
	if err := a.ensureAccessTable(); err != nil {
		return accessAsk
	}
	var mode string
	if err := a.db.QueryRow(`SELECT mode FROM access_settings WHERE key='mode'`).Scan(&mode); err != nil {
		return accessAsk
	}
	if mode != accessAsk && mode != accessAuto && mode != accessFull {
		return accessAsk
	}
	return mode
}

// accessHTTP handles the local user's persisted GET/POST /api/access setting.
func (a *App) accessHTTP(w http.ResponseWriter, r *http.Request) error {
	if err := a.ensureAccessTable(); err != nil {
		return err
	}
	switch r.Method {
	case http.MethodGet:
		respond(w, object{"mode": a.mode()}, nil)
		return nil
	case http.MethodPost:
		var req struct {
			Mode string `json:"mode"`
		}
		if err := jsonDecodeAccess(w, r, &req); err != nil {
			return err
		}
		if req.Mode != accessAsk && req.Mode != accessAuto && req.Mode != accessFull {
			return errors.New("mode must be ask, auto, or full")
		}
		if _, err := a.db.Exec(`INSERT INTO access_settings(key,mode) VALUES('mode',?) ON CONFLICT(key) DO UPDATE SET mode=excluded.mode`, req.Mode); err != nil {
			return err
		}
		respond(w, object{"mode": req.Mode}, nil)
		return nil
	default:
		return errors.New("method not allowed")
	}
}

func jsonDecodeAccess(w http.ResponseWriter, r *http.Request, dst any) error {
	defer r.Body.Close()
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
	if err := dec.Decode(dst); err != nil {
		return err
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return errors.New("request must contain one JSON object")
	}
	return nil
}

// writeHTTP implements the explicit raw-byte save endpoint for an existing
// workspace file. The hash prevents overwriting edits made since the editor
// loaded its current version.
func (a *App) writeHTTP(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodPut {
		return errors.New("method not allowed")
	}
	if a.mode() == accessAsk && r.Header.Get("X-Confirm-Write") != "yes" {
		return errors.New("explicit write confirmation required")
	}
	workspaceID, path := r.URL.Query().Get("workspace"), r.URL.Query().Get("path")
	if workspaceID == "" || path == "" {
		return errors.New("workspace and path are required")
	}
	if !workspace.Allowed(path) {
		return errors.New("invalid workspace path")
	}
	root, err := a.root(workspaceID)
	if err != nil {
		return err
	}
	r.Body = http.MaxBytesReader(w, r.Body, 64<<20)
	data, err := io.ReadAll(r.Body)
	if err != nil {
		return err
	}
	if len(data) > 64<<20 {
		return errors.New("file exceeds 64 MiB")
	}
	original := strings.TrimSpace(r.Header.Get("X-Original-SHA256"))
	if len(original) != sha256.Size*2 {
		return errors.New("X-Original-SHA256 must contain the current file's SHA-256")
	}
	if _, err := hex.DecodeString(original); err != nil {
		return errors.New("X-Original-SHA256 must contain the current file's SHA-256")
	}
	a.files.Lock()
	defer a.files.Unlock()
	taskID := strings.TrimSpace(r.Header.Get("X-Task-ID"))
	if taskID == "" {
		taskID = uuid.NewString()
	}
	before, err := captureWriteCheckpoint(a, workspaceID, root, taskID, r.Header.Get("X-Instruction"), "before", path)
	if err != nil {
		return fmt.Errorf("write checkpoint failed: %w", err)
	}
	if err := workspace.Replace(root, path, data, strings.ToLower(original)); err != nil {
		return fmt.Errorf("save rejected: %w", err)
	}
	readback, err := workspace.Read(root, path)
	if err != nil || !bytes.Equal(readback, data) {
		return errors.New("saved file failed readback")
	}
	if _, err := captureWriteCheckpoint(a, workspaceID, root, taskID, r.Header.Get("X-Instruction"), "after", path); err != nil {
		if _, rollbackErr := NewCheckpointStore(a.dir).Restore(workspaceID, before.ID, root); rollbackErr != nil {
			return fmt.Errorf("after-write checkpoint failed (%v), rollback failed: %w", err, rollbackErr)
		}
		return fmt.Errorf("after-write checkpoint failed; write rolled back: %w", err)
	}
	respond(w, object{"path": path, "sha256": fmt.Sprintf("%x", sha256.Sum256(data))}, nil)
	return nil
}
