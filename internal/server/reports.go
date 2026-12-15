package server

// The reports API exposes a bounded, read-only scan of one registered
// workspace and a guarded publish of a reviewed workbook back into it.
// Nothing here follows links, overwrites a file or needs an AI service.

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"lile/internal/workspace"
)

const (
	reportMaxBytes      = 16 << 20
	reportMaxTotalBytes = 64 << 20
	reportMaxFiles      = 1000
	reportDirName       = "Lite Reports"
	reportSnapshotTTL   = 30 * time.Minute
)

// The document types a report workflow can consume.
var reportExtensions = map[string]bool{
	".csv": true, ".xlsx": true, ".docx": true, ".pdf": true, ".txt": true, ".md": true,
}

// errReportStop ends a bounded walk without failing the request.
var errReportStop = errors.New("report scan limit reached")

type reportFile struct {
	Path  string `json:"path"`
	Data  string `json:"data,omitempty"`
	Issue string `json:"issue,omitempty"`
}

type reportSnapshot struct {
	ID          string    `json:"id"`
	Workspace   string    `json:"workspace"`
	Fingerprint string    `json:"fingerprint"`
	Created     time.Time `json:"created"`
}

type reportReceipt struct {
	ID        string
	Workspace string
	Path      string
	Name      string
	Hash      string
	Created   time.Time
}

// jsonDecode reads one bounded JSON body.
func jsonDecode(r *http.Request, w http.ResponseWriter, limit int64, v any) error {
	return json.NewDecoder(http.MaxBytesReader(w, r.Body, limit)).Decode(v)
}

func (a *App) ensureReportTables() error {
	_, err := a.db.Exec(`CREATE TABLE IF NOT EXISTS report_snapshots(
		id TEXT PRIMARY KEY,
		workspace TEXT NOT NULL,
		fingerprint TEXT NOT NULL,
		created TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS report_receipts(
		id TEXT PRIMARY KEY,
		workspace TEXT NOT NULL,
		path TEXT NOT NULL,
		name TEXT NOT NULL,
		hash TEXT NOT NULL,
		created TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS report_receipt_path ON report_receipts(path);`)
	return err
}

// reportWorkspace resolves the caller's workspace reference to a registered
// project root. The shared contract sends the absolute path of a registered
// workspace; the project identifier is accepted as well.
func (a *App) reportWorkspace(ref string) (string, error) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return "", errors.New("choose a workspace")
	}
	var root string
	err := a.db.QueryRow("SELECT root FROM projects WHERE id=?", ref).Scan(&root)
	if err != nil {
		root = ""
	}
	if root == "" {
		candidate, cerr := reportCanonical(ref)
		if cerr != nil {
			return "", errors.New("choose a registered workspace")
		}
		err = a.db.QueryRow("SELECT root FROM projects WHERE root=? COLLATE NOCASE", candidate).Scan(&root)
		if err != nil {
			return "", errors.New("choose a registered workspace")
		}
	}
	resolved, err := reportCanonical(root)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(resolved)
	if err != nil || !info.IsDir() {
		return "", errors.New("the workspace folder is unavailable")
	}
	return resolved, nil
}

// reportCanonical resolves a path without following a link into another tree
// for the final component.
func reportCanonical(path string) (string, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	abs = filepath.Clean(abs)
	if resolved, err := filepath.EvalSymlinks(abs); err == nil {
		return filepath.Clean(resolved), nil
	}
	return abs, nil
}

// reportSkipDir reports whether a directory is hidden, secret, generated or
// the reserved output folder, and therefore outside the scan.
func reportSkipDir(name, rel string) bool {
	if strings.EqualFold(name, reportDirName) {
		return true
	}
	if strings.HasPrefix(name, ".") {
		return true
	}
	return !workspace.Allowed(rel)
}

// reportWalk visits every approved regular file below root. Links are never
// followed and hidden, secret or generated folders are skipped.
func reportWalk(root string, visit func(rel string, info fs.FileInfo) error) error {
	return filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if path == root {
			return nil
		}
		rel, rerr := filepath.Rel(root, path)
		if rerr != nil {
			return rerr
		}
		rel = filepath.ToSlash(rel)
		if entry.IsDir() {
			if reportSkipDir(entry.Name(), rel) {
				return filepath.SkipDir
			}
			return nil
		}
		if entry.Type()&os.ModeSymlink != 0 {
			return nil
		}
		info, ierr := entry.Info()
		if ierr != nil {
			return ierr
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		if strings.HasPrefix(entry.Name(), ".") {
			return nil
		}
		if !workspace.Allowed(rel) {
			return nil
		}
		return visit(rel, info)
	})
}

