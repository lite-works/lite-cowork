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
	reportMaxSnapshots  = 32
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

// reportSnapshot binds one scan result to one workspace. It lives in memory
// only, so a restart cannot reuse an earlier authorisation, and the retained
// set is bounded.
type reportSnapshot struct {
	ID        string
	Workspace string
	Digest    string
	Created   time.Time
	Sequence  uint64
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
	_, err := a.db.Exec(`CREATE TABLE IF NOT EXISTS report_receipts(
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
	if err := a.db.QueryRow("SELECT root FROM projects WHERE id=?", ref).Scan(&root); err != nil {
		root = ""
	}
	if root == "" {
		candidate, cerr := reportCanonical(ref)
		if cerr != nil {
			return "", errors.New("choose a registered workspace")
		}
		if err := a.db.QueryRow("SELECT root FROM projects WHERE root=? COLLATE NOCASE", candidate).Scan(&root); err != nil {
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

// reportIsLink reports whether a path is a link or a reparse point, which on
// Windows includes a directory junction.
func reportIsLink(path string) bool {
	if _, err := os.Readlink(path); err == nil {
		return true
	}
	info, err := os.Lstat(path)
	if err != nil {
		return false
	}
	return info.Mode()&os.ModeSymlink != 0 || info.Mode()&os.ModeIrregular != 0
}

// reportSafeParent checks that every folder between root and dir is a real
// directory, so a link swapped in underneath cannot be followed.
func reportSafeParent(root, dir string) error {
	rel, err := filepath.Rel(root, dir)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return errors.New("unsafe parent directory")
	}
	if rel == "." {
		return nil
	}
	current := root
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		current = filepath.Join(current, part)
		info, err := os.Lstat(current)
		if err != nil {
			return err
		}
		if reportIsLink(current) || !info.IsDir() {
			return errors.New("unsafe parent directory")
		}
	}
	return nil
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
// content or the reason it cannot be used. The digest covers the bytes that
// were actually returned and the issues that were captured, so the same scan
// can be rechecked before a publish.
func (a *App) reportScan(root string) ([]reportFile, string, error) {
	files := []reportFile{}
	digest := sha256.New()
	total := int64(0)
	record := func(rel, kind, value string) {
		fmt.Fprintf(digest, "%s\x00%s\x00%s\n", rel, kind, value)
	}
	err := reportWalk(root, func(rel string, info fs.FileInfo) error {
		if len(files) >= reportMaxFiles {
			return errReportStop
		}
		ext := strings.ToLower(filepath.Ext(rel))
		if !reportExtensions[ext] {
			issue := "unsupported file type: " + ext
			record(rel, "issue", issue)
			files = append(files, reportFile{Path: rel, Issue: issue})
			return nil
		}
		if info.Size() > reportMaxBytes {
			issue := fmt.Sprintf("file exceeds %d MiB", reportMaxBytes>>20)
			record(rel, "issue", issue)
			files = append(files, reportFile{Path: rel, Issue: issue})
			return nil
		}
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := reportSafeParent(root, filepath.Dir(full)); err != nil {
			issue := "unsafe parent directory"
			record(rel, "issue", issue)
			files = append(files, reportFile{Path: rel, Issue: issue})
			return nil
		}
		data, err := reportReadBounded(full)
		if err != nil {
			issue := "unreadable: " + err.Error()
			record(rel, "issue", issue)
			files = append(files, reportFile{Path: rel, Issue: issue})
			return nil
		}
		if err = reportValidate(ext, data); err != nil {
			record(rel, "issue", err.Error())
			files = append(files, reportFile{Path: rel, Issue: err.Error()})
			return nil
		}
		total += int64(len(data))
		if total > reportMaxTotalBytes {
			return errReportStop
		}
		sum := sha256.Sum256(data)
		record(rel, "data", hex.EncodeToString(sum[:]))
		files = append(files, reportFile{Path: rel, Data: base64.StdEncoding.EncodeToString(data)})
		return nil
	})
	if err != nil && !errors.Is(err, errReportStop) {
		return nil, "", err
	}
	if errors.Is(err, errReportStop) {
		notice := fmt.Sprintf("scan limit reached: only the first %d files were reported", reportMaxFiles)
		record("", "limit", notice)
		files = append(files, reportFile{Path: "", Issue: notice})
	}
	return files, hex.EncodeToString(digest.Sum(nil)), nil
}

// storeReportSnapshot keeps a bounded set of live scans. Expired and oldest
// snapshots are dropped, and nothing survives a restart.
func (a *App) storeReportSnapshot(snap reportSnapshot) {
	a.reportMu.Lock()
	defer a.reportMu.Unlock()
	if a.reportSnapshots == nil {
		a.reportSnapshots = map[string]reportSnapshot{}
	}
	now := time.Now()
	for id, held := range a.reportSnapshots {
		if now.Sub(held.Created) > reportSnapshotTTL {
			delete(a.reportSnapshots, id)
		}
	}
	for len(a.reportSnapshots) >= reportMaxSnapshots {
		oldest := ""
		for id, held := range a.reportSnapshots {
			current, ok := a.reportSnapshots[oldest]
			if oldest == "" || held.Created.Before(current.Created) ||
				(held.Created.Equal(current.Created) && held.Sequence < current.Sequence) ||
				(!ok && oldest != "") {
				oldest = id
			}
		}
		delete(a.reportSnapshots, oldest)
	}
	a.reportSnapshotSequence++
	snap.Sequence = a.reportSnapshotSequence
	a.reportSnapshots[snap.ID] = snap
}

// reportSnapshotByID returns a live scan issued by this running host.
func (a *App) reportSnapshotByID(id string) (reportSnapshot, error) {
	a.reportMu.Lock()
	defer a.reportMu.Unlock()
	snap, ok := a.reportSnapshots[id]
	if !ok {
		return snap, errors.New("the scan snapshot is unknown or expired")
	}
	if time.Since(snap.Created) > reportSnapshotTTL {
		delete(a.reportSnapshots, id)
		return snap, errors.New("the scan snapshot expired, scan the workspace again")
	}
	return snap, nil
}

// reportSave publishes a reviewed document into the reserved workspace folder
// without overwriting anything and only while the scanned files still stand.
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
	// The workspace is read again and the content digest compared, so an edit
	// of the same length, a new file, a removed file or a changed issue all
	// refuse the publish.
	_, digest, err := a.reportScan(root)
	if err != nil {
		return nil, err
	}
	if digest != snap.Digest {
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
	if err = reportPublish(target, data); err != nil {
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
	if err := reportSafeParent(root, dir); err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			return "", errors.New("the report folder is not available")
		}
		if mkErr := os.Mkdir(dir, 0700); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
			return "", mkErr
		}
		if err = reportSafeParent(root, dir); err != nil {
			return "", errors.New("the report folder is not available")
		}
	}
	if reportIsLink(dir) {
		return "", errors.New("the report folder is not available")
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() {
		return "", errors.New("the report folder is not available")
	}
	return dir, nil
}

// reportPublish writes the document to a synced temporary file in the output
// folder and then links it into place, so a reader never sees a partial file
// and an existing file is never replaced. The temporary file is always removed.
func reportPublish(target string, data []byte) error {
	dir := filepath.Dir(target)
	temp, err := os.CreateTemp(dir, ".lile-report-*.tmp")
	if err != nil {
		return err
	}
	tempPath := temp.Name()
	cleanup := func() { _ = os.Remove(tempPath) }
	if _, err = temp.Write(data); err != nil {
		_ = temp.Close()
		cleanup()
		return err
	}
	if err = temp.Sync(); err != nil {
		_ = temp.Close()
		cleanup()
		return err
	}
	if err = temp.Close(); err != nil {
		cleanup()
		return err
	}
	if err = os.Link(tempPath, target); err != nil {
		if errors.Is(err, os.ErrExist) {
			cleanup()
			return errors.New("a file with that name already exists, choose another name")
		}
		// A folder without links still gets an exclusive copy.
		file, cerr := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if cerr != nil {
			cleanup()
			if errors.Is(cerr, os.ErrExist) {
				return errors.New("a file with that name already exists, choose another name")
			}
			return cerr
		}
		_, werr := file.Write(data)
		if werr == nil {
			werr = file.Sync()
		}
		cerr = file.Close()
		if werr == nil {
			werr = cerr
		}
		if werr != nil {
			_ = os.Remove(target)
			cleanup()
			return werr
		}
	}
	cleanup()
	return nil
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
	// The output folder and its parents must still be real folders.
	if err = reportSafeParent(root, dir); err != nil || reportIsLink(dir) {
		return errors.New("the report folder is not available")
	}
	info, err := os.Lstat(receipt.Path)
	if errors.Is(err, fs.ErrNotExist) {
		_, _ = a.db.Exec("DELETE FROM report_receipts WHERE id=?", receipt.ID)
		return nil
	}
	if err != nil {
		return err
	}
	if reportIsLink(receipt.Path) {
		return errors.New("the published file was replaced by a link, it was not withdrawn")
	}
	if !info.Mode().IsRegular() {
		return errors.New("the published file is not a regular file, it was not withdrawn")
	}
	digest := sha256.New()
	file, err := os.Open(receipt.Path)
	if err != nil {
		return err
	}
	if _, err = io.Copy(digest, io.LimitReader(file, reportMaxBytes+1)); err != nil {
		_ = file.Close()
		return err
	}
	if err = file.Close(); err != nil {
		return err
	}
	if hex.EncodeToString(digest.Sum(nil)) != receipt.Hash {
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
		files, digest, err := a.reportScan(root)
		if err != nil {
			return err
		}
		snap := reportSnapshot{ID: uuid.NewString(), Workspace: root, Digest: digest, Created: time.Now().UTC()}
		a.storeReportSnapshot(snap)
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
