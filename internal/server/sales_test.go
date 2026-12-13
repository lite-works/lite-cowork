package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lile/internal/workspace"
)

func postSalesReport(t *testing.T, h http.Handler, id, workspaceID, path, previous string) *httptest.ResponseRecorder {
	t.Helper()
	body := map[string]string{"id": id, "workspace": workspaceID, "path": path}
	if previous != "" {
		body["previousTaskId"] = previous
	}
	return request(t, h, http.MethodPost, "/api/reports/sales", body)
}

func TestSalesReportExactDecimalAndRepeatAcrossRestart(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "state")
	root := filepath.Join(t.TempDir(), "project")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	sourcePath := filepath.Join(root, "sales.csv")
	if err := os.WriteFile(sourcePath, []byte("id,amount\na,10.00\nb,20.00\n"), 0600); err != nil {
		t.Fatal(err)
	}
	a, err := Open(stateDir, nil)
	if err != nil {
		t.Fatal(err)
	}
	p, err := a.add(root)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = a.db.Exec(`CREATE TABLE IF NOT EXISTS access_settings(key TEXT PRIMARY KEY, mode TEXT NOT NULL); INSERT INTO access_settings(key,mode) VALUES('mode','full')`); err != nil {
		t.Fatal(err)
	}
	h := a.Handler(nil)
	firstID := "e4e3df21-b942-44d3-948c-86a58377277d"
	w := postSalesReport(t, h, firstID, p.ID, "sales.csv", "")
	if w.Code != http.StatusOK {
		t.Fatalf("create report = %d %s", w.Code, w.Body)
	}
	var first Task
	if err = json.Unmarshal(w.Body.Bytes(), &first); err != nil {
		t.Fatal(err)
	}
	if first.Status != "done" || first.Report == nil || first.Report.Kind != "sales" || first.Report.OutputPath == "" || first.Report.Total != "30.00" || first.Report.Rows != 2 {
		t.Fatalf("report metadata/status: %+v", first)
	}
	if _, err = os.Stat(filepath.Join(stateDir, "openrouter.dpapi")); !os.IsNotExist(err) {
		t.Fatalf("offline sales report touched credential storage: %v", err)
	}
	report, err := workspace.Read(a.folder(first.ID, "stage"), first.Report.OutputPath)
	if err != nil || !strings.Contains(string(report), "Exact decimal total: **30.00**") {
		t.Fatalf("first report %q, err %v", report, err)
	}
	// The request id is idempotent with the original arguments.
	replay := postSalesReport(t, h, firstID, p.ID, "sales.csv", "")
	if replay.Code != http.StatusOK || !strings.Contains(replay.Body.String(), firstID) {
		t.Fatalf("replay = %d %s", replay.Code, replay.Body)
	}
	conflict := postSalesReport(t, h, firstID, p.ID, "other.csv", "")
	if conflict.Code != http.StatusBadRequest || !strings.Contains(conflict.Body.String(), "task id already used") {
		t.Fatalf("conflict = %d %s", conflict.Code, conflict.Body)
	}
	pendingRepeat := postSalesReport(t, h, "f4e3df21-b942-44d3-948c-86a583772770", p.ID, "sales.csv", firstID)
	if pendingRepeat.Code != http.StatusBadRequest || !strings.Contains(pendingRepeat.Body.String(), "previous sales report is unavailable") {
		t.Fatalf("pending repeat = %d %s", pendingRepeat.Code, pendingRepeat.Body)
	}
	accepted := request(t, h, http.MethodPost, "/api/tasks/"+firstID+"/apply", nil)
	if accepted.Code != http.StatusOK {
		t.Fatalf("apply first report = %d %s", accepted.Code, accepted.Body)
	}
	if err = os.WriteFile(sourcePath, []byte("id,amount\na,10.00\nb,25.00\n"), 0600); err != nil {
		t.Fatal(err)
	}
	secondID := "e2ee054f-3c6c-4146-a19c-8f8f3ac552e5"
	w = postSalesReport(t, h, secondID, p.ID, "sales.csv", firstID)
	if w.Code != http.StatusOK {
		t.Fatalf("repeat = %d %s", w.Code, w.Body)
	}
	var second Task
	if err = json.Unmarshal(w.Body.Bytes(), &second); err != nil {
		t.Fatal(err)
	}
	if second.Report == nil || second.Report.PreviousTaskID != firstID {
		t.Fatalf("repeat metadata: %+v", second.Report)
	}
	report, err = workspace.Read(a.folder(second.ID, "stage"), second.Report.OutputPath)
	if err != nil || !strings.Contains(string(report), "Exact decimal total: **35.00**") {
		t.Fatalf("repeat report %q, err %v", report, err)
	}
	if second.Report.OutputPath == first.Report.OutputPath {
		t.Fatal("repeat reused an output path")
	}
	a.Close()
	b, err := Open(stateDir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	recovered, err := b.task(secondID)
	if err != nil || recovered.Status != "done" || recovered.Report == nil || recovered.Report.PreviousTaskID != firstID {
		t.Fatalf("recovered report = %+v, err %v", recovered, err)
	}
	if recovered.Status == "applied" {
		t.Fatal("sales report auto-applied")
	}
	// Recovery must not permit saving a report against a changed input.
	before, err := os.ReadFile(sourcePath)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sourcePath, []byte("id,amount\na,999\n"), 0600); err != nil {
		t.Fatal(err)
	}
	stale := request(t, b.Handler(nil), http.MethodPost, "/api/tasks/"+secondID+"/apply", nil)
	if stale.Code == http.StatusOK || !strings.Contains(stale.Body.String(), "stale apply") {
		t.Fatalf("expected stale review refusal, got %d %s", stale.Code, stale.Body)
	}
	if _, err := os.Stat(filepath.Join(root, recovered.Report.OutputPath)); !os.IsNotExist(err) {
		t.Fatalf("stale report was written: %v", err)
	}
	if err := os.WriteFile(sourcePath, before, 0600); err != nil {
		t.Fatal(err)
	}
	response := request(t, b.Handler(nil), http.MethodPost, "/api/tasks/"+secondID+"/apply", nil)
	if response.Code != http.StatusOK {
		t.Fatalf("review apply = %d %s", response.Code, response.Body)
	}
	actual, err := os.ReadFile(sourcePath)
	if err != nil || !strings.Contains(string(actual), "25.00") {
		t.Fatalf("source changed: %q, err %v", actual, err)
	}
	actual, err = os.ReadFile(filepath.Join(root, filepath.FromSlash(recovered.Report.OutputPath)))
	if err != nil || !strings.Contains(string(actual), "35.00") {
		t.Fatalf("applied report = %q, err %v", actual, err)
	}
}

