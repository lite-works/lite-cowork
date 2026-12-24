package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

type fakeDocumentDialog struct {
	openPath string
	savePath string
	openErr  error
	saveErr  error
	suggest  string
}

type faultDocumentSaveOps struct {
	createErr error
	linkErr   error
	writeErr  error
}

type faultDocumentSaveFile struct {
	file     *os.File
	writeErr error
}

func (f faultDocumentSaveFile) Name() string { return f.file.Name() }
func (f faultDocumentSaveFile) Write(data []byte) (int, error) {
	if f.writeErr != nil {
		partial := len(data) / 2
		written, err := f.file.Write(data[:partial])
		if err != nil {
			return written, err
		}
		return written, f.writeErr
	}
	return f.file.Write(data)
}
func (f faultDocumentSaveFile) Sync() error  { return f.file.Sync() }
func (f faultDocumentSaveFile) Close() error { return f.file.Close() }

func (o faultDocumentSaveOps) CreateTemp(dir, pattern string) (documentSaveFile, error) {
	if o.createErr != nil {
		return nil, o.createErr
	}
	f, err := os.CreateTemp(dir, pattern)
	if err != nil {
		return nil, err
	}
	return faultDocumentSaveFile{file: f, writeErr: o.writeErr}, nil
}
func (o faultDocumentSaveOps) Publish(tempPath, destination string) error {
	if o.linkErr != nil {
		return o.linkErr
	}
	return os.Rename(tempPath, destination)
}
func (faultDocumentSaveOps) Remove(path string) error { return os.Remove(path) }

func (d *fakeDocumentDialog) open() (string, error) { return d.openPath, d.openErr }
func (d *fakeDocumentDialog) save(name string) (string, error) {
	d.suggest = name
	return d.savePath, d.saveErr
}

func documentRequest(t *testing.T, a *App, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var data []byte
	if body != nil {
		var err error
		data, err = json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
	}
	r := httptest.NewRequest(method, path, bytes.NewReader(data))
	r.RemoteAddr, r.Host = "127.0.0.1:43210", "127.0.0.1"
	w := httptest.NewRecorder()
	if err := a.documentsHTTP(w, r); err != nil {
		respond(w, nil, err)
	}
	return w
}

func decodeDocumentResponse(t *testing.T, w *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var response map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
		t.Fatalf("decode response: %v: %s", err, w.Body.String())
	}
	return response
}

func TestDocumentSavePathAddsPDFExtensionOnlyWhenMissing(t *testing.T) {
	tests := []struct{ selected, suggested, want string }{
		{"signed copy", "source.pdf", "signed copy.pdf"},
		{"signed.v2", "source.PDF", "signed.v2.pdf"},
		{"signed.PDF", "source.pdf", "signed.PDF"},
		{"signed.pdf", "source.pdf", "signed.pdf"},
		{"signed copy", "source.docx", "signed copy"},
		{"signed.txt", "source.txt", "signed.txt"},
	}
	for _, tt := range tests {
		if got := documentSavePath(tt.selected, tt.suggested); got != tt.want {
			t.Errorf("documentSavePath(%q, %q) = %q, want %q", tt.selected, tt.suggested, got, tt.want)
		}
	}
}

