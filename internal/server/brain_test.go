package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lile/internal/workspace"
)

func brainTestApp(t *testing.T) (*App, Project, Project) {
	t.Helper()
	a, _, _ := testApp(t)
	rootA := filepath.Join(t.TempDir(), "alpha")
	rootB := filepath.Join(t.TempDir(), "beta")
	if err := os.Mkdir(rootA, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(rootB, 0700); err != nil {
		t.Fatal(err)
	}
	first, err := a.add(rootA)
	if err != nil {
		t.Fatal(err)
	}
	second, err := a.add(rootB)
	if err != nil {
		t.Fatal(err)
	}
	return a, first, second
}

func brainRequest(t *testing.T, a *App, method, target string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var req *http.Request
	if body == nil {
		req = httptest.NewRequest(method, target, nil)
	} else {
		data, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req = httptest.NewRequest(method, target, strings.NewReader(string(data)))
		req.Header.Set("Content-Type", "application/json")
	}
	req.RemoteAddr = "127.0.0.1:43210"
	req.Host = "127.0.0.1:43210"
	w := httptest.NewRecorder()
	if err := a.brainHTTP(w, req); err != nil {
		respond(w, nil, err)
	}
	return w
}

func createBrainNote(t *testing.T, a *App, workspaceID, skill, title, content string, shared bool) brainNote {
	t.Helper()
	w := brainRequest(t, a, http.MethodPost, "/api/brain", brainNoteRequest{Workspace: workspaceID, Skill: skill, Title: title, Content: content, Shared: shared})
	if w.Code != http.StatusOK {
		t.Fatalf("create %s/%s = %d %s", workspaceID, skill, w.Code, w.Body)
	}
	var result struct {
		Note brainNote `json:"note"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	return result.Note
}

func TestBrainNotesAndRecallAreWorkspaceAndSkillScoped(t *testing.T) {
	a, alpha, beta := brainTestApp(t)
	global := createBrainNote(t, a, alpha.ID, "", "Agent setting", "Remember the careful invoice review procedure", true)
	for i := 0; i < 7; i++ {
		createBrainNote(t, a, alpha.ID, "", "Agent pattern "+string(rune('A'+i)), "Generic invoice review guidance", true)
	}
	private := createBrainNote(t, a, alpha.ID, "report", "Private note", "Private invoice detail 101", false)
	report := createBrainNote(t, a, alpha.ID, "report", "Report convention", "Use a fiscal period label in report summary", true)
	docs := createBrainNote(t, a, alpha.ID, "docs", "Documentation note", "The report process should not see this detail", true)
	otherWorkspace := createBrainNote(t, a, beta.ID, "report", "Other workspace", "Invoice review procedure from beta", true)

	query := url.Values{"workspace": {alpha.ID}, "skill": {"report"}, "q": {"invoice"}}
	w := brainRequest(t, a, http.MethodGet, "/api/brain?"+query.Encode(), nil)
	if w.Code != http.StatusOK {
		t.Fatalf("scoped search = %d %s", w.Code, w.Body)
	}
	var response struct {
		Notes []brainNote `json:"notes"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if len(response.Notes) != 1 || response.Notes[0].ID != private.ID {
		t.Fatalf("search scope returned wrong notes: %+v", response.Notes)
	}
	for _, excluded := range []string{global.ID, report.ID, docs.ID, otherWorkspace.ID} {
		if strings.Contains(w.Body.String(), excluded) {
			t.Fatalf("search leaked note %s: %s", excluded, w.Body)
		}
	}
	if got := a.recall(alpha.ID, "report", "Please prepare an invoice review and report summary"); !strings.Contains(got, "Generic invoice review guidance") || !strings.Contains(got, "fiscal period label") || strings.Contains(got, "Private invoice detail") || strings.Contains(got, "Documentation note") || strings.Contains(got, "beta") {
		t.Fatalf("skill recall should include same-workspace shared global+skill notes only: %s", got)
	}
	if got := a.recall(alpha.ID, "docs", "invoice review report"); !strings.Contains(got, "Generic invoice review guidance") || !strings.Contains(got, "Documentation note") || strings.Contains(got, "fiscal period label") {
		t.Fatalf("other-skill recall crossed scope: %s", got)
	}

	query.Set("skill", "")
	w = brainRequest(t, a, http.MethodGet, "/api/brain?"+query.Encode(), nil)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), global.ID) || strings.Contains(w.Body.String(), report.ID) {
		t.Fatalf("agent-level notes crossed scope: %d %s", w.Code, w.Body)
	}

	update := brainRequest(t, a, http.MethodPut, "/api/brain", brainNoteRequest{ID: report.ID, Workspace: alpha.ID, Skill: "report", Title: "Updated", Content: "new fiscal report convention", Shared: true})
	if update.Code != http.StatusOK || !strings.Contains(update.Body.String(), "Updated") {
		t.Fatalf("update = %d %s", update.Code, update.Body)
	}
	crossDelete := url.Values{"workspace": {beta.ID}, "skill": {"report"}, "id": {report.ID}}
	w = brainRequest(t, a, http.MethodDelete, "/api/brain?"+crossDelete.Encode(), nil)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("cross-workspace delete = %d %s", w.Code, w.Body)
	}
	crossDelete.Set("workspace", alpha.ID)
	crossDelete.Set("skill", "docs")
	w = brainRequest(t, a, http.MethodDelete, "/api/brain?"+crossDelete.Encode(), nil)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("cross-skill delete = %d %s", w.Code, w.Body)
	}
	crossDelete.Set("skill", "report")
	w = brainRequest(t, a, http.MethodDelete, "/api/brain?"+crossDelete.Encode(), nil)
	if w.Code != http.StatusOK {
		t.Fatalf("delete = %d %s", w.Code, w.Body)
	}
	if got := a.recall(alpha.ID, "report", "fiscal period report summary"); strings.Contains(got, "fiscal period label") {
		t.Fatalf("deleted shared note was recalled: %s", got)
	}
}

