package server

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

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

func TestSchedulesAPITogglesAndDeletes(t *testing.T) {
	_, _, h := testApp(t)
	w := request(t, h, http.MethodPost, "/api/schedules", map[string]any{
		"name": "Weekly report", "kind": "prompt", "prompt": "write the report", "cadence": "weekly", "time": "09:00", "enabled": true,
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
	w := request(t, a.Handler(fstest.MapFS{}), http.MethodPost, "/api/schedules", map[string]any{
		"name": "Kept", "kind": "prompt", "prompt": "p", "cadence": "daily", "time": "08:00", "enabled": true,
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