func TestDocumentSaveAsAddsPDFExtensionAndKeepsNoOverwrite(t *testing.T) {
	a, _, _ := testApp(t)
	dir := t.TempDir()
	selected := filepath.Join(dir, "signed.v2")
	a.documentDialog()
	a.documents.dialog = &fakeDocumentDialog{savePath: selected}
	data := []byte("%PDF-1.7\nsynthetic signed PDF bytes")
	req := func() *httptest.ResponseRecorder {
		return documentRequest(t, a, http.MethodPost, "/api/documents/save-as", map[string]string{
			"name": "source.PDF", "content": base64.StdEncoding.EncodeToString(data),
		})
	}
	first := req()
	if first.Code != http.StatusOK {
		t.Fatalf("save response = %d %s", first.Code, first.Body)
	}
	response := decodeDocumentResponse(t, first)
	wantPath := selected + ".pdf"
	if response["path"] != wantPath {
		t.Fatalf("saved path = %v, want %s", response["path"], wantPath)
	}
	if _, err := os.Stat(selected); !os.IsNotExist(err) {
		t.Fatalf("extensionless path unexpectedly exists: %v", err)
	}
	got, err := os.ReadFile(wantPath)
	if err != nil || !bytes.Equal(got, data) {
		t.Fatalf("saved bytes = %q, err %v", got, err)
	}
	if err := os.WriteFile(wantPath, []byte("collision original"), 0600); err != nil {
		t.Fatal(err)
	}
	second := req()
	if second.Code < 400 || !strings.Contains(second.Body.String(), "already exists") {
		t.Fatalf("collision response = %d %s", second.Code, second.Body)
	}
	got, err = os.ReadFile(wantPath)
	if err != nil || string(got) != "collision original" {
		t.Fatalf("collision target changed: %q, err %v", got, err)
	}
}

func TestDocumentDialogCommandUsesVisibleOwnedPickerAndBoundedChild(t *testing.T) {
	cmd := newDocumentDialogCommand(context.Background(), "$d=New-Object System.Windows.Forms.OpenFileDialog; $d.ShowDialog($owner)")
	if cmd.SysProcAttr == nil || cmd.SysProcAttr.HideWindow || cmd.SysProcAttr.CreationFlags != windows.CREATE_NO_WINDOW {
		t.Fatalf("PowerShell process attributes = %#v", cmd.SysProcAttr)
	}
	if cmd.WaitDelay != documentDialogWaitDelay || documentDialogTimeout <= 0 {
		t.Fatalf("dialog bounds = timeout %s, wait delay %s", documentDialogTimeout, cmd.WaitDelay)
	}
	script := cmd.Args[len(cmd.Args)-1]
	for _, expected := range []string{
		"$owner.ShowInTaskbar=$true",
		"$owner.Opacity=0",
		"$owner.Show()",
		"$owner.Activate()",
		"$d.ShowDialog($owner)",
		"finally",
		"$d.Dispose()",
		"$owner.Close()",
		"$owner.Dispose()",
	} {
		if !strings.Contains(script, expected) {
			t.Errorf("dialog script lacks %q", expected)
		}
	}
	if strings.Contains(script, "$d.ShowDialog()") {
		t.Fatal("dialog is not owned by the visible form")
	}
}

func TestDocumentDialogOutputPreservesUnicodeAndCancellation(t *testing.T) {
	want := `C:\Users\李雷\文档\résumé.txt`
	got, err := parseDocumentDialogOutput([]byte("\ufeff" + want + "\r\n"))
	if err != nil || got != want {
		t.Fatalf("dialog output = %q, %v; want %q", got, err, want)
	}
	if _, err := parseDocumentDialogOutput(nil); !errors.Is(err, errDocumentCancelled) {
		t.Fatalf("empty dialog output error = %v, want cancellation", err)
	}
}

func TestDocumentDialogTimeoutErrorIsActionable(t *testing.T) {
	err := documentDialogCommandError(context.DeadlineExceeded, errors.New("process killed"))
	for _, expected := range []string{"timed out", "was closed", "try again"} {
		if !strings.Contains(err.Error(), expected) {
			t.Errorf("timeout message %q lacks %q", err, expected)
		}
	}
	commandErr := errors.New("powershell failed")
	if got := documentDialogCommandError(nil, commandErr); !errors.Is(got, commandErr) {
		t.Fatalf("command failure %v does not wrap %v", got, commandErr)
	}
}

