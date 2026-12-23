package server

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestReportsSaveRejectsSameLengthSameTimeEdit(t *testing.T) {
	a, _, h := testApp(t)
	root := reportWorkspace(t, a)
	ledger := filepath.Join(root, "ledger.csv")
	reportWriteFile(t, ledger, "aaaa")
	res := reportScanCall(t, h, root)
	var scan reportScanResponse
	if err := json.Unmarshal(res.Body.Bytes(), &scan); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(ledger)
	if err != nil {
		t.Fatal(err)
	}
	// The same number of bytes, written back and with the same timestamp.
	reportWriteFile(t, ledger, "bbbb")
	if err = os.Chtimes(ledger, before.ModTime(), before.ModTime()); err != nil {
		t.Fatal(err)
	}
	after, err := os.Stat(ledger)
	if err != nil {
		t.Fatal(err)
	}
	if after.Size() != before.Size() || !after.ModTime().Equal(before.ModTime()) {
		t.Fatalf("the test did not keep the size and time: %v %v", before, after)
	}
	workbook := base64.StdEncoding.EncodeToString(reportWorkbook(t, false))
	stale := reportSaveCall(t, h, root, scan.Snapshot, "summary.xlsx", workbook)
	if stale.Code == http.StatusOK {
		t.Fatalf("an edited file was accepted: %s", stale.Body)
	}
	if !strings.Contains(reportError(t, stale.Body.String()), "changed since the scan") {
		t.Fatalf("stale error = %s", stale.Body)
	}
}

func TestReportsSaveRejectsPathChanges(t *testing.T) {
	a, _, h := testApp(t)
	root := reportWorkspace(t, a)
	reportWriteFile(t, filepath.Join(root, "ledger.csv"), "name,amount\nx,1\n")
	res := reportScanCall(t, h, root)
	var scan reportScanResponse
	if err := json.Unmarshal(res.Body.Bytes(), &scan); err != nil {
		t.Fatal(err)
	}
	workbook := base64.StdEncoding.EncodeToString(reportWorkbook(t, false))
	if err := os.Rename(filepath.Join(root, "ledger.csv"), filepath.Join(root, "ledger2.csv")); err != nil {
		t.Fatal(err)
	}
	renamed := reportSaveCall(t, h, root, scan.Snapshot, "summary.xlsx", workbook)
	if renamed.Code == http.StatusOK {
		t.Fatalf("a renamed file was accepted: %s", renamed.Body)
	}
	// A new file in the workspace is a change too.
	res = reportScanCall(t, h, root)
	if err := json.Unmarshal(res.Body.Bytes(), &scan); err != nil {
		t.Fatal(err)
	}
	reportWriteFile(t, filepath.Join(root, "extra.csv"), "a,b\n")
	added := reportSaveCall(t, h, root, scan.Snapshot, "summary.xlsx", workbook)
	if added.Code == http.StatusOK {
		t.Fatalf("a new file was accepted: %s", added.Body)
	}
}

func TestReportsSaveRejectsChangedIssue(t *testing.T) {
	a, _, h := testApp(t)
	root := reportWorkspace(t, a)
	broken := filepath.Join(root, "broken.xlsx")
	reportWriteFile(t, broken, "not a zip at all")
	res := reportScanCall(t, h, root)
	var scan reportScanResponse
	if err := json.Unmarshal(res.Body.Bytes(), &scan); err != nil {
		t.Fatal(err)
	}
	for _, file := range scan.Files {
		if file.Path == "broken.xlsx" && file.Issue == "" {
			t.Fatal("the broken workbook was not reported as an issue")
		}
	}
	// The same path now holds a valid document, so the captured issue changed.
	reportWriteFile(t, broken, string(reportWorkbook(t, false)))
	changed := reportSaveCall(t, h, root, scan.Snapshot, "summary.xlsx", base64.StdEncoding.EncodeToString(reportWorkbook(t, false)))
	if changed.Code == http.StatusOK {
		t.Fatalf("a changed issue was accepted: %s", changed.Body)
	}
}

func TestReportsSnapshotRejectedAfterRestart(t *testing.T) {
	state := filepath.Join(t.TempDir(), "state")
	a, err := Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	root := reportWorkspace(t, a)
	reportWriteFile(t, filepath.Join(root, "ledger.csv"), "name,amount\nx,1\n")
	res := reportScanCall(t, a.Handler(nil), root)
	if res.Code != http.StatusOK {
		t.Fatalf("scan status = %d: %s", res.Code, res.Body)
	}
	var scan reportScanResponse
	if err = json.Unmarshal(res.Body.Bytes(), &scan); err != nil {
		t.Fatal(err)
	}
	a.Close()
	b, err := Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	workbook := base64.StdEncoding.EncodeToString(reportWorkbook(t, false))
	after := reportSaveCall(t, b.Handler(nil), root, scan.Snapshot, "summary.xlsx", workbook)
	if after.Code == http.StatusOK {
		t.Fatalf("a scan from before the restart was accepted: %s", after.Body)
	}
	if !strings.Contains(reportError(t, after.Body.String()), "unknown or expired") {
		t.Fatalf("restart error = %s", after.Body)
	}
	if _, err = os.Stat(filepath.Join(root, reportDirName, "summary.xlsx")); err == nil {
		t.Fatal("the report was published after the restart")
	}
}

