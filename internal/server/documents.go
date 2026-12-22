package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/google/uuid"
	"golang.org/x/sys/windows"
	"lile/internal/pairing"
)

const maxDocumentBytes = 16 << 20

const documentDialogTimeout = 2 * time.Minute
const documentDialogWaitDelay = 2 * time.Second

var errDocumentCancelled = errors.New("file dialog cancelled")

type documentDialog interface {
	open() (string, error)
	save(suggestedName string) (string, error)
}

type documentSaveFile interface {
	Name() string
	Write([]byte) (int, error)
	Sync() error
	Close() error
}

type documentSaveOps interface {
	CreateTemp(dir, pattern string) (documentSaveFile, error)
	Publish(tempPath, destination string) error
	Remove(path string) error
}

type osDocumentSaveOps struct{}

func (osDocumentSaveOps) CreateTemp(dir, pattern string) (documentSaveFile, error) {
	return os.CreateTemp(dir, pattern)
}
func (osDocumentSaveOps) Publish(tempPath, destination string) error {
	temp, err := windows.UTF16PtrFromString(tempPath)
	if err != nil {
		return err
	}
	target, err := windows.UTF16PtrFromString(destination)
	if err != nil {
		return err
	}
	// MoveFile has no replace flag: publication is atomic and fails on conflict.
	return windows.MoveFile(temp, target)
}
func (osDocumentSaveOps) Remove(path string) error { return os.Remove(path) }

type windowsDocumentDialog struct{}

func (windowsDocumentDialog) open() (string, error) {
	return runDocumentDialog(`$d=New-Object System.Windows.Forms.OpenFileDialog; $d.Title='Open document'; $d.CheckFileExists=$true; if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.FileName) }`)
}

func (windowsDocumentDialog) save(suggestedName string) (string, error) {
	name := base64.StdEncoding.EncodeToString([]byte(suggestedName))
	script := `$d=New-Object System.Windows.Forms.SaveFileDialog; $d.Title='Save document as'; $d.FileName=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('` + name + `')); $d.AddExtension=$false; $d.OverwritePrompt=$false; if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.FileName) }`
	return runDocumentDialog(script)
}

func documentDialogCommand(dialog string) string {
	// Keep a taskbar owner for the native picker without showing a second dialog.
	return `$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$owner=New-Object System.Windows.Forms.Form
$d=$null
try {
    $owner.Text='Lite Cowork'
    $owner.StartPosition='CenterScreen'
    $owner.ShowInTaskbar=$true
    $owner.Opacity=0
    $owner.Show()
    $owner.Activate()
    ` + dialog + `
} finally {
    try { if ($null -ne $d) { $d.Dispose() } }
    finally { try { $owner.Close() } finally { $owner.Dispose() } }
}`
}

func newDocumentDialogCommand(ctx context.Context, dialog string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-STA", "-NonInteractive", "-Command", documentDialogCommand(dialog))
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW}
	cmd.WaitDelay = documentDialogWaitDelay
	return cmd
}

func documentDialogCommandError(ctxErr, commandErr error) error {
	if errors.Is(ctxErr, context.DeadlineExceeded) {
		return fmt.Errorf("native file picker timed out after %s and was closed; try again, or restart Lite Cowork if it keeps hanging", documentDialogTimeout)
	}
	return fmt.Errorf("native file dialog failed: %w", commandErr)
}

func runDocumentDialog(dialog string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), documentDialogTimeout)
	defer cancel()
	cmd := newDocumentDialogCommand(ctx, dialog)
	b, err := cmd.Output()
	if err != nil {
		return "", documentDialogCommandError(ctx.Err(), err)
	}
	path, err := parseDocumentDialogOutput(b)
	if err != nil {
		return "", err
	}
	return path, nil
}

func parseDocumentDialogOutput(b []byte) (string, error) {
	path := strings.TrimSuffix(strings.TrimSuffix(strings.TrimPrefix(string(b), "\ufeff"), "\n"), "\r")
	if path == "" {
		return "", errDocumentCancelled
	}
	return path, nil
}

type documentRecord struct {
	ID         string    `json:"id"`
	Path       string    `json:"path"`
	Name       string    `json:"name"`
	ModifiedAt time.Time `json:"modifiedAt,omitempty"`
}

// documentsState is deliberately separate from workspace permissions. A record
// grants access to one exact file previously selected through a native dialog.
type documentsState struct {
	dialog  documentDialog
	saveOps documentSaveOps
}

func (a *App) documentDialog() documentDialog {
	a.documentsMu.Lock()
	defer a.documentsMu.Unlock()
	if a.documents == nil {
		a.documents = &documentsState{}
	}
	if a.documents.dialog == nil {
		a.documents.dialog = windowsDocumentDialog{}
	}
	if a.documents.saveOps == nil {
		a.documents.saveOps = osDocumentSaveOps{}
	}
	return a.documents.dialog
}