func TestDocumentOpenGrantAndRecentReopenPersist(t *testing.T) {
	state := filepath.Join(t.TempDir(), "state")
	a, err := Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	selected := filepath.Join(t.TempDir(), "sample.bin")
	want := []byte{0, 1, 2, 255, '\n'}
	if err := os.WriteFile(selected, want, 0600); err != nil {
		t.Fatal(err)
	}
	a.documentDialog()
	a.documents.dialog = &fakeDocumentDialog{openPath: selected}
	opened := decodeDocumentResponse(t, documentRequest(t, a, http.MethodPost, "/api/documents/open", nil))
	if opened["name"] != "sample.bin" || opened["mimeType"] == nil {
		t.Fatalf("unexpected open result: %#v", opened)
	}
	content, err := base64.StdEncoding.DecodeString(opened["content"].(string))
	if err != nil || !bytes.Equal(content, want) {
		t.Fatalf("binary content = %v, %v", content, err)
	}
	id := opened["documentId"].(string)
	recent := decodeDocumentResponse(t, documentRequest(t, a, http.MethodGet, "/api/documents/recent", nil))
	if len(recent["documents"].([]any)) != 1 {
		t.Fatalf("recent = %#v", recent)
	}
	a.Close()
	a, err = Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	a.documentDialog()
	a.documents.dialog = &fakeDocumentDialog{}
	reopened := decodeDocumentResponse(t, documentRequest(t, a, http.MethodPost, "/api/documents/recent/"+id+"/open", nil))
	if reopened["documentId"] == id {
		t.Fatal("reopen should issue a fresh file-scoped grant")
	}
	content, err = base64.StdEncoding.DecodeString(reopened["content"].(string))
	if err != nil || !bytes.Equal(content, want) {
		t.Fatalf("reopened content = %v, %v", content, err)
	}
}