func TestLearnIsIdempotentMetadataOnlyAndAutoImproveNeedsOptIn(t *testing.T) {
	a, project, _ := brainTestApp(t)
	task := Task{
		ID: "bdb447af-30e8-4864-9de7-51c448f826dc", Workspace: project.ID,
		Engine: "codex", Skill: "report", Prompt: "secret customer account and raw prompt",
		Status: "done", Error: "raw error with a private API key",
		Changes: []workspace.Change{{Path: "private/customer-name.md", Kind: "added"}, {Path: "report.md", Kind: "modified"}, {Path: "unknown.secret", Kind: "deleted"}},
	}
	a.learn(task)
	a.learn(task)
	var count int
	if err := a.db.QueryRow(`SELECT count(*) FROM brain_learnings WHERE task_id=? AND workspace=?`, task.ID, project.ID).Scan(&count); err != nil || count != 2 {
		t.Fatalf("repeated learn should upsert global+skill scopes, count=%d err=%v", count, err)
	}
	var metadata string
	if err := a.db.QueryRow(`SELECT group_concat(task_skill||engine||outcome||file_types,' ') FROM brain_learnings WHERE task_id=?`, task.ID).Scan(&metadata); err != nil {
		t.Fatal(err)
	}
	for _, raw := range []string{"secret customer account", "raw prompt", "private API key", "customer-name", "report.md", "unknown.secret"} {
		if strings.Contains(metadata, raw) {
			t.Fatalf("learning persisted raw task content/path %q: %s", raw, metadata)
		}
	}
	var reportTypes string
	if err := a.db.QueryRow(`SELECT file_types FROM brain_learnings WHERE task_id=? AND scope_skill='report'`, task.ID).Scan(&reportTypes); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(reportTypes, `".md":2`) || !strings.Contains(reportTypes, `"other":1`) || strings.Contains(reportTypes, "customer-name") {
		t.Fatalf("file type metadata was not sanitized: %s", reportTypes)
	}
	task.Status = "applied"
	a.learn(task)
	if err := a.db.QueryRow(`SELECT outcome FROM brain_learnings WHERE task_id=? AND scope_skill=''`, task.ID).Scan(&metadata); err != nil || metadata != "applied" {
		t.Fatalf("applied outcome was not refreshed: %q %v", metadata, err)
	}
	if got := a.recall(project.ID, "report", "prepare report"); strings.Contains(got, "preferences") {
		t.Fatalf("auto improvement active without consent: %s", got)
	}
	settings := brainRequest(t, a, http.MethodPost, "/api/brain", brainNoteRequest{Action: "settings", Workspace: project.ID, AutoImprove: true})
	if settings.Code != http.StatusOK {
		t.Fatalf("enable auto improvement = %d %s", settings.Code, settings.Body)
	}
	if got := a.recall(project.ID, "report", "prepare report"); !strings.Contains(got, "engine codex") || !strings.Contains(got, "skill report") {
		t.Fatalf("opt-in preferences did not influence a subsequent recall: %s", got)
	}

	learnings, err := a.brainLearnings(project.ID, "report")
	if err != nil || len(learnings) != 1 {
		t.Fatalf("scoped learning list = %+v, %v", learnings, err)
	}
	down := brainRequest(t, a, http.MethodPost, "/api/brain", brainNoteRequest{Action: "feedback", Workspace: project.ID, Skill: "report", ScopeSkill: "report", LearningID: learnings[0].ID, Feedback: "negative"})
	if down.Code != http.StatusOK || strings.Contains(a.recall(project.ID, "report", "prepare report"), "engine codex") {
		t.Fatal("negative skill feedback did not change next skill recall")
	}
	if !strings.Contains(a.recall(project.ID, "", "prepare report"), "engine codex") {
		t.Fatal("skill feedback leaked into agent preferences")
	}
	if strings.Contains(a.recall(project.ID, "docs", "prepare docs"), "engine codex") {
		t.Fatal("unrelated skill inherited report scores")
	}
	feedback := brainRequest(t, a, http.MethodPost, "/api/brain", brainNoteRequest{Action: "feedback", Workspace: project.ID, Skill: "report", ScopeSkill: "report", LearningID: learnings[0].ID, Feedback: "positive"})
	if !strings.Contains(a.recall(project.ID, "report", "prepare report"), "engine codex") {
		t.Fatal("positive feedback did not restore preference")
	}
	if feedback.Code != http.StatusOK {
		t.Fatalf("positive feedback = %d %s", feedback.Code, feedback.Body)
	}
	crossScope := brainRequest(t, a, http.MethodPost, "/api/brain", brainNoteRequest{Action: "feedback", Workspace: project.ID, Skill: "report", ScopeSkill: "", LearningID: learnings[0].ID, Feedback: "negative"})
	if crossScope.Code != http.StatusBadRequest {
		t.Fatalf("cross-scope feedback = %d %s", crossScope.Code, crossScope.Body)
	}
	promoted := brainRequest(t, a, http.MethodPost, "/api/brain", brainNoteRequest{Action: "promote", Workspace: project.ID, Skill: "report", ScopeSkill: "report", LearningID: learnings[0].ID, Shared: false})
	if promoted.Code != http.StatusOK || !strings.Contains(promoted.Body.String(), `"shared":false`) {
		t.Fatalf("private promotion = %d %s", promoted.Code, promoted.Body)
	}
	if got := a.recall(project.ID, "report", "metadata applied report"); strings.Contains(got, "Promoted from an applied task") {
		t.Fatalf("private promoted note entered prompt context: %s", got)
	}
	updatedLearnings, err := a.brainLearnings(project.ID, "report")
	if err != nil || len(updatedLearnings) != 1 || updatedLearnings[0].Feedback != "positive" || !updatedLearnings[0].Promoted {
		t.Fatalf("learning feedback/promotion not persisted: %+v err=%v", updatedLearnings, err)
	}
}

func TestBrainRejectsRemoteAndUnsafeLearnSkillMetadata(t *testing.T) {
	a, project, _ := brainTestApp(t)
	task := Task{ID: "071cae62-f663-4b79-8c09-69e488af2653", Workspace: project.ID, Engine: "claude", Skill: "token=supersecret", Status: "error", Prompt: "private prompt"}
	a.learn(task)
	var count int
	if err := a.db.QueryRow(`SELECT count(*) FROM brain_learnings WHERE task_id=? AND task_skill=?`, task.ID, task.Skill).Scan(&count); err != nil || count != 0 {
		t.Fatalf("unsafe skill metadata was persisted: count=%d err=%v", count, err)
	}
	req := httptest.NewRequest(http.MethodGet, "/api/brain?workspace="+url.QueryEscape(project.ID), nil)
	req.RemoteAddr = "192.0.2.10:40000"
	req.Host = "127.0.0.1:43210"
	w := httptest.NewRecorder()
	if err := a.brainHTTP(w, req); err == nil || !strings.Contains(err.Error(), "on this PC only") {
		t.Fatalf("remote caller was not rejected: %v", err)
	}
}
