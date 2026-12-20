package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"lile/internal/provider"
)

const syntheticReports = `[{"file":"North.csv","tables":[{"name":"Sales","rows":[["item","count"],["apple","15"]]}]},{"file":"South.xlsx","tables":[{"name":"Sales","rows":[["item","count"],["pear","27"]]}]}]`
const syntheticEditPrompt = "Increase each count by 1 in both files. Do not change any other cell."
const syntheticEdits = `{"edits":[{"file":"North.csv","sheet":"Sales","row":2,"column":2,"before":"15","after":"16"},{"file":"South.xlsx","sheet":"Sales","row":2,"column":2,"before":"27","after":"28"}]}`

func verifySyntheticEdits(t *testing.T, h http.Handler, context any) {
	t.Helper()
	w := request(t, h, "POST", "/api/reports/edit", object{"prompt": syntheticEditPrompt, "context": context})
	t.Log("POST /api/reports/edit", w.Code)
	var plan reportEditPlan
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &plan) != nil || len(plan.Edits) != 2 {
		t.Fatal("expected two proposed changes")
	}
	expected := map[string][2]string{"North.csv": {"15", "16"}, "South.xlsx": {"27", "28"}}
	for _, e := range plan.Edits {
		vals, ok := expected[e.File]
		if !ok || e.Sheet != "Sales" || e.Row != 2 || e.Column != 2 || e.Before == nil || e.After == nil || *e.Before != vals[0] || *e.After != vals[1] {
			t.Fatal("unexpected count change")
		}
		delete(expected, e.File)
	}
}

func TestLiveReportEdits(t *testing.T) {
	if os.Getenv("LITE_REPORTS_LIVE") != "1" {
		t.Skip("opt in to live report editing")
	}
	a, _, h := testApp(t)
	key := os.Getenv("OPENROUTER_API_KEY")
	if key == "" || a.provider.Save(provider.Config{Provider: provider.ProviderOpenRouter, Key: key}) != nil {
		t.Fatal("missing live provider")
	}
	verifySyntheticEdits(t, h, syntheticReports)
}

func TestReportEdits(t *testing.T) {
	a, _, h := testApp(t)
	storeProvider(t, a, provider.Config{Provider: provider.ProviderOpenRouter, Key: "fake-key"})
	req := httptest.NewRequest("POST", "/api/reports/edit", nil)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != 403 {
		t.Fatal("expected local access only")
	}
	previous := appComposerClient
	t.Cleanup(func() { appComposerClient = previous })
	calls := 0
	appComposerClient = &http.Client{Transport: suggestionRoundTripper(func(r *http.Request) (*http.Response, error) {
		calls++
		var payload struct {
			Messages []struct{ Content string }
			Tools    any
		}
		if json.NewDecoder(r.Body).Decode(&payload) != nil || payload.Tools != nil || len(payload.Messages) != 2 || !strings.Contains(payload.Messages[1].Content, "North.csv") || !strings.Contains(payload.Messages[1].Content, "South.xlsx") {
			t.Fatal("missing files or unexpected tools")
		}
		b, _ := json.Marshal(object{"choices": []object{{"finish_reason": "stop", "message": object{"content": syntheticEdits}}}})
		return jsonResponse(200, string(b)), nil
	})}
	verifySyntheticEdits(t, h, syntheticReports)
	verifySyntheticEdits(t, h, json.RawMessage(syntheticReports))
	for _, bad := range []string{"[]", "null", strings.Replace(syntheticReports, `"15"`, "null", 1), strings.Replace(syntheticReports, `["pear","27"]`, "null", 1), strings.Replace(syntheticReports, "South.xlsx", "north.csv", 1), strings.Repeat("a", 256<<10+1)} {
		w := request(t, h, "POST", "/api/reports/edit", object{"prompt": "edit", "context": bad})
		if w.Code != 400 {
			t.Fatalf("invalid context status %d", w.Code)
		}
	}
	if calls != 2 {
		t.Fatal("invalid context reached provider")
	}
	if tasks, err := a.tasks(); err != nil || len(tasks) != 0 {
		t.Fatal("preview created a task")
	}
}

func TestRejectUnsafeReportEdits(t *testing.T) {
	tables, err := readReportTables([]byte(syntheticReports))
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"=1+1", " +SUM(A1)", "-cmd", "@IMPORT", "\t=1", "\ufeff=1", "＝1", "15", "line\nbreak", strings.Repeat("a", 8193)} {
		quoted, _ := json.Marshal(bad)
		if _, err := tables.validateEdits(strings.Replace(syntheticEdits, `"16"`, string(quoted), 1)); err == nil {
			t.Fatal("accepted unsafe or unchanged value")
		}
	}
	for _, pair := range [][2]string{{"North.csv", "South.xlsx"}, {"North.csv", "other"}, {"Sales", "missing"}, {`"row":2`, `"row":0`}, {`"column":2`, `"column":3`}, {`"15"`, `"999"`}, {`"16"`, "null"}, {`"16"`, "16"}, {`"edits"`, `"code":"foo","edits"`}} {
		if _, err := tables.validateEdits(strings.Replace(syntheticEdits, pair[0], pair[1], 1)); err == nil {
			t.Fatal("accepted invalid edit")
		}
	}
}
