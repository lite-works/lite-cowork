package server

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type reportScanResponse struct {
	Snapshot string `json:"snapshot"`
	Files    []struct {
		Path  string `json:"path"`
		Data  string `json:"data"`
		Issue string `json:"issue"`
	} `json:"files"`
}

type reportSaveResponse struct {
	Path string `json:"path"`
	Name string `json:"name"`
}

// reportWorkbook builds a minimal but structurally valid Office document.
func reportWorkbook(t *testing.T, word bool) []byte {
	t.Helper()
	var buf bytes.Buffer
	writer := zip.NewWriter(&buf)
	add := func(name, body string) {
		file, err := writer.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = file.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	add("[Content_Types].xml", `<?xml version="1.0"?><Types/>`)
	add("_rels/.rels", `<?xml version="1.0"?><Relationships/>`)
	if word {
		add("word/document.xml", `<?xml version="1.0"?><document/>`)
	} else {
		add("xl/workbook.xml", `<?xml version="1.0"?><workbook/>`)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func reportWriteFile(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
}

// reportWorkspace registers a workspace and returns its canonical root.
func reportWorkspace(t *testing.T, a *App) string {
	t.Helper()
	root := filepath.Join(t.TempDir(), "project")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := a.add(root); err != nil {
		t.Fatal(err)
	}
	var canonical string
	if err := a.db.QueryRow("SELECT root FROM projects ORDER BY rowid DESC LIMIT 1").Scan(&canonical); err != nil {
		t.Fatal(err)
	}
	return canonical
}

func reportScanCall(t *testing.T, h http.Handler, workspace string) *httptest.ResponseRecorder {
	t.Helper()
	return request(t, h, http.MethodPost, "/api/reports/scan", map[string]string{"workspace": workspace})
}

func reportSaveCall(t *testing.T, h http.Handler, workspace, snapshot, name, data string) *httptest.ResponseRecorder {
	t.Helper()
	return request(t, h, http.MethodPost, "/api/reports/save", map[string]string{
		"workspace": workspace, "snapshot": snapshot, "name": name, "data": data,
	})
}

func reportError(t *testing.T, body string) string {
	t.Helper()
	var payload struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal([]byte(body), &payload); err != nil {
		t.Fatalf("response is not a JSON error: %s", body)
	}
	if payload.Error == "" {
		t.Fatalf("response has no error text: %s", body)
	}
	return payload.Error
}

func TestReportsScanReturnsContentIssuesAndSkipsHiddenPaths(t *testing.T) {
	a, _, h := testApp(t)
	root := reportWorkspace(t, a)
	reportWriteFile(t, filepath.Join(root, "ledger.csv"), "name,amount\nx,1\n")
	reportWriteFile(t, filepath.Join(root, "notes.md"), "# notes\n")
	reportWriteFile(t, filepath.Join(root, "photo.png"), "\x89PNG\r\n")
	reportWriteFile(t, filepath.Join(root, "broken.xlsx"), "not a zip at all")
	reportWriteFile(t, filepath.Join(root, "credentials.json"), "text")
	reportWriteFile(t, filepath.Join(root, "id_ed25519"), "text")
	reportWriteFile(t, filepath.Join(root, ".hidden.csv"), "a,b\n")
	reportWriteFile(t, filepath.Join(root, "node_modules", "dep.csv"), "a,b\n")
	reportWriteFile(t, filepath.Join(root, reportDirName, "old.xlsx"), "old")

	res := reportScanCall(t, h, root)
	if res.Code != http.StatusOK {
		t.Fatalf("scan status = %d: %s", res.Code, res.Body)
	}
	var scan reportScanResponse
	if err := json.Unmarshal(res.Body.Bytes(), &scan); err != nil {
		t.Fatal(err)
	}
	if scan.Snapshot == "" {
		t.Fatal("scan returned no snapshot")
	}
	files := map[string]struct {
		data  string
		issue string
	}{}
	for _, file := range scan.Files {
		files[file.Path] = struct {
			data  string
			issue string
		}{file.Data, file.Issue}
	}
	if files["ledger.csv"].data == "" {
		t.Fatalf("ledger.csv was not returned: %+v", scan.Files)
	}
	decoded, err := base64.StdEncoding.DecodeString(files["ledger.csv"].data)
	if err != nil || string(decoded) != "name,amount\nx,1\n" {
		t.Fatalf("ledger.csv data = %q err %v", decoded, err)
	}
	if !strings.Contains(files["photo.png"].issue, "unsupported") {
		t.Fatalf("photo.png issue = %q", files["photo.png"].issue)
	}
	if !strings.Contains(files["broken.xlsx"].issue, "Office document") {
		t.Fatalf("broken.xlsx issue = %q", files["broken.xlsx"].issue)
	}
	for _, hidden := range []string{"credentials.json", "id_ed25519", ".hidden.csv", "node_modules/dep.csv", reportDirName + "/old.xlsx"} {
		if _, ok := files[hidden]; ok {
			t.Fatalf("hidden path %q was reported: %+v", hidden, scan.Files)
		}
	}
}

func TestReportsSavePublishesWithoutOverwriteAndUndo(t *testing.T) {
	a, _, h := testApp(t)
	root := reportWorkspace(t, a)
	reportWriteFile(t, filepath.Join(root, "ledger.csv"), "name,amount\nx,1\n")
	res := reportScanCall(t, h, root)
	if res.Code != http.StatusOK {
		t.Fatalf("scan status = %d: %s", res.Code, res.Body)
	}
	var scan reportScanResponse
	if err := json.Unmarshal(res.Body.Bytes(), &scan); err != nil {
		t.Fatal(err)
	}
	workbook := base64.StdEncoding.EncodeToString(reportWorkbook(t, false))
	saved := reportSaveCall(t, h, root, scan.Snapshot, "summary.xlsx", workbook)
	if saved.Code != http.StatusOK {
		t.Fatalf("save status = %d: %s", saved.Code, saved.Body)
	}
	var result reportSaveResponse
	if err := json.Unmarshal(saved.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	expected := filepath.Join(root, reportDirName, "summary.xlsx")
	if result.Path != expected || result.Name != "summary.xlsx" {
		t.Fatalf("save response = %+v, want %s", result, expected)
	}
	body, err := os.ReadFile(result.Path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(body, reportWorkbook(t, false)) {
		t.Fatal("published bytes differ from the submitted document")
	}
	// A second publish of the same name must not overwrite the first file.
	again := reportSaveCall(t, h, root, scan.Snapshot, "summary.xlsx", workbook)
	if again.Code == http.StatusOK {
		t.Fatalf("duplicate publish was accepted: %s", again.Body)
	}
	if !strings.Contains(reportError(t, again.Body.String()), "already exists") {
		t.Fatalf("duplicate publish error = %s", again.Body)
	}
	kept, err := os.ReadFile(result.Path)
	if err != nil || !bytes.Equal(kept, body) {
		t.Fatal("the published file was changed by a rejected publish")
	}
	// The reserved folder stays out of the scan, so the snapshot still stands.
	second := reportSaveCall(t, h, root, scan.Snapshot, "second.xlsx", workbook)
	if second.Code != http.StatusOK {
		t.Fatalf("second publish status = %d: %s", second.Code, second.Body)
	}
	undo := request(t, h, http.MethodPost, "/api/reports/undo", map[string]string{"workspace": root, "path": result.Path})
	if undo.Code != http.StatusOK || !strings.Contains(undo.Body.String(), `"ok":true`) {
		t.Fatalf("undo status = %d: %s", undo.Code, undo.Body)
	}
	if _, err = os.Stat(result.Path); !os.IsNotExist(err) {
		t.Fatalf("undo left the published file behind: %v", err)
	}
	repeated := request(t, h, http.MethodPost, "/api/reports/undo", map[string]string{"workspace": root, "path": result.Path})
	if repeated.Code == http.StatusOK {
		t.Fatalf("undo of an unknown report was accepted: %s", repeated.Body)
	}
}

func TestReportsRejectStaleSnapshotTraversalAndBadPayload(t *testing.T) {
	a, _, h := testApp(t)
	root := reportWorkspace(t, a)
	reportWriteFile(t, filepath.Join(root, "ledger.csv"), "name,amount\nx,1\n")
	res := reportScanCall(t, h, root)
	var scan reportScanResponse
	if err := json.Unmarshal(res.Body.Bytes(), &scan); err != nil {
		t.Fatal(err)
	}
	workbook := base64.StdEncoding.EncodeToString(reportWorkbook(t, false))

	// A name that leaves the workspace is refused.
	escape := reportSaveCall(t, h, root, scan.Snapshot, "../escape.xlsx", workbook)
	if escape.Code == http.StatusOK {
		t.Fatalf("traversal name was accepted: %s", escape.Body)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(root), "escape.xlsx")); err == nil {
		t.Fatal("a file was written outside the workspace")
	}
	// Only report document types are published.
	badType := reportSaveCall(t, h, root, scan.Snapshot, "summary.pdf", workbook)
	if badType.Code == http.StatusOK {
		t.Fatalf("unsupported report type was accepted: %s", badType.Body)
	}
	// The payload must really be the document type it claims.
	notOffice := reportSaveCall(t, h, root, scan.Snapshot, "summary.xlsx", base64.StdEncoding.EncodeToString([]byte("plain text")))
	if notOffice.Code == http.StatusOK {
		t.Fatalf("a non document payload was accepted: %s", notOffice.Body)
	}
	// An unknown snapshot is refused.
	unknown := reportSaveCall(t, h, root, "not-a-snapshot", "summary.xlsx", workbook)
	if unknown.Code == http.StatusOK {
		t.Fatalf("an unknown snapshot was accepted: %s", unknown.Body)
	}
	// A new file in the workspace invalidates the scan.
	reportWriteFile(t, filepath.Join(root, "extra.csv"), "a,b\n")
	stale := reportSaveCall(t, h, root, scan.Snapshot, "summary.xlsx", workbook)
	if stale.Code == http.StatusOK {
		t.Fatalf("a stale snapshot was accepted: %s", stale.Body)
	}
	if !strings.Contains(reportError(t, stale.Body.String()), "changed since the scan") {
		t.Fatalf("stale error = %s", stale.Body)
	}
}

func TestReportsUndoKeepsExternalEditsAndSurvivesRestart(t *testing.T) {
	state := filepath.Join(t.TempDir(), "state")
	a, err := Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	root := reportWorkspace(t, a)
	reportWriteFile(t, filepath.Join(root, "ledger.csv"), "name,amount\nx,1\n")
	res := reportScanCall(t, a.Handler(nil), root)
	var scan reportScanResponse
	if err = json.Unmarshal(res.Body.Bytes(), &scan); err != nil {
		t.Fatal(err)
	}
	workbook := base64.StdEncoding.EncodeToString(reportWorkbook(t, false))
	saved := reportSaveCall(t, a.Handler(nil), root, scan.Snapshot, "summary.xlsx", workbook)
	if saved.Code != http.StatusOK {
		t.Fatalf("save status = %d: %s", saved.Code, saved.Body)
	}
	var result reportSaveResponse
	if err = json.Unmarshal(saved.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	a.Close()

	// The receipt survives a restart, so the publish can still be withdrawn.
	b, err := Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	undo := request(t, b.Handler(nil), http.MethodPost, "/api/reports/undo", map[string]string{"workspace": root, "path": result.Path})
	if undo.Code != http.StatusOK || !strings.Contains(undo.Body.String(), `"ok":true`) {
		t.Fatalf("undo after restart = %d: %s", undo.Code, undo.Body)
	}
	if _, err = os.Stat(result.Path); !os.IsNotExist(err) {
		t.Fatalf("undo after restart left the file behind: %v", err)
	}
}

func TestReportsUndoRefusesEditedFileAndUnknownPaths(t *testing.T) {
	a, _, h := testApp(t)
	root := reportWorkspace(t, a)
	reportWriteFile(t, filepath.Join(root, "ledger.csv"), "name,amount\nx,1\n")
	reportWriteFile(t, filepath.Join(root, "original.txt"), "keep me")
	res := reportScanCall(t, h, root)
	var scan reportScanResponse
	if err := json.Unmarshal(res.Body.Bytes(), &scan); err != nil {
		t.Fatal(err)
	}
	workbook := base64.StdEncoding.EncodeToString(reportWorkbook(t, false))
	saved := reportSaveCall(t, h, root, scan.Snapshot, "summary.xlsx", workbook)
	if saved.Code != http.StatusOK {
		t.Fatalf("save status = %d: %s", saved.Code, saved.Body)
	}
	var result reportSaveResponse
	if err := json.Unmarshal(saved.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	// An edit made outside the app is preserved.
	reportWriteFile(t, result.Path, "edited by hand")
	edited := request(t, h, http.MethodPost, "/api/reports/undo", map[string]string{"workspace": root, "path": result.Path})
	if edited.Code == http.StatusOK {
		t.Fatalf("undo of an edited file was accepted: %s", edited.Body)
	}
	body, err := os.ReadFile(result.Path)
	if err != nil || string(body) != "edited by hand" {
		t.Fatalf("the edited file was not preserved: %q %v", body, err)
	}
	// A file the app never published is never withdrawn.
	original := request(t, h, http.MethodPost, "/api/reports/undo", map[string]string{"workspace": root, "path": filepath.Join(root, "original.txt")})
	if original.Code == http.StatusOK {
		t.Fatalf("undo of an original file was accepted: %s", original.Body)
	}
	if body, err = os.ReadFile(filepath.Join(root, "original.txt")); err != nil || string(body) != "keep me" {
		t.Fatalf("an original file was removed: %q %v", body, err)
	}
}

func TestReportsRequireLocalHostAndPost(t *testing.T) {
	a, _, h := testApp(t)
	root := reportWorkspace(t, a)
	get := request(t, h, http.MethodGet, "/api/reports/scan?workspace="+root, nil)
	if get.Code == http.StatusOK {
		t.Fatalf("GET scan was accepted: %s", get.Body)
	}
	remote := httptest.NewRequest(http.MethodPost, "/api/reports/scan", strings.NewReader(`{"workspace":"x"}`))
	remote.RemoteAddr = "203.0.113.7:43210"
	remote.Host = "127.0.0.1"
	recorder := httptest.NewRecorder()
	h.ServeHTTP(recorder, remote)
	if recorder.Code == http.StatusOK {
		t.Fatalf("a remote scan was accepted: %s", recorder.Body)
	}
	if !strings.Contains(recorder.Body.String(), "Windows host only") {
		t.Fatalf("remote scan error = %s", recorder.Body)
	}
}

func TestReportsScanReportsOversizedFileAsIssue(t *testing.T) {
	a, _, h := testApp(t)
	root := reportWorkspace(t, a)
	big := filepath.Join(root, "big.csv")
	file, err := os.Create(big)
	if err != nil {
		t.Fatal(err)
	}
	if err = file.Truncate(reportMaxBytes + 1); err != nil {
		t.Fatal(err)
	}
	if err = file.Close(); err != nil {
		t.Fatal(err)
	}
	res := reportScanCall(t, h, root)
	if res.Code != http.StatusOK {
		t.Fatalf("scan status = %d: %s", res.Code, res.Body)
	}
	var scan reportScanResponse
	if err := json.Unmarshal(res.Body.Bytes(), &scan); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, entry := range scan.Files {
		if entry.Path != "big.csv" {
			continue
		}
		found = true
		if entry.Data != "" || !strings.Contains(entry.Issue, "exceeds") {
			t.Fatalf("big.csv = %+v", entry)
		}
	}
	if !found {
		t.Fatalf("the oversized file was not reported: %+v", scan.Files)
	}
}