func TestDocumentSaveAsUsesExclusiveCreateAndBasename(t *testing.T) {
	a, _, _ := testApp(t)
	existing := filepath.Join(t.TempDir(), "taken.txt")
	if err := os.WriteFile(existing, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	dialog := &fakeDocumentDialog{savePath: existing}
	a.documentDialog()
	a.documents.dialog = dialog
	encoded := base64.StdEncoding.EncodeToString([]byte("draft"))
	w := documentRequest(t, a, http.MethodPost, "/api/documents/save-as", map[string]string{"name": `C:\fake\draft.txt`, "content": encoded})
	if w.Code < 400 {
		t.Fatalf("save over existing file = %d %s", w.Code, w.Body.String())
	}
	if dialog.suggest != "draft.txt" {
		t.Fatalf("dialog suggestion = %q", dialog.suggest)
	}
	b, err := os.ReadFile(existing)
	if err != nil || string(b) != "keep" {
		t.Fatalf("existing file = %q, %v", b, err)
	}
	created := filepath.Join(t.TempDir(), "draft.txt")
	dialog.savePath = created
	w = documentRequest(t, a, http.MethodPost, "/api/documents/save-as", map[string]string{"name": "draft.txt", "content": encoded})
	result := decodeDocumentResponse(t, w)
	if result["name"] != "draft.txt" || result["documentId"] == "" {
		t.Fatalf("save result = %#v", result)
	}
	b, err = os.ReadFile(created)
	if err != nil || string(b) != "draft" {
		t.Fatalf("created file = %q, %v", b, err)
	}
}

func TestDocumentResponsesExposeCanonicalPath(t *testing.T) {
	a, _, _ := testApp(t)
	root := t.TempDir()
	sub := filepath.Join(root, "sub")
	if err := os.MkdirAll(sub, 0700); err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(sub, "report.txt")
	want := []byte("canonical path content")
	if err := os.WriteFile(source, want, 0600); err != nil {
		t.Fatal(err)
	}
	canonical, err := filepath.EvalSymlinks(source)
	if err != nil {
		t.Fatal(err)
	}
	selected := filepath.Join(sub, "..", "sub", "report.txt")
	a.documentDialog()
	a.documents.dialog = &fakeDocumentDialog{openPath: selected}
	opened := decodeDocumentResponse(t, documentRequest(t, a, http.MethodPost, "/api/documents/open", nil))
	openedPath, _ := opened["path"].(string)
	if openedPath != canonical {
		t.Fatalf("open path = %q, want %q", openedPath, canonical)
	}
	id := opened["documentId"].(string)

	recent := decodeDocumentResponse(t, documentRequest(t, a, http.MethodGet, "/api/documents/recent", nil))
	entries, ok := recent["documents"].([]any)
	if !ok || len(entries) != 1 {
		t.Fatalf("recent = %#v", recent)
	}
	record, ok := entries[0].(map[string]any)
	if !ok {
		t.Fatalf("recent record = %#v", entries[0])
	}
	if record["path"] != canonical {
		t.Fatalf("recent path = %v, want %q", record["path"], canonical)
	}
	if record["name"] != "report.txt" {
		t.Fatalf("recent name = %v", record["name"])
	}

	reopened := decodeDocumentResponse(t, documentRequest(t, a, http.MethodPost, "/api/documents/recent/"+id+"/open", nil))
	if reopened["path"] != canonical {
		t.Fatalf("reopen path = %v, want %q", reopened["path"], canonical)
	}
	content, err := base64.StdEncoding.DecodeString(reopened["content"].(string))
	if err != nil || !bytes.Equal(content, want) {
		t.Fatalf("reopened content = %q, err %v", content, err)
	}
	if reopened["documentId"] == id {
		t.Fatal("reopen should issue a fresh file-scoped grant")
	}

	target := filepath.Join(t.TempDir(), "saved.txt")
	a.documents.dialog = &fakeDocumentDialog{savePath: target}
	saved := decodeDocumentResponse(t, documentRequest(t, a, http.MethodPost, "/api/documents/save-as", map[string]string{
		"name": "saved.txt", "content": base64.StdEncoding.EncodeToString([]byte("saved body")),
	}))
	savedPath, _ := saved["path"].(string)
	if savedPath == "" {
		t.Fatalf("save-as path missing: %#v", saved)
	}
	savedCanonical, err := filepath.EvalSymlinks(target)
	if err != nil {
		t.Fatal(err)
	}
	if savedPath != savedCanonical {
		t.Fatalf("save-as path = %q, want %q", savedPath, savedCanonical)
	}
	body, err := os.ReadFile(savedPath)
	if err != nil || string(body) != "saved body" {
		t.Fatalf("saved file = %q, err %v", body, err)
	}
	info, err := os.Lstat(savedPath)
	if err != nil || !info.Mode().IsRegular() {
		t.Fatalf("saved path is not the regular file that was written: %v %v", info, err)
	}
	again := documentRequest(t, a, http.MethodPost, "/api/documents/save-as", map[string]string{
		"name": "saved.txt", "content": base64.StdEncoding.EncodeToString([]byte("second body")),
	})
	if again.Code < 400 {
		t.Fatalf("save over an existing destination succeeded: %d %s", again.Code, again.Body.String())
	}
	if _, ok := decodeDocumentResponse(t, again)["path"]; ok {
		t.Fatalf("failed save reported a path: %s", again.Body.String())
	}
	body, err = os.ReadFile(savedPath)
	if err != nil || string(body) != "saved body" {
		t.Fatalf("existing destination changed: %q, err %v", body, err)
	}
}

func TestDocumentSaveAsFailurePathsPreserveSourceAndHidePartialOutput(t *testing.T) {
	tests := []struct {
		name      string
		faults    faultDocumentSaveOps
		wantError string
	}{
		{name: "read-only destination directory", faults: faultDocumentSaveOps{createErr: os.ErrPermission}, wantError: "create temporary document"},
		{name: "locked destination", faults: faultDocumentSaveOps{linkErr: os.ErrPermission}, wantError: "permission denied"},
		{name: "interrupted write", faults: faultDocumentSaveOps{writeErr: io.ErrUnexpectedEOF}, wantError: "write document"},
		{name: "insufficient disk", faults: faultDocumentSaveOps{writeErr: syscall.ENOSPC}, wantError: "write document"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			a, _, _ := testApp(t)
			root := t.TempDir()
			source := filepath.Join(root, "source.txt")
			if err := os.WriteFile(source, []byte("original source"), 0600); err != nil {
				t.Fatal(err)
			}
			target := filepath.Join(root, "new.txt")
			a.documentDialog()
			a.documents.dialog = &fakeDocumentDialog{savePath: target}
			a.documents.saveOps = tt.faults
			encoded := base64.StdEncoding.EncodeToString([]byte("replacement document content"))
			w := documentRequest(t, a, http.MethodPost, "/api/documents/save-as", map[string]string{"name": "new.txt", "content": encoded})
			if w.Code < 400 || !strings.Contains(w.Body.String(), tt.wantError) {
				t.Fatalf("save failure response = %d %s", w.Code, w.Body)
			}
			if _, err := os.Stat(target); !os.IsNotExist(err) {
				t.Fatalf("failed save exposed a destination file: %v", err)
			}
			matches, err := filepath.Glob(filepath.Join(root, ".lile-save-*.tmp"))
			if err != nil || len(matches) != 0 {
				t.Fatalf("failed save left temporary files %v (err %v)", matches, err)
			}
			got, err := os.ReadFile(source)
			if err != nil || string(got) != "original source" {
				t.Fatalf("source file changed: %q, err %v", got, err)
			}
		})
	}
}

