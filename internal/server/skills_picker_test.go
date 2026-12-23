package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeSkillFolder(t *testing.T, root, name string) string {
	t.Helper()
	folder := filepath.Join(root, name)
	if err := os.MkdirAll(folder, 0755); err != nil {
		t.Fatal(err)
	}
	content := "---\nname: " + name + "\ndescription: Picker test skill.\n---\nUse the skill.\n"
	if err := os.WriteFile(filepath.Join(folder, "SKILL.md"), []byte(content), 0644); err != nil {
		t.Fatal(err)
	}
	return folder
}

func decodeSkillResponse(t *testing.T, body []byte) map[string]any {
	t.Helper()
	result := map[string]any{}
	if err := json.Unmarshal(body, &result); err != nil {
		t.Fatalf("decode response %s: %v", body, err)
	}
	return result
}

func TestSkillFolderPickerTitleNamesTheSkillRequirement(t *testing.T) {
	if !strings.Contains(skillFolderPickerTitle, "SKILL.md") {
		t.Fatalf("picker title = %q, want it to mention SKILL.md", skillFolderPickerTitle)
	}
}

func TestSkillsPickerReviewsSelectionBeforeConfirmedImport(t *testing.T) {
	app, state, handler := testApp(t)
	source := writeSkillFolder(t, t.TempDir(), "MySkill")
	picked := false
	app.pickSkill = func() (string, error) {
		picked = true
		if !app.files.TryLock() {
			t.Error("files lock was held while the skill picker was open")
			return source, nil
		}
		app.files.Unlock()
		return source, nil
	}
	response := request(t, handler, "POST", "/api/skills/inspect", map[string]any{"path": ""})
	if response.Code != 200 {
		t.Fatalf("picker status = %d: %s", response.Code, response.Body)
	}
	if !picked {
		t.Fatal("skill picker was not used for an empty path")
	}
	result := decodeSkillResponse(t, response.Body.Bytes())
	if result["name"] != "myskill" || result["sourceName"] != "MySkill" || result["description"] != "Picker test skill." {
		t.Fatalf("unexpected skill preview = %v", result)
	}
	previewID, ok := result["previewId"].(string)
	if !ok || previewID == "" {
		t.Fatalf("missing preview id: %v", result)
	}
	if _, err := os.Stat(filepath.Join(state, "skills", "myskill", "SKILL.md")); !os.IsNotExist(err) {
		t.Fatalf("inspection wrote an installed skill before confirmation: %v", err)
	}
	installed := request(t, handler, "POST", "/api/skills", map[string]any{"preview": previewID})
	if installed.Code != 200 || decodeSkillResponse(t, installed.Body.Bytes())["name"] != "myskill" {
		t.Fatalf("confirmed import response = %d %s", installed.Code, installed.Body)
	}
	if _, err := os.Stat(filepath.Join(state, "skills", "myskill", "SKILL.md")); err != nil {
		t.Fatalf("confirmed skill missing: %v", err)
	}
	replay := request(t, handler, "POST", "/api/skills", map[string]any{"preview": previewID})
	if replay.Code != 400 || !strings.Contains(replay.Body.String(), "expired") {
		t.Fatalf("preview ticket was reusable: %d %s", replay.Code, replay.Body)
	}
	list := request(t, handler, "GET", "/api/state", nil)
	if !strings.Contains(list.Body.String(), `"name":"myskill"`) {
		t.Fatalf("imported skill missing from state: %s", list.Body)
	}
}

func TestSkillsPickerCancellationReturnsCancelledWithoutError(t *testing.T) {
	app, state, handler := testApp(t)
	app.pickSkill = func() (string, error) { return "", errFolderPickerCancelled }
	response := request(t, handler, "POST", "/api/skills/inspect", map[string]any{"path": ""})
	if response.Code != 200 {
		t.Fatalf("cancelled status = %d: %s", response.Code, response.Body)
	}
	result := decodeSkillResponse(t, response.Body.Bytes())
	if result["cancelled"] != true {
		t.Fatalf("cancelled response = %v, want cancelled true", result)
	}
	if _, ok := result["error"]; ok {
		t.Fatalf("cancelled response carried an error: %v", result)
	}
	if _, err := os.Stat(filepath.Join(state, "skills")); !os.IsNotExist(err) {
		t.Fatalf("cancelled picker created the skills store: %v", err)
	}
}

func TestSkillsPickerFailureAndEmptySelectionAreRejected(t *testing.T) {
	t.Run("picker failure", func(t *testing.T) {
		app, _, handler := testApp(t)
		failure := errors.New("picker process failed")
		app.pickSkill = func() (string, error) { return "", failure }
		response := request(t, handler, "POST", "/api/skills/inspect", map[string]any{"path": ""})
		if response.Code != 400 || !strings.Contains(response.Body.String(), failure.Error()) {
			t.Fatalf("picker failure response = %d %s", response.Code, response.Body)
		}
		if strings.Contains(response.Body.String(), `"cancelled":true`) {
			t.Fatalf("picker failure reported cancellation: %s", response.Body)
		}
	})
	t.Run("empty selection", func(t *testing.T) {
		app, _, handler := testApp(t)
		app.pickSkill = func() (string, error) { return "", nil }
		response := request(t, handler, "POST", "/api/skills/inspect", map[string]any{"path": ""})
		if response.Code != 400 || !strings.Contains(response.Body.String(), "empty path") {
			t.Fatalf("empty selection response = %d %s", response.Code, response.Body)
		}
	})
}

