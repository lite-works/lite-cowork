package server

import (
	"encoding/json"
	"lile/internal/schedule"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

func addScheduleWorkspace(t *testing.T, h http.Handler) string {
	t.Helper()
	root := filepath.Join(t.TempDir(), "schedule-workspace")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	w := request(t, h, http.MethodPost, "/api/workspaces", map[string]string{"path": root})
	if w.Code != http.StatusOK {
		t.Fatalf("add workspace: %d %s", w.Code, w.Body)
	}
	var project Project
	if err := json.Unmarshal(w.Body.Bytes(), &project); err != nil || project.ID == "" {
		t.Fatalf("decode workspace %s: %v", w.Body, err)
	}
	return project.ID
}

type schedulePayload struct {
	ID      string         `json:"id"`
	Name    string         `json:"name"`
	Kind    string         `json:"kind"`
	Prompt  string         `json:"prompt,omitempty"`
	AppID   string         `json:"appId,omitempty"`
	Action  string         `json:"action,omitempty"`
	Config  map[string]any `json:"config,omitempty"`
	Cadence string         `json:"cadence"`
	Time    string         `json:"time"`
	Enabled bool           `json:"enabled"`
	NextRun string         `json:"nextRun,omitempty"`
	LastErr string         `json:"lastError,omitempty"`
	Result  string         `json:"result,omitempty"`
	Flow    []struct {
		Label  string `json:"label"`
		Status string `json:"status"`
	} `json:"flow,omitempty"`
}

func decodeSchedules(t *testing.T, body string) []schedulePayload {
	t.Helper()
	var payload struct {
		Schedules []schedulePayload `json:"schedules"`
	}
	if err := json.Unmarshal([]byte(body), &payload); err != nil {
		t.Fatalf("decode schedules %q: %v", body, err)
	}
	return payload.Schedules
}

func TestSchedulesAPIStartsEmpty(t *testing.T) {
	_, _, h := testApp(t)
	w := request(t, h, http.MethodGet, "/api/schedules", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("list status = %d: %s", w.Code, w.Body)
	}
	if !strings.Contains(w.Body.String(), `"schedules":[]`) {
		t.Fatalf("list body = %s", w.Body)
	}
}

func TestSchedulesAPICreatesAndLists(t *testing.T) {
	_, _, h := testApp(t)
	body := map[string]any{
		"name": "Daily News", "kind": "app", "appId": "news", "action": "daily-news",
		"config": map[string]any{"region": "Calgary", "count": 5}, "cadence": "daily", "time": "08:00", "enabled": true,
	}
	w := request(t, h, http.MethodPost, "/api/schedules", body)
	if w.Code != http.StatusOK {
		t.Fatalf("create status = %d: %s", w.Code, w.Body)
	}
	var created schedulePayload
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.ID == "" || created.Name != "Daily News" || created.Cadence != "daily" || created.Time != "08:00" {
		t.Fatalf("created schedule = %+v", created)
	}
	if created.NextRun == "" {
		t.Fatal("the created schedule has no next run")
	}
	list := request(t, h, http.MethodGet, "/api/schedules", nil)
	rows := decodeSchedules(t, list.Body.String())
	if len(rows) != 1 || rows[0].ID != created.ID {
		t.Fatalf("list = %+v", rows)
	}
}

func TestSchedulesAPIRejectsInvalidDefinitions(t *testing.T) {
	_, _, h := testApp(t)
	cases := []map[string]any{
		{"name": "", "kind": "prompt", "prompt": "p", "cadence": "daily", "time": "08:00", "enabled": true},
		{"name": "x", "kind": "prompt", "cadence": "daily", "time": "08:00", "enabled": true},
		{"name": "x", "kind": "other", "cadence": "daily", "time": "08:00", "enabled": true},
		{"name": "x", "kind": "prompt", "prompt": "p", "cadence": "hourly", "time": "08:00", "enabled": true},
		{"name": "x", "kind": "prompt", "prompt": "p", "cadence": "daily", "time": "25:00", "enabled": true},
	}
	for _, body := range cases {
		w := request(t, h, http.MethodPost, "/api/schedules", body)
		if w.Code != http.StatusBadRequest {
			t.Fatalf("create %v status = %d: %s", body, w.Code, w.Body)
		}
	}
}

func TestSchedulePromptRequiresWorkspaceAndRejectsSecrets(t *testing.T) {
	_, _, h := testApp(t)
	root := filepath.Join(t.TempDir(), "schedule-workspace")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	if w := request(t, h, http.MethodPost, "/api/workspaces", map[string]string{"path": root}); w.Code != http.StatusOK {
		t.Fatalf("workspace setup: %d %s", w.Code, w.Body)
	}
	base := map[string]any{"name": "task", "kind": "prompt", "prompt": "summarize files", "cadence": "daily", "time": "08:00", "enabled": true}
	if w := request(t, h, http.MethodPost, "/api/schedules", base); w.Code != http.StatusBadRequest {
		t.Fatalf("missing workspace status=%d body=%s", w.Code, w.Body)
	}
	base["workspace"] = "no-such-workspace"
	if w := request(t, h, http.MethodPost, "/api/schedules", base); w.Code != http.StatusBadRequest {
		t.Fatalf("bad workspace status=%d body=%s", w.Code, w.Body)
	}
	base["workspace"] = "any"
	base["prompt"] = "Authorization: Bearer abcdefghijklmnop"
	if w := request(t, h, http.MethodPost, "/api/schedules", base); w.Code != http.StatusBadRequest {
		t.Fatalf("secret prompt status=%d body=%s", w.Code, w.Body)
	}
	base["prompt"] = "summarize {{token}}"
	base["params"] = map[string]string{"token": "ghp_123456789012345678901234567890123456"}
	if w := request(t, h, http.MethodPost, "/api/schedules", base); w.Code != http.StatusBadRequest {
		t.Fatalf("secret param status=%d body=%s", w.Code, w.Body)
	}
}

func TestSchedulesAPITogglesAndDeletes(t *testing.T) {
	_, _, h := testApp(t)
	workspace := addScheduleWorkspace(t, h)
	w := request(t, h, http.MethodPost, "/api/schedules", map[string]any{
		"name": "Weekly report", "kind": "prompt", "prompt": "write the report", "workspace": workspace, "cadence": "weekly", "time": "09:00", "enabled": true,
	})
	if w.Code != http.StatusOK {
		t.Fatalf("create status = %d: %s", w.Code, w.Body)
	}
	var created schedulePayload
	_ = json.Unmarshal(w.Body.Bytes(), &created)
	toggle := request(t, h, http.MethodPost, "/api/schedules/"+created.ID+"/toggle", map[string]any{})
	if toggle.Code != http.StatusOK {
		t.Fatalf("toggle status = %d: %s", toggle.Code, toggle.Body)
	}
	var paused schedulePayload
	_ = json.Unmarshal(toggle.Body.Bytes(), &paused)
	if paused.Enabled || paused.NextRun != "" {
		t.Fatalf("paused schedule = %+v", paused)
	}
	toggle = request(t, h, http.MethodPost, "/api/schedules/"+created.ID+"/toggle", map[string]any{})
	_ = json.Unmarshal(toggle.Body.Bytes(), &paused)
	if !paused.Enabled || paused.NextRun == "" {
		t.Fatalf("resumed schedule = %+v", paused)
	}
	removed := request(t, h, http.MethodDelete, "/api/schedules/"+created.ID, nil)
	if removed.Code != http.StatusOK {
		t.Fatalf("delete status = %d: %s", removed.Code, removed.Body)
	}
	list := request(t, h, http.MethodGet, "/api/schedules", nil)
	if rows := decodeSchedules(t, list.Body.String()); len(rows) != 0 {
		t.Fatalf("list after delete = %+v", rows)
	}
	missing := request(t, h, http.MethodPost, "/api/schedules/unknown-id/toggle", map[string]any{})
	if missing.Code != http.StatusNotFound {
		t.Fatalf("toggle of a missing schedule = %d: %s", missing.Code, missing.Body)
	}
}

func TestSchedulesAPIRunRecordsTheCompanionReason(t *testing.T) {
	t.Setenv("LOCALAPPDATA", t.TempDir())
	t.Setenv("LILE_APPS_DATA_DIR", t.TempDir())
	_, _, h := testApp(t)
	w := request(t, h, http.MethodPost, "/api/schedules", map[string]any{
		"name": "Daily News", "kind": "app", "appId": "news", "action": "daily-news", "cadence": "daily", "time": "08:00", "enabled": true,
	})
	var created schedulePayload
	_ = json.Unmarshal(w.Body.Bytes(), &created)
	run := request(t, h, http.MethodPost, "/api/schedules/"+created.ID+"/run", map[string]any{})
	if run.Code != http.StatusOK {
		t.Fatalf("run status = %d: %s", run.Code, run.Body)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		list := request(t, h, http.MethodGet, "/api/schedules", nil)
		rows := decodeSchedules(t, list.Body.String())
		if len(rows) == 1 && rows[0].LastErr != "" {
			if !strings.Contains(rows[0].LastErr, "Lite Cowork Apps") {
				t.Fatalf("last error = %q", rows[0].LastErr)
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("the run was not recorded: %+v", rows)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func TestSchedulesPersistAcrossRestart(t *testing.T) {
	state := t.TempDir()
	a, err := Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	workspace := addScheduleWorkspace(t, a.Handler(fstest.MapFS{}))
	w := request(t, a.Handler(fstest.MapFS{}), http.MethodPost, "/api/schedules", map[string]any{
		"name": "Kept", "kind": "prompt", "prompt": "p", "workspace": workspace, "cadence": "daily", "time": "08:00", "enabled": true,
	})
	if w.Code != http.StatusOK {
		t.Fatalf("create status = %d: %s", w.Code, w.Body)
	}
	a.Close()
	b, err := Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	list := request(t, b.Handler(fstest.MapFS{}), http.MethodGet, "/api/schedules", nil)
	rows := decodeSchedules(t, list.Body.String())
	if len(rows) != 1 || rows[0].Name != "Kept" {
		t.Fatalf("list after restart = %+v", rows)
	}
}

func TestSchedulesHistoryHTTP(t *testing.T) {
	a, _, h := testApp(t)
	sc, err := a.schedules.Create(schedule.Schedule{Name: "history"})
	if err != nil {
		t.Fatal(err)
	}
	start := time.Now().Truncate(time.Second)
	for i, id := range []string{"first", "second"} {
		if err = a.schedules.SaveRun(schedule.Run{ID: id, ScheduleID: sc.ID, Status: schedule.RunDone, Started: start.Add(time.Duration(i)), Result: "Saved draft"}); err != nil {
			t.Fatal(err)
		}
	}
	w := request(t, h, http.MethodGet, "/api/schedules/"+sc.ID+"/runs", nil)
	var got struct{ Runs []schedule.Run }
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &got) != nil || len(got.Runs) != 2 || got.Runs[0].ID != "second" || got.Runs[0].Result != "Saved draft" {
		t.Fatalf("history: %d %s", w.Code, w.Body.String())
	}
	if w = request(t, h, http.MethodGet, "/api/schedules/unknown/runs", nil); w.Code != 404 {
		t.Fatalf("missing: %d", w.Code)
	}
}

func TestScheduleSecondHostPreservesLivePrompt(t *testing.T) {
	a, state, _ := testApp(t)
	task := Task{ID: "live-prompt", Status: "running"}
	if err := a.saveTask(task, true); err != nil {
		t.Fatal(err)
	}
	b, err := Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	got, err := b.task(task.ID)
	if err != nil || got.Status != "running" {
		t.Fatalf("second host interrupted active prompt: %+v %v", got, err)
	}
	task.Status = "done"
	if err = a.save(task); err != nil {
		t.Fatal(err)
	}
	var count int
	if err = b.db.QueryRow("SELECT count(*) FROM task_owners WHERE id=?", task.ID).Scan(&count); err != nil || count != 0 {
		t.Fatalf("owner retained after completion: %d %v", count, err)
	}
}