// writeNewDocument stages bytes beside the destination, flushes them, then
// publishes them with a no-replace move. This keeps a failed or interrupted
// write from exposing a partial destination and never overwrites an existing file.
func writeNewDocument(ops documentSaveOps, path string, data []byte) error {
	temp, err := ops.CreateTemp(filepath.Dir(path), ".lile-save-*.tmp")
	if err != nil {
		return fmt.Errorf("create temporary document: %w", err)
	}
	tempPath := temp.Name()
	defer ops.Remove(tempPath)

	written, writeErr := temp.Write(data)
	if writeErr == nil && written != len(data) {
		writeErr = io.ErrShortWrite
	}
	if writeErr == nil {
		writeErr = temp.Sync()
	}
	closeErr := temp.Close()
	if writeErr != nil {
		return fmt.Errorf("write document: %w", writeErr)
	}
	if closeErr != nil {
		return fmt.Errorf("close document: %w", closeErr)
	}
	if err := ops.Publish(tempPath, path); err != nil {
		return err
	}
	return nil
}

func (a *App) initDocuments() error {
	_, err := a.db.Exec(`CREATE TABLE IF NOT EXISTS documents(id TEXT PRIMARY KEY, path TEXT NOT NULL, name TEXT NOT NULL, modified_at TEXT NOT NULL)`)
	return err
}

func (a *App) rememberDocument(path string, modified time.Time) (documentRecord, error) {
	if err := a.initDocuments(); err != nil {
		return documentRecord{}, err
	}
	info, err := os.Stat(path)
	if err != nil {
		return documentRecord{}, err
	}
	if !info.Mode().IsRegular() {
		return documentRecord{}, errors.New("selected path is not a regular file")
	}
	id := uuid.NewString()
	name := filepath.Base(path)
	if modified.IsZero() {
		modified = time.Now().UTC()
	}
	tx, err := a.db.Begin()
	if err != nil {
		return documentRecord{}, err
	}
	defer tx.Rollback()
	if _, err = tx.Exec("DELETE FROM documents WHERE path = ? COLLATE NOCASE", path); err != nil {
		return documentRecord{}, err
	}
	_, err = tx.Exec("INSERT INTO documents(id,path,name,modified_at) VALUES(?,?,?,?)", id, path, name, modified.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return documentRecord{}, err
	}
	if _, err = tx.Exec("DELETE FROM documents WHERE rowid NOT IN (SELECT rowid FROM documents ORDER BY rowid DESC LIMIT 5)"); err != nil {
		return documentRecord{}, err
	}
	err = tx.Commit()
	return documentRecord{ID: id, Path: path, Name: name, ModifiedAt: modified.UTC()}, err
}

func (a *App) readDocument(path string) (string, string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return "", "", err
	}
	if !info.Mode().IsRegular() {
		return "", "", errors.New("selected path is not a regular file")
	}
	if info.Size() > maxDocumentBytes {
		return "", "", fmt.Errorf("document exceeds %d MiB", maxDocumentBytes>>20)
	}
	b, err := io.ReadAll(io.LimitReader(f, maxDocumentBytes+1))
	if err != nil {
		return "", "", err
	}
	if len(b) > maxDocumentBytes {
		return "", "", fmt.Errorf("document exceeds %d MiB", maxDocumentBytes>>20)
	}
	contentType := mime.TypeByExtension(filepath.Ext(path))
	if contentType == "" {
		contentType = http.DetectContentType(b)
	}
	return base64.StdEncoding.EncodeToString(b), contentType, nil
}

func (a *App) openDocument(path string) (object, error) {
	canonical, err := filepath.EvalSymlinks(path)
	if err != nil {
		return nil, err
	}
	path = canonical
	content, contentType, err := a.readDocument(path)
	if err != nil {
		return nil, err
	}
	rec, err := a.rememberDocument(path, time.Time{})
	if err != nil {
		return nil, err
	}
	return object{"documentId": rec.ID, "name": rec.Name, "path": rec.Path, "content": content, "mimeType": contentType}, nil
}