// reportFingerprint summarises the tree so a snapshot can be revalidated
// before a publish. Any new, changed or removed file changes the digest.
func reportFingerprint(root string) (string, error) {
	digest := sha256.New()
	err := reportWalk(root, func(rel string, info fs.FileInfo) error {
		fmt.Fprintf(digest, "%s\x00%d\x00%d\n", rel, info.Size(), info.ModTime().UnixNano())
		return nil
	})
	if err != nil {
		return "", err
	}
	return hex.EncodeToString(digest.Sum(nil)), nil
}

// reportReadBounded reads at most the report size limit.
func reportReadBounded(path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, reportMaxBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > reportMaxBytes {
		return nil, fmt.Errorf("file exceeds %d MiB", reportMaxBytes>>20)
	}
	return data, nil
}

// reportValidate checks that the payload is really the document type its name
// claims, so a renamed archive is never published as a report.
func reportValidate(ext string, data []byte) error {
	switch ext {
	case ".csv", ".txt", ".md":
		if !utf8.Valid(data) {
			return errors.New("file is not valid UTF-8 text")
		}
	case ".pdf":
		if !bytes.HasPrefix(data, []byte("%PDF-")) {
			return errors.New("file is not a PDF document")
		}
	case ".xlsx", ".docx":
		return reportValidateOOXML(ext, data)
	}
	return nil
}

// reportValidateOOXML checks the archive structure and that the main part
// matches the requested document type.
func reportValidateOOXML(ext string, data []byte) error {
	reader, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return errors.New("file is not a valid Office document")
	}
	parts := map[string]bool{}
	for _, file := range reader.File {
		name := file.Name
		if strings.HasPrefix(name, "/") || strings.Contains(name, "..") || strings.Contains(name, "\\") {
			return errors.New("Office document contains unsafe paths")
		}
		parts[name] = true
	}
	if !parts["[Content_Types].xml"] || !parts["_rels/.rels"] {
		return errors.New("file is not a valid Office document")
	}
	if ext == ".xlsx" && !parts["xl/workbook.xml"] {
		return errors.New("file is not a valid workbook")
	}
	if ext == ".docx" && !parts["word/document.xml"] {
		return errors.New("file is not a valid document")
	}
	return nil
}

// reportScan walks the workspace and reports every file with either its
// content or the reason it cannot be used.
func (a *App) reportScan(root string) ([]reportFile, string, error) {
	files := []reportFile{}
	total := int64(0)
	err := reportWalk(root, func(rel string, info fs.FileInfo) error {
		if len(files) >= reportMaxFiles {
			return errReportStop
		}
		ext := strings.ToLower(filepath.Ext(rel))
		if !reportExtensions[ext] {
			files = append(files, reportFile{Path: rel, Issue: "unsupported file type: " + ext})
			return nil
		}
		if info.Size() > reportMaxBytes {
			files = append(files, reportFile{Path: rel, Issue: fmt.Sprintf("file exceeds %d MiB", reportMaxBytes>>20)})
			return nil
		}
		data, err := reportReadBounded(filepath.Join(root, filepath.FromSlash(rel)))
		if err != nil {
			files = append(files, reportFile{Path: rel, Issue: "unreadable: " + err.Error()})
			return nil
		}
		if err = reportValidate(ext, data); err != nil {
			files = append(files, reportFile{Path: rel, Issue: err.Error()})
			return nil
		}
		total += int64(len(data))
		if total > reportMaxTotalBytes {
			return errReportStop
		}
		files = append(files, reportFile{Path: rel, Data: base64.StdEncoding.EncodeToString(data)})
		return nil
	})
	if err != nil && !errors.Is(err, errReportStop) {
		return nil, "", err
	}
	if errors.Is(err, errReportStop) {
		files = append(files, reportFile{Path: "", Issue: fmt.Sprintf("scan limit reached: only the first %d files were reported", reportMaxFiles)})
	}
	fingerprint, err := reportFingerprint(root)
	if err != nil {
		return nil, "", err
	}
	return files, fingerprint, nil
}

