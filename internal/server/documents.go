package server

import (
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
	"lile/internal/pairing"
)

const maxDocumentBytes = 16 << 20

var errDocumentCancelled = errors.New("file dialog cancelled")

type documentDialog interface {
	open() (string, error)
	save(suggestedName string) (string, error)
}

type windowsDocumentDialog struct{}

func (windowsDocumentDialog) open() (string, error) {
	return runDocumentDialog(`$d=New-Object System.Windows.Forms.OpenFileDialog; $d.Title='Open document'; $d.CheckFileExists=$true; if ($d.ShowDialog() -eq 'OK') { [Console]::Write($d.FileName) }`)
}

func (windowsDocumentDialog) save(suggestedName string) (string, error) {
	name := base64.StdEncoding.EncodeToString([]byte(suggestedName))
	script := `$d=New-Object System.Windows.Forms.SaveFileDialog; $d.Title='Save document as'; $d.FileName=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('` + name + `')); $d.AddExtension=$false; $d.OverwritePrompt=$false; if ($d.ShowDialog() -eq 'OK') { [Console]::Write($d.FileName) }`
	return runDocumentDialog(script)
}

func runDocumentDialog(dialog string) (string, error) {
	cmd := exec.Command("powershell.exe", "-NoProfile", "-STA", "-NonInteractive", "-Command",
		`[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; `+dialog)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	b, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("native file dialog failed: %w", err)
	}
	path := strings.TrimSuffix(strings.TrimSuffix(strings.TrimPrefix(string(b), "\ufeff"), "\n"), "\r")
	if path == "" {
		return "", errDocumentCancelled
	}
	return path, nil
}

type documentRecord struct {
	ID         string    `json:"id"`
	Path       string    `json:"-"`
	Name       string    `json:"name"`
	ModifiedAt time.Time `json:"modifiedAt,omitempty"`
}

// documentsState is deliberately separate from workspace permissions. A record
// grants access to one exact file previously selected through a native dialog.
type documentsState struct {
	dialog documentDialog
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
	return a.documents.dialog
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
	return object{"documentId": rec.ID, "name": rec.Name, "content": content, "mimeType": contentType}, nil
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
		parent, err := filepath.EvalSymlinks(filepath.Dir(selected))
		if err != nil {
			return err
		}
		selected = filepath.Join(parent, filepath.Base(selected))
		f, err := os.OpenFile(selected, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			if errors.Is(err, os.ErrExist) {
				return errors.New("that file already exists; choose a new name")
			}
			return err
		}
		var written int
		if written, err = f.Write(data); err == nil && written != len(data) {
			err = io.ErrShortWrite
		}
		if err == nil {
			err = f.Sync()
		}
		closeErr := f.Close()
		if err == nil {
			err = closeErr
		}
		if err != nil {
			_ = os.Remove(selected)
			return err
		}
		rec, err := a.rememberDocument(selected, time.Now().UTC())
		respond(w, object{"documentId": rec.ID, "name": rec.Name}, err)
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
