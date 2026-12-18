package server

import (
	"encoding/json"
	"errors"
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

func TestSkillsPickerImportsSelectionAndReturnsLowercaseName(t *testing.T) {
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
	response := request(t, handler, "POST", "/api/skills", map[string]any{"path": ""})
	if response.Code != 200 {
		t.Fatalf("picker status = %d: %s", response.Code, response.Body)
	}
	if !picked {
		t.Fatal("skill picker was not used for an empty path")
	}
	result := decodeSkillResponse(t, response.Body.Bytes())
	if result["name"] != "myskill" {
		t.Fatalf("imported name = %v, want %q", result["name"], "myskill")
	}
	if result["ok"] != true {
		t.Fatalf("import response = %v, want ok", result)
	}
	if _, err := os.Stat(filepath.Join(state, "skills", "myskill", "SKILL.md")); err != nil {
		t.Fatalf("imported skill folder missing: %v", err)
	}
	list := request(t, handler, "GET", "/api/state", nil)
	if !strings.Contains(list.Body.String(), `"name":"myskill"`) {
		t.Fatalf("imported skill missing from state: %s", list.Body)
	}
}

func TestSkillsPickerCancellationReturnsCancelledWithoutError(t *testing.T) {
	app, state, handler := testApp(t)
	app.pickSkill = func() (string, error) { return "", errFolderPickerCancelled }
	response := request(t, handler, "POST", "/api/skills", map[string]any{"path": ""})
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
		response := request(t, handler, "POST", "/api/skills", map[string]any{"path": ""})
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
		response := request(t, handler, "POST", "/api/skills", map[string]any{"path": ""})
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
	response := request(t, handler, "POST", "/api/skills", map[string]any{"path": source})
	if response.Code != 200 {
		t.Fatalf("import status = %d: %s", response.Code, response.Body)
	}
	result := decodeSkillResponse(t, response.Body.Bytes())
	if result["name"] != "myskill" {
		t.Fatalf("imported name = %v, want %q", result["name"], "myskill")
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
	rejected := request(t, handler, "POST", "/api/skills", map[string]any{"path": invalid})
	if rejected.Code != 400 || !strings.Contains(rejected.Body.String(), "SKILL.md") {
		t.Fatalf("folder without SKILL.md response = %d %s", rejected.Code, rejected.Body)
	}
	if _, err := os.Stat(filepath.Join(state, "skills", "nomarkdown")); !os.IsNotExist(err) {
		t.Fatalf("rejected import created a skill folder: %v", err)
	}
}