func (a *App) saveReportSnapshot(snap reportSnapshot) error {
	if err := a.ensureReportTables(); err != nil {
		return err
	}
	_, err := a.db.Exec("INSERT INTO report_snapshots(id,workspace,fingerprint,created) VALUES(?,?,?,?)",
		snap.ID, snap.Workspace, snap.Fingerprint, snap.Created.UTC().Format(time.RFC3339Nano))
	return err
}

func (a *App) reportSnapshotByID(id string) (reportSnapshot, error) {
	var snap reportSnapshot
	var created string
	err := a.db.QueryRow("SELECT id,workspace,fingerprint,created FROM report_snapshots WHERE id=?", id).Scan(&snap.ID, &snap.Workspace, &snap.Fingerprint, &created)
	if err != nil {
		return snap, errors.New("the scan snapshot is unknown or expired")
	}
	snap.Created, _ = time.Parse(time.RFC3339Nano, created)
	return snap, nil
}

// reportSave publishes a reviewed document into the reserved workspace folder
// without overwriting anything and only while the scanned tree still stands.
func (a *App) reportSave(root, snapshot, name string, data []byte) (object, error) {
	if err := a.ensureReportTables(); err != nil {
		return nil, err
	}
	snap, err := a.reportSnapshotByID(snapshot)
	if err != nil {
		return nil, err
	}
	if !strings.EqualFold(snap.Workspace, root) {
		return nil, errors.New("the scan snapshot belongs to another workspace")
	}
	if time.Since(snap.Created) > reportSnapshotTTL {
		return nil, errors.New("the scan snapshot expired, scan the workspace again")
	}
	current, err := reportFingerprint(root)
	if err != nil {
		return nil, err
	}
	if current != snap.Fingerprint {
		return nil, errors.New("the workspace changed since the scan, scan the workspace again")
	}
	if err = reportCheckName(name); err != nil {
		return nil, err
	}
	if len(data) > reportMaxBytes {
		return nil, fmt.Errorf("report exceeds %d MiB", reportMaxBytes>>20)
	}
	ext := strings.ToLower(filepath.Ext(name))
	if err = reportValidate(ext, data); err != nil {
		return nil, err
	}
	dir, err := reportOutputDir(root)
	if err != nil {
		return nil, err
	}
	target := filepath.Join(dir, name)
	if _, err = os.Lstat(target); err == nil {
		return nil, errors.New("a file with that name already exists, choose another name")
	} else if !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	file, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return nil, errors.New("a file with that name already exists, choose another name")
		}
		return nil, err
	}
	written, err := file.Write(data)
	if err == nil && written != len(data) {
		err = io.ErrShortWrite
	}
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		_ = os.Remove(target)
		return nil, err
	}
	sum := sha256.Sum256(data)
	receipt := reportReceipt{
		ID:        uuid.NewString(),
		Workspace: root,
		Path:      target,
		Name:      name,
		Hash:      hex.EncodeToString(sum[:]),
		Created:   time.Now().UTC(),
	}
	if _, err = a.db.Exec("INSERT INTO report_receipts(id,workspace,path,name,hash,created) VALUES(?,?,?,?,?,?)",
		receipt.ID, receipt.Workspace, receipt.Path, receipt.Name, receipt.Hash, receipt.Created.Format(time.RFC3339Nano)); err != nil {
		_ = os.Remove(target)
		return nil, err
	}
	return object{"path": target, "name": name}, nil
}