func TestDocumentSaveAsLockedExistingTargetPreservesItsContents(t *testing.T) {
	a, _, _ := testApp(t)
	target := filepath.Join(t.TempDir(), "locked.txt")
	if err := os.WriteFile(target, []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	a.documentDialog()
	a.documents.dialog = &fakeDocumentDialog{savePath: target}
	w := documentRequest(t, a, http.MethodPost, "/api/documents/save-as", map[string]string{
		"name": "locked.txt", "content": base64.StdEncoding.EncodeToString([]byte("new")),
	})
	if w.Code < 400 || !strings.Contains(w.Body.String(), "already exists") {
		t.Fatalf("conflict response = %d %s", w.Code, w.Body)
	}
	got, err := os.ReadFile(target)
	if err != nil || string(got) != "original" {
		t.Fatalf("existing target changed: %q, err %v", got, err)
	}
}

func TestDocumentReadOnlySourceRemainsUntouchedOnSaveAsConflict(t *testing.T) {
	a, _, _ := testApp(t)
	source := filepath.Join(t.TempDir(), "protected.txt")
	want := []byte("protected original")
	if err := os.WriteFile(source, want, 0400); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(source, 0400); err != nil {
		t.Fatal(err)
	}
	a.documentDialog()
	a.documents.dialog = &fakeDocumentDialog{openPath: source, savePath: source}
	opened := decodeDocumentResponse(t, documentRequest(t, a, http.MethodPost, "/api/documents/open", nil))
	content, err := base64.StdEncoding.DecodeString(opened["content"].(string))
	if err != nil || !bytes.Equal(content, want) {
		t.Fatalf("read-only content = %q, err %v", content, err)
	}
	w := documentRequest(t, a, http.MethodPost, "/api/documents/save-as", map[string]string{
		"name": "protected.txt", "content": base64.StdEncoding.EncodeToString([]byte("new content")),
	})
	if w.Code < 400 {
		t.Fatalf("save over read-only source succeeded: %d %s", w.Code, w.Body)
	}
	got, err := os.ReadFile(source)
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("read-only source changed: %q, err %v", got, err)
	}
}