func TestReportsSnapshotRetentionIsBounded(t *testing.T) {
	a, _, h := testApp(t)
	root := reportWorkspace(t, a)
	reportWriteFile(t, filepath.Join(root, "ledger.csv"), "name,amount\nx,1\n")
	first := reportScanCall(t, h, root)
	var firstScan reportScanResponse
	if err := json.Unmarshal(first.Body.Bytes(), &firstScan); err != nil {
		t.Fatal(err)
	}
	last := firstScan
	for i := 0; i < reportMaxSnapshots; i++ {
		res := reportScanCall(t, h, root)
		if res.Code != http.StatusOK {
			t.Fatalf("scan status = %d: %s", res.Code, res.Body)
		}
		last = reportScanResponse{}
		if err := json.Unmarshal(res.Body.Bytes(), &last); err != nil {
			t.Fatal(err)
		}
	}
	workbook := base64.StdEncoding.EncodeToString(reportWorkbook(t, false))
	evicted := reportSaveCall(t, h, root, firstScan.Snapshot, "summary.xlsx", workbook)
	if evicted.Code == http.StatusOK {
		t.Fatalf("an evicted snapshot was accepted: %s", evicted.Body)
	}
	live := reportSaveCall(t, h, root, last.Snapshot, "summary.xlsx", workbook)
	if live.Code != http.StatusOK {
		t.Fatalf("the newest snapshot was refused: %s", live.Body)
	}
}

func TestReportsSnapshotRetentionUsesInsertionOrderForEqualTimestamps(t *testing.T) {
	a, _, _ := testApp(t)
	created := time.Unix(1_800_000_000, 0).UTC()
	for i := 0; i <= reportMaxSnapshots; i++ {
		a.storeReportSnapshot(reportSnapshot{ID: fmt.Sprintf("snapshot-%02d", i), Created: created})
	}
	if _, err := a.reportSnapshotByID("snapshot-00"); err == nil {
		t.Fatal("oldest inserted snapshot was retained when timestamps were equal")
	}
	if _, err := a.reportSnapshotByID(fmt.Sprintf("snapshot-%02d", reportMaxSnapshots)); err != nil {
		t.Fatalf("newest inserted snapshot was evicted when timestamps were equal: %v", err)
	}
}

func TestReportsPublishLeavesNoTemporaryFile(t *testing.T) {
	a, _, h := testApp(t)
	root := reportWorkspace(t, a)
	reportWriteFile(t, filepath.Join(root, "ledger.csv"), "name,amount\nx,1\n")
	res := reportScanCall(t, h, root)
	var scan reportScanResponse
	if err := json.Unmarshal(res.Body.Bytes(), &scan); err != nil {
		t.Fatal(err)
	}
	workbook := base64.StdEncoding.EncodeToString(reportWorkbook(t, false))
	if saved := reportSaveCall(t, h, root, scan.Snapshot, "summary.xlsx", workbook); saved.Code != http.StatusOK {
		t.Fatalf("save status = %d: %s", saved.Code, saved.Body)
	}
	if repeated := reportSaveCall(t, h, root, scan.Snapshot, "summary.xlsx", workbook); repeated.Code == http.StatusOK {
		t.Fatalf("a duplicate publish was accepted: %s", repeated.Body)
	}
	entries, err := os.ReadDir(filepath.Join(root, reportDirName))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.Name() != "summary.xlsx" {
			t.Fatalf("the output folder kept %q", entry.Name())
		}
	}
}

func TestReportsRefusesLinkedOutputFolder(t *testing.T) {
	a, _, h := testApp(t)
	root := reportWorkspace(t, a)
	reportWriteFile(t, filepath.Join(root, "ledger.csv"), "name,amount\nx,1\n")
	elsewhere := filepath.Join(t.TempDir(), "elsewhere")
	if err := os.Mkdir(elsewhere, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(elsewhere, filepath.Join(root, reportDirName)); err != nil {
		t.Skipf("links are not available here: %v", err)
	}
	res := reportScanCall(t, h, root)
	var scan reportScanResponse
	if err := json.Unmarshal(res.Body.Bytes(), &scan); err != nil {
		t.Fatal(err)
	}
	workbook := base64.StdEncoding.EncodeToString(reportWorkbook(t, false))
	linked := reportSaveCall(t, h, root, scan.Snapshot, "summary.xlsx", workbook)
	if linked.Code == http.StatusOK {
		t.Fatalf("a linked output folder was accepted: %s", linked.Body)
	}
	if _, err := os.Stat(filepath.Join(elsewhere, "summary.xlsx")); err == nil {
		t.Fatal("the report was written through the link")
	}
}

func TestReportsUndoRefusesLinkedOutputFolder(t *testing.T) {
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
	if err := os.Symlink(kept, filepath.Join(root, reportDirName)); err != nil {
		t.Skipf("links are not available here: %v", err)
	}
	undo := request(t, h, http.MethodPost, "/api/reports/undo", map[string]string{"workspace": root, "path": result.Path})
	if undo.Code == http.StatusOK {
		t.Fatalf("an undo through a linked folder was accepted: %s", undo.Body)
	}
	if _, err := os.Stat(filepath.Join(kept, "summary.xlsx")); err != nil {
		t.Fatalf("the published file was removed: %v", err)
	}
}