// reportCheckName accepts a plain file name with a report document type.
func reportCheckName(name string) error {
	name = strings.TrimSpace(name)
	if name == "" {
		return errors.New("choose a file name")
	}
	if name != filepath.Base(name) || strings.ContainsAny(name, `/\`) {
		return errors.New("choose a plain file name")
	}
	ext := strings.ToLower(filepath.Ext(name))
	if ext != ".xlsx" && ext != ".docx" {
		return errors.New("reports are saved as .xlsx or .docx")
	}
	if !workspace.Allowed(name) {
		return errors.New("choose a valid file name")
	}
	return nil
}

// reportOutputDir returns the reserved output folder, refusing to use or
// follow a link in its place.
func reportOutputDir(root string) (string, error) {
	dir := filepath.Join(root, reportDirName)
	info, err := os.Lstat(dir)
	if err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return "", errors.New("the report folder is not available")
		}
		if !info.IsDir() {
			return "", errors.New("the report folder is not available")
		}
		return dir, nil
	}
	if !errors.Is(err, fs.ErrNotExist) {
		return "", err
	}
	if err = os.Mkdir(dir, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return "", err
	}
	return dir, nil
}

// reportUndo withdraws a published report that nothing else has changed.
func (a *App) reportUndo(root, path string) error {
	if err := a.ensureReportTables(); err != nil {
		return err
	}
	path = strings.TrimSpace(path)
	if path == "" {
		return errors.New("choose the published report")
	}
	target := path
	if !filepath.IsAbs(target) {
		target = filepath.Join(root, filepath.FromSlash(target))
	}
	target = filepath.Clean(target)
	var receipt reportReceipt
	var created string
	err := a.db.QueryRow("SELECT id,workspace,path,name,hash,created FROM report_receipts WHERE path=? COLLATE NOCASE", target).
		Scan(&receipt.ID, &receipt.Workspace, &receipt.Path, &receipt.Name, &receipt.Hash, &created)
	if err != nil {
		return errors.New("no published report matches that path")
	}
	receipt.Created, _ = time.Parse(time.RFC3339Nano, created)
	if !strings.EqualFold(receipt.Workspace, root) {
		return errors.New("that report belongs to another workspace")
	}
	dir := filepath.Join(root, reportDirName)
	if !strings.EqualFold(filepath.Dir(receipt.Path), dir) {
		return errors.New("that file was not published by this workspace")
	}
	info, err := os.Lstat(receipt.Path)
	if errors.Is(err, fs.ErrNotExist) {
		_, _ = a.db.Exec("DELETE FROM report_receipts WHERE id=?", receipt.ID)
		return nil
	}
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return errors.New("the published file was replaced by a link, it was not withdrawn")
	}
	file, err := os.Open(receipt.Path)
	if err != nil {
		return err
	}
	digest := sha256.New()
	if _, err = io.Copy(digest, io.LimitReader(file, reportMaxBytes+1)); err != nil {
		_ = file.Close()
		return err
	}
	if err = file.Close(); err != nil {
		return err
	}
	sum := digest.Sum(nil)
	if hex.EncodeToString(sum) != receipt.Hash {
		return errors.New("the file changed after it was published, it was not withdrawn")
	}
	if err = os.Remove(receipt.Path); err != nil {
		return err
	}
	_, _ = a.db.Exec("DELETE FROM report_receipts WHERE id=?", receipt.ID)
	return nil
}

// reportsHTTP serves the report routes. Every route is a POST and shares the
// host-only access rule of the other local routes.
func (a *App) reportsHTTP(w http.ResponseWriter, r *http.Request, action string) error {
	if r.Method != http.MethodPost {
		return errors.New("use POST for reports")
	}
	switch action {
	case "scan":
		var req struct {
			Workspace string `json:"workspace"`
		}
		if err := jsonDecode(r, w, 64<<10, &req); err != nil {
			return err
		}
		root, err := a.reportWorkspace(req.Workspace)
		if err != nil {
			return err
		}
		files, fingerprint, err := a.reportScan(root)
		if err != nil {
			return err
		}
		snap := reportSnapshot{ID: uuid.NewString(), Workspace: root, Fingerprint: fingerprint, Created: time.Now().UTC()}
		if err = a.saveReportSnapshot(snap); err != nil {
			return err
		}
		respond(w, object{"snapshot": snap.ID, "files": files}, nil)
		return nil
	case "save":
		var req struct {
			Workspace string `json:"workspace"`
			Snapshot  string `json:"snapshot"`
			Name      string `json:"name"`
			Data      string `json:"data"`
		}
		if err := jsonDecode(r, w, reportMaxBytes*2, &req); err != nil {
			return err
		}
		data, err := base64.StdEncoding.DecodeString(req.Data)
		if err != nil {
			return errors.New("report content must be base64 encoded")
		}
		root, err := a.reportWorkspace(req.Workspace)
		if err != nil {
			return err
		}
		result, err := a.reportSave(root, req.Snapshot, req.Name, data)
		if err != nil {
			return err
		}
		respond(w, result, nil)
		return nil
	case "undo":
		var req struct {
			Workspace string `json:"workspace"`
			Path      string `json:"path"`
		}
		if err := jsonDecode(r, w, 64<<10, &req); err != nil {
			return err
		}
		root, err := a.reportWorkspace(req.Workspace)
		if err != nil {
			return err
		}
		if err = a.reportUndo(root, req.Path); err != nil {
			return err
		}
		respond(w, object{"ok": true}, nil)
		return nil
	default:
		http.NotFound(w, r)
		return nil
	}
}