func (a *App) recentDocuments() ([]documentRecord, error) {
	if err := a.initDocuments(); err != nil {
		return nil, err
	}
	rows, err := a.db.Query(`SELECT id,path,name,modified_at FROM documents ORDER BY modified_at DESC LIMIT 5`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []documentRecord{}
	for rows.Next() {
		var rec documentRecord
		var at string
		if err := rows.Scan(&rec.ID, &rec.Path, &rec.Name, &at); err != nil {
			return nil, err
		}
		rec.ModifiedAt, _ = time.Parse(time.RFC3339Nano, at)
		out = append(out, rec)
	}
	return out, rows.Err()
}

func (a *App) documentByID(id string) (documentRecord, error) {
	if _, err := uuid.Parse(id); err != nil {
		return documentRecord{}, errors.New("unknown recent document")
	}
	var rec documentRecord
	var at string
	err := a.db.QueryRow(`SELECT id,path,name,modified_at FROM documents WHERE id=?`, id).Scan(&rec.ID, &rec.Path, &rec.Name, &at)
	if err != nil {
		return documentRecord{}, errors.New("unknown recent document")
	}
	rec.ModifiedAt, _ = time.Parse(time.RFC3339Nano, at)
	return rec, nil
}

func suggestedDocumentName(name string) string {
	name = strings.ReplaceAll(name, "\\", "/")
	name = filepath.Base(name)
	name = strings.TrimSpace(name)
	if name == "" || name == "." {
		return "Untitled.txt"
	}
	return name
}

// documentSavePath keeps native PDF Save As outputs recognizable to shell
// handlers even when the picker returns an extensionless name. A mixed-case
// .PDF is already a valid extension and is preserved.
func documentSavePath(selected, suggested string) string {
	if strings.EqualFold(filepath.Ext(suggested), ".pdf") && !strings.EqualFold(filepath.Ext(selected), ".pdf") {
		return selected + ".pdf"
	}
	return selected
}

func (a *App) documentsHTTP(w http.ResponseWriter, r *http.Request) error {
	if !pairing.IsLocal(r) {
		return errors.New("single-file access is available on the Windows host only")
	}
	path := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/documents/"), "/")
	switch {
	case r.Method == http.MethodPost && path == "open":
		selected, err := a.documentDialog().open()
		if errors.Is(err, errDocumentCancelled) {
			respond(w, object{"cancelled": true}, nil)
			return nil
		}
		if err != nil {
			return err
		}
		result, err := a.openDocument(selected)
		respond(w, result, err)
		return nil
	case r.Method == http.MethodPost && path == "save-as":
		var req struct {
			Name    string `json:"name"`
			Content string `json:"content"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxDocumentBytes*2)).Decode(&req); err != nil {
			return err
		}
		data, err := base64.StdEncoding.DecodeString(req.Content)
		if err != nil {
			return errors.New("document content must be base64 encoded")
		}
		if len(data) > maxDocumentBytes {
			return fmt.Errorf("document exceeds %d MiB", maxDocumentBytes>>20)
		}
		selected, err := a.documentDialog().save(suggestedDocumentName(req.Name))
		if errors.Is(err, errDocumentCancelled) {
			respond(w, object{"cancelled": true}, nil)
			return nil
		}
		if err != nil {
			return err
		}
		selected = documentSavePath(selected, req.Name)
		parent, err := filepath.EvalSymlinks(filepath.Dir(selected))
		if err != nil {
			return err
		}
		selected = filepath.Join(parent, filepath.Base(selected))
		a.documentDialog()
		a.documentsMu.Lock()
		saveOps := a.documents.saveOps
		a.documentsMu.Unlock()
		if err := writeNewDocument(saveOps, selected, data); err != nil {
			if errors.Is(err, os.ErrExist) || os.IsExist(err) {
				return errors.New("that file already exists; choose a new name")
			}
			return err
		}
		rec, err := a.rememberDocument(selected, time.Now().UTC())
		respond(w, object{"documentId": rec.ID, "name": rec.Name, "path": rec.Path}, err)
		return nil
	case r.Method == http.MethodPost && path == "suggest":
		return a.suggestDocumentHTTP(w, r)
	case r.Method == http.MethodGet && path == "recent":
		documents, err := a.recentDocuments()
		respond(w, object{"documents": documents}, err)
		return nil
	case r.Method == http.MethodPost && strings.HasPrefix(path, "recent/") && strings.HasSuffix(path, "/open"):
		id := strings.TrimSuffix(strings.TrimPrefix(path, "recent/"), "/open")
		if id == "" || strings.Contains(id, "/") {
			return errors.New("unknown recent document")
		}
		rec, err := a.documentByID(id)
		if err != nil {
			return err
		}
		resolved, err := filepath.EvalSymlinks(rec.Path)
		if err != nil || !strings.EqualFold(resolved, rec.Path) {
			_, _ = a.db.Exec("DELETE FROM documents WHERE id=?", id)
			return errors.New("file moved or unavailable, please open it again")
		}
		result, err := a.openDocument(rec.Path)
		respond(w, result, err)
		return nil
	default:
		http.NotFound(w, r)
		return nil
	}
}
