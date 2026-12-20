package server

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"
)

// A folder that is not a folder is refused, the same way a link is refused.
func TestReportsRefusesOutputFolderThatIsNotAFolder(t *testing.T) {
	a, _, h := testApp(t)
	root := reportWorkspace(t, a)
	reportWriteFile(t, filepath.Join(root, "ledger.csv"), "name,amount\nx,1\n")
	reportWriteFile(t, filepath.Join(root, reportDirName), "not a folder")
	res := reportScanCall(t, h, root)
	var scan reportScanResponse
	if err := json.Unmarshal(res.Body.Bytes(), &scan); err != nil {
		t.Fatal(err)
	}
	workbook := base64.StdEncoding.EncodeToString(reportWorkbook(t, false))
	refused := reportSaveCall(t, h, root, scan.Snapshot, "summary.xlsx", workbook)
	if refused.Code == http.StatusOK {
		t.Fatalf("a publish into a file was accepted: %s", refused.Body)
	}
	if _, err := os.Stat(filepath.Join(root, reportDirName, "summary.xlsx")); err == nil {
		t.Fatal("the report was published into a file")
	}
}

// A published report is kept when its folder is replaced behind our back.
func TestReportsUndoRefusesWhenOutputFolderChanged(t *testing.T) {
	a, _, h := testApp(t)
	root := reportWorkspace(t, a)
	reportWriteFile(t, filepath.Join(root, "ledger.csv"), "name,amount\nx,1\n")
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
	kept := filepath.Join(root, reportDirName+" old")
	if err := os.Rename(filepath.Join(root, reportDirName), kept); err != nil {
		t.Fatal(err)
	}
	reportWriteFile(t, filepath.Join(root, reportDirName), "not a folder")
	undo := request(t, h, http.MethodPost, "/api/reports/undo", map[string]string{"workspace": root, "path": result.Path})
	if undo.Code == http.StatusOK {
		t.Fatalf("an undo with a replaced folder was accepted: %s", undo.Body)
	}
	if _, err := os.Stat(filepath.Join(kept, "summary.xlsx")); err != nil {
		t.Fatalf("the published file was removed: %v", err)
	}
}