func TestDocumentRecentsAreBoundedAndCancelDoesNotChangeHistory(t *testing.T) {
	a, _, h := testApp(t)
	root := t.TempDir()
	d := &fakeDocumentDialog{}
	a.documentDialog()
	a.documents.dialog = d
	history := func(n int) []documentRecord {
		t.Helper()
		var result struct{ Documents []documentRecord }
		w := request(t, h, "GET", "/api/documents/recent", nil)
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil || result.Documents == nil || len(result.Documents) != n {
			t.Fatalf("expected %d recent files: %s", n, w.Body)
		}
		return result.Documents
	}
	history(0)
	for _, name := range []string{"one", "two", "three", "four", "five", "six", "six"} {
		d.openPath = filepath.Join(root, name+".txt")
		if err := os.WriteFile(d.openPath, []byte(name), 0600); err != nil {
			t.Fatal(err)
		}
		if w := request(t, h, "POST", "/api/documents/open", nil); w.Code != 200 {
			t.Fatal(w.Body.String())
		}
	}
	recent := history(5)
	if recent[0].Name != "six.txt" || recent[4].Name != "two.txt" {
		t.Fatal(recent)
	}
	d.openErr, d.saveErr = errDocumentCancelled, errDocumentCancelled
	for _, op := range []string{"open", "save-as"} {
		w := request(t, h, "POST", "/api/documents/"+op, object{"name": "new.txt"})
		if w.Code != 200 || !bytes.Contains(w.Body.Bytes(), []byte(`"cancelled":true`)) {
			t.Fatalf("cancel %s: %s", op, w.Body)
		}
	}
	if history(5)[0].ID != recent[0].ID {
		t.Fatal("cancel changed history")
	}
	if err := os.Remove(d.openPath); err != nil {
		t.Fatal(err)
	}
	w := request(t, h, "POST", "/api/documents/recent/"+recent[0].ID+"/open", nil)
	if w.Code != 400 {
		t.Fatal("missing file should require a new selection")
	}
	history(4)
}

func TestDocumentRecentsUseInsertionOrderAcrossTimestampPrecisionAndReopen(t *testing.T) {
	a, _, _ := testApp(t)
	root := t.TempDir()
	exactSecond := time.Date(2025, time.January, 2, 3, 4, 5, 0, time.UTC)
	files := map[string]string{}
	remember := func(name string, modified time.Time) {
		t.Helper()
		path := filepath.Join(root, name+".txt")
		if err := os.WriteFile(path, []byte(name), 0600); err != nil {
			t.Fatal(err)
		}
		files[name] = path
		if _, err := a.rememberDocument(path, modified); err != nil {
			t.Fatal(err)
		}
	}
	history := func() []documentRecord {
		t.Helper()
		recent, err := a.recentDocuments()
		if err != nil {
			t.Fatal(err)
		}
		return recent
	}
	assertOrder := func(want ...string) {
		t.Helper()
		recent := history()
		if len(recent) != len(want) {
			t.Fatalf("expected %d recent files, got %d", len(want), len(recent))
		}
		for i, name := range want {
			if recent[i].Name != name+".txt" {
				t.Fatalf("recent[%d] = %q, want %q", i, recent[i].Name, name+".txt")
			}
		}
	}

	remember("exact", exactSecond)
	remember("fractional", exactSecond.Add(123*time.Millisecond))
	assertOrder("fractional", "exact")
	remember("same-time-first", exactSecond.Add(10*time.Second))
	remember("same-time-second", exactSecond.Add(10*time.Second))
	remember("clock-back", exactSecond.Add(-time.Second))
	assertOrder("clock-back", "same-time-second", "same-time-first", "fractional", "exact")
	if _, err := a.rememberDocument(files["exact"], exactSecond.Add(-3*time.Second)); err != nil {
		t.Fatal(err)
	}
	assertOrder("exact", "clock-back", "same-time-second", "same-time-first", "fractional")
	remember("later", exactSecond.Add(2*time.Second))
	assertOrder("later", "exact", "clock-back", "same-time-second", "same-time-first")
	remember("next", exactSecond.Add(-2*time.Second))
	remember("last", exactSecond.Add(-4*time.Second))
	assertOrder("last", "next", "later", "exact", "clock-back")
}