func TestSkillsImportKeepsValidationAndToggleUnchanged(t *testing.T) {
	app, state, handler := testApp(t)
	source := writeSkillFolder(t, t.TempDir(), "MySkill")
	app.pickSkill = func() (string, error) {
		t.Error("skill picker must not run when a path is supplied")
		return "", nil
	}
	withoutReview := request(t, handler, "POST", "/api/skills", map[string]any{"path": source})
	if withoutReview.Code != 400 {
		t.Fatalf("unreviewed install was accepted: %d %s", withoutReview.Code, withoutReview.Body)
	}
	response := request(t, handler, "POST", "/api/skills/inspect", map[string]any{"path": source})
	if response.Code != 200 {
		t.Fatalf("inspect status = %d: %s", response.Code, response.Body)
	}
	result := decodeSkillResponse(t, response.Body.Bytes())
	if result["name"] != "myskill" {
		t.Fatalf("preview name = %v, want %q", result["name"], "myskill")
	}
	previewID := result["previewId"].(string)
	installed := request(t, handler, "POST", "/api/skills", map[string]any{"preview": previewID})
	if installed.Code != 200 {
		t.Fatalf("confirmed import status = %d: %s", installed.Code, installed.Body)
	}

	app.pickSkill = func() (string, error) {
		t.Error("skill picker must not run for a toggle")
		return "", nil
	}
	toggle := request(t, handler, "POST", "/api/skills", map[string]any{"name": "myskill", "enabled": false})
	if toggle.Code != 200 {
		t.Fatalf("toggle status = %d: %s", toggle.Code, toggle.Body)
	}
	toggled := decodeSkillResponse(t, toggle.Body.Bytes())
	if toggled["ok"] != true {
		t.Fatalf("toggle response = %v, want ok", toggled)
	}
	list := request(t, handler, "GET", "/api/state", nil)
	var skillState struct {
		Skills []struct {
			Name    string `json:"name"`
			Enabled bool   `json:"enabled"`
		} `json:"skills"`
	}
	if err := json.Unmarshal(list.Body.Bytes(), &skillState); err != nil {
		t.Fatalf("decode state %s: %v", list.Body, err)
	}
	disabled := false
	for _, skill := range skillState.Skills {
		if skill.Name == "myskill" {
			disabled = !skill.Enabled
		}
	}
	if !disabled {
		t.Fatalf("toggle did not disable the skill: %s", list.Body)
	}

	invalid := writeSkillFolder(t, t.TempDir(), "NoMarkdown")
	if err := os.Remove(filepath.Join(invalid, "SKILL.md")); err != nil {
		t.Fatal(err)
	}
	rejected := request(t, handler, "POST", "/api/skills/inspect", map[string]any{"path": invalid})
	if rejected.Code != 400 || !strings.Contains(rejected.Body.String(), "SKILL.md") {
		t.Fatalf("folder without SKILL.md response = %d %s", rejected.Code, rejected.Body)
	}
	if _, err := os.Stat(filepath.Join(state, "skills", "nomarkdown")); !os.IsNotExist(err) {
		t.Fatalf("rejected import created a skill folder: %v", err)
	}
}

func TestSkillReviewTicketRejectsSourceChangedAfterPreview(t *testing.T) {
	_, state, handler := testApp(t)
	source := writeSkillFolder(t, t.TempDir(), "ChangedSkill")
	previewResponse := request(t, handler, "POST", "/api/skills/inspect", map[string]any{"path": source})
	if previewResponse.Code != 200 {
		t.Fatalf("inspect status = %d: %s", previewResponse.Code, previewResponse.Body)
	}
	preview := decodeSkillResponse(t, previewResponse.Body.Bytes())
	previewID, ok := preview["previewId"].(string)
	if !ok || previewID == "" {
		t.Fatalf("missing review ticket: %v", preview)
	}
	if err := os.WriteFile(filepath.Join(source, "SKILL.md"), []byte("---\nname: ChangedSkill\ndescription: Modified after review.\n---\n"), 0644); err != nil {
		t.Fatal(err)
	}
	install := request(t, handler, "POST", "/api/skills", map[string]any{"preview": previewID})
	if install.Code != 400 || !strings.Contains(install.Body.String(), "changed after review") {
		t.Fatalf("changed skill was installed: %d %s", install.Code, install.Body)
	}
	if _, err := os.Stat(filepath.Join(state, "skills", "changedskill")); !os.IsNotExist(err) {
		t.Fatalf("changed skill wrote into the store: %v", err)
	}
	// Failed confirmation consumes the ticket. The user must inspect again.
	retry := request(t, handler, "POST", "/api/skills", map[string]any{"preview": previewID})
	if retry.Code != 400 || !strings.Contains(retry.Body.String(), "expired") {
		t.Fatalf("failed review ticket could be replayed: %d %s", retry.Code, retry.Body)
	}
}

func TestSkillImportRoutesRejectNonLocalRequests(t *testing.T) {
	app, _, handler := testApp(t)
	called := false
	app.pickSkill = func() (string, error) { called = true; return "", nil }
	for _, target := range []string{"/api/skills/inspect", "/api/skills"} {
		req := httptest.NewRequest(http.MethodPost, target, strings.NewReader(`{"path":""}`))
		req.RemoteAddr = "192.0.2.1:43120"
		req.Host = "127.0.0.1"
		req.Header.Set("Content-Type", "application/json")
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, req)
		if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), "Windows host only") {
			t.Fatalf("remote skill request %s was accepted: %d %s", target, response.Code, response.Body)
		}
	}
	if called {
		t.Fatal("remote request invoked the native folder picker")
	}
}
