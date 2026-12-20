package server

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"lile/internal/schedule"
)

// fakeCompanion starts a loopback server that answers like the automation
// bridge of the companion host, and writes the endpoint files of the
// companion into a data directory.
func fakeCompanion(t *testing.T, handler http.HandlerFunc) (dataDir string, server *httptest.Server) {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server = &httptest.Server{Listener: listener, Config: &http.Server{Handler: handler}}
	server.Start()
	dataDir = filepath.Join(t.TempDir(), "lite-cowork-apps", "data")
	if err = os.MkdirAll(dataDir, 0700); err != nil {
		t.Fatal(err)
	}
	endpoint := map[string]any{"port": serverPort(t, server), "address": strings.TrimPrefix(server.URL, "http://"), "tokenFile": "local.token"}
	body, _ := json.Marshal(endpoint)
	if err = os.WriteFile(filepath.Join(dataDir, "endpoint.json"), body, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(dataDir, "local.token"), []byte("test-bearer-token\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("LOCALAPPDATA", filepath.Dir(filepath.Dir(dataDir)))
	t.Setenv("LILE_APPS_DATA_DIR", dataDir)
	t.Cleanup(server.Close)
	return dataDir, server
}

func serverPort(t *testing.T, server *httptest.Server) int {
	t.Helper()
	address := strings.TrimPrefix(server.URL, "http://")
	_, port, err := net.SplitHostPort(address)
	if err != nil {
		t.Fatal(err)
	}
	value := 0
	if _, err = fmt.Sscanf(port, "%d", &value); err != nil {
		t.Fatal(err)
	}
	return value
}

func TestRunScheduledAppCallsTheAutomationBridge(t *testing.T) {
	a, _, _ := testApp(t)
	var seen struct {
		path   string
		bearer string
		body   map[string]any
	}
	fakeCompanion(t, func(w http.ResponseWriter, r *http.Request) {
		seen.path = r.URL.Path
		seen.bearer = r.Header.Get("Authorization")
		_ = json.NewDecoder(r.Body).Decode(&seen.body)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"appId":"news","action":"daily-news","result":"Wrote 3 drafts for calgary.","flow":[{"label":"3 stories collected","status":"done"},{"label":"Waiting for manual review","status":"done"}]}`))
	})
	outcome, err := a.runScheduledApp(schedule.Schedule{AppID: "news", Action: "daily-news", Config: map[string]any{"region": "calgary", "count": 5}})
	if err != nil {
		t.Fatalf("run = %v", err)
	}
	if outcome.Result != "Wrote 3 drafts for calgary." {
		t.Fatalf("result = %q", outcome.Result)
	}
	if len(outcome.Flow) != 2 || outcome.Flow[0].Label != "3 stories collected" || outcome.Flow[0].Status != "done" {
		t.Fatalf("flow = %+v", outcome.Flow)
	}
	if seen.path != "/api/automation/actions/news" {
		t.Fatalf("path = %q", seen.path)
	}
	if seen.bearer != "Bearer test-bearer-token" {
		t.Fatalf("bearer = %q", seen.bearer)
	}
	if seen.body["action"] != "daily-news" {
		t.Fatalf("body = %+v", seen.body)
	}
	config, _ := seen.body["config"].(map[string]any)
	if config["count"] != float64(5) {
		t.Fatalf("config = %+v", config)
	}
}

func TestRunScheduledAppMapsAFailedAnswer(t *testing.T) {
	a, _, _ := testApp(t)
	fakeCompanion(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":false,"appId":"news","action":"daily-news","error":"the draft could not be written: denied","flow":[{"label":"3 stories collected","status":"done"},{"label":"3 drafts written","status":"error"}]}`))
	})
	outcome, err := a.runScheduledApp(schedule.Schedule{AppID: "news", Action: "daily-news"})
	if err == nil || !strings.Contains(err.Error(), "the draft could not be written: denied") {
		t.Fatalf("error = %v", err)
	}
	if len(outcome.Flow) != 2 || outcome.Flow[1].Status != "error" {
		t.Fatalf("flow = %+v", outcome.Flow)
	}
}

func TestRunScheduledAppMapsTheStatusCodes(t *testing.T) {
	cases := []struct {
		status int
		body   string
		want   string
	}{
		{http.StatusBadRequest, `{"ok":false,"error":"the app does not offer the action"}`, "the app does not offer the action"},
		{http.StatusForbidden, `{"ok":false}`, "did not come from this machine"},
		{http.StatusConflict, `{"ok":false}`, "already runs an action"},
		{http.StatusInternalServerError, `{"ok":false}`, "the companion answered with the status 500"},
	}
	for _, c := range cases {
		a, _, _ := testApp(t)
		fakeCompanion(t, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(c.status)
			_, _ = w.Write([]byte(c.body))
		})
		_, err := a.runScheduledApp(schedule.Schedule{AppID: "news", Action: "daily-news"})
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Fatalf("status %d error = %v, want %q", c.status, err, c.want)
		}
	}
}

func TestRunScheduledAppRefusesAnUninstalledApp(t *testing.T) {
	a, _, _ := testApp(t)
	if _, err := a.runScheduledApp(schedule.Schedule{AppID: "../../evil", Action: "daily-news"}); err == nil {
		t.Fatal("an app id outside the installed set should be refused")
	}
}

func TestRunScheduledAppReportsAMissingCompanion(t *testing.T) {
	a, _, _ := testApp(t)
	empty := t.TempDir()
	t.Setenv("LOCALAPPDATA", empty)
	t.Setenv("LILE_APPS_DATA_DIR", filepath.Join(empty, "missing"))
	_, err := a.runScheduledApp(schedule.Schedule{AppID: "news", Action: "daily-news"})
	if err == nil || !strings.Contains(err.Error(), "Lite Cowork Apps") {
		t.Fatalf("error = %v", err)
	}
}

func TestCompanionAddressRefusesAForwardedEndpoint(t *testing.T) {
	if _, err := companionAddress(companionEndpoint{Port: 17842, Address: "192.168.1.20:17842"}); err == nil {
		t.Fatal("a forwarded endpoint should be refused")
	}
	if _, err := companionAddress(companionEndpoint{Port: 17842, Address: "127.0.0.1:17842"}); err != nil {
		t.Fatalf("a loopback endpoint should be accepted: %v", err)
	}
}

func TestScheduleRunThroughTheBridgeStoresTheFlow(t *testing.T) {
	_, _, h := testApp(t)
	fakeCompanion(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"appId":"news","action":"daily-news","result":"Wrote 3 drafts.","flow":[{"label":"3 drafts written","status":"done"}]}`))
	})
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
		if len(rows) == 1 && rows[0].Result != "" {
			if rows[0].Result != "Wrote 3 drafts." {
				t.Fatalf("result = %q", rows[0].Result)
			}
			if rows[0].LastErr != "" {
				t.Fatalf("last error = %q", rows[0].LastErr)
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("the run did not reach the schedule: %+v", rows)
		}
		time.Sleep(50 * time.Millisecond)
	}
}