func TestSalesDecimalWithRefundAndLargeAmounts(t *testing.T) {
	rows, total, err := parseSalesCSV([]byte("amount,note,id\n0.1,,A\n0.2,,B\n-0.05,refund,C\n9007199254740993,,D\n"))
	if err != nil || len(rows) != 4 || total != "9007199254740993.25" {
		t.Fatalf("rows=%v total=%s err=%v", rows, total, err)
	}
}

func TestSalesReportRejectsInvalidInputWithoutPersisting(t *testing.T) {
	tests := []struct{ name, source, want string }{
		{"duplicate header", "id,amount,amount\na,1,2\n", "duplicate CSV column"},
		{"short record", "id,amount,other\na,1\n", "invalid CSV near line 2"},
		{"long record", "id,amount\na,1,2\n", "invalid CSV near line 2"},
		{"bad encoding", "id,amount\n\xff,1\n", "UTF-8"},
		{"columns", "sale_id,value\na,1\n", "CSV must contain id and amount columns"},
		{"missing id", "id,amount\n,1\n", "missing id on CSV line 2"},
		{"duplicate id", "id,amount\na,1\na,2\n", "duplicate id"},
		{"invalid decimal", "id,amount\na,nope\n", "invalid decimal amount on CSV line 2"},
		{"nonfinite", "id,amount\na,NaN\n", "invalid decimal amount on CSV line 2"},
		{"oversize", "id,amount\na," + strings.Repeat("9", 4097) + "\n", "invalid decimal amount on CSV line 2"},
		{"exponent", "id,amount\na,1e-4097\n", "invalid decimal amount on CSV line 2"},
		{"empty", "id,amount\n", "CSV contains no sales rows"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			a, _, h := testApp(t)
			root := filepath.Join(t.TempDir(), "project")
			if err := os.Mkdir(root, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(root, "sales.csv"), []byte(tc.source), 0600); err != nil {
				t.Fatal(err)
			}
			p, err := a.add(root)
			if err != nil {
				t.Fatal(err)
			}
			id := "a4e3df21-b942-44d3-948c-86a583772771"
			w := postSalesReport(t, h, id, p.ID, "sales.csv", "")
			if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), tc.want) {
				t.Fatalf("response = %d %s", w.Code, w.Body)
			}
			if _, err = a.task(id); err == nil {
				t.Fatal("invalid report task persisted")
			}
		})
	}
}

func TestRejectPersistsForSalesAndRegularTasks(t *testing.T) {
	a, stateDir, h := testApp(t)
	id := "e4e3df21-b942-44d3-948c-86a58377277d"
	if err := a.save(Task{ID: id, Status: "done", Workspace: "w", Engine: "codex", Prompt: "normal task"}); err != nil {
		t.Fatal(err)
	}
	w := request(t, h, http.MethodPost, "/api/tasks/"+id+"/reject", nil)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"status":"rejected"`) {
		t.Fatalf("reject = %d %s", w.Code, w.Body)
	}
	a.Close()
	b, err := Open(stateDir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	task, err := b.task(id)
	if err != nil || task.Status != "rejected" {
		t.Fatalf("recovered rejection = %+v, err %v", task, err)
	}
	if w = request(t, b.Handler(nil), http.MethodPost, "/api/tasks/"+id+"/apply", nil); w.Code != http.StatusBadRequest {
		t.Fatalf("applied rejected task: %d %s", w.Code, w.Body)
	}
}
