package skills

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestListSetAndJSONContract(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "skills")
	list, err := List(dir)
	if err != nil {
		t.Fatal(err)
	}
	byName := map[string]Skill{}
	for _, skill := range list {
		byName[skill.Name] = skill
	}
	for _, name := range []string{"docs", "ppt", "data-analysis", "research", "report"} {
		if skill, ok := byName[name]; !ok || !skill.Enabled || skill.Description == "" {
			t.Fatalf("missing or invalid built-in %q: %#v", name, skill)
		}
	}
	encoded, err := json.Marshal(byName["report"])
	if err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{`"name":"report"`, `"description":`, `"enabled":true`} {
		if !strings.Contains(string(encoded), field) {
			t.Fatalf("JSON is missing %s: %s", field, encoded)
		}
	}
	if err := Set(dir, "report", false); err != nil {
		t.Fatal(err)
	}
	if err := Set(dir, "report", true); err != nil {
		t.Fatal(err)
	}
	if err := Set(dir, "report", false); err != nil {
		t.Fatal(err)
	}
	list, err = List(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, skill := range list {
		if skill.Name == "report" && skill.Enabled {
			t.Fatal("Set(false) did not persist")
		}
	}
	if err := Set(dir, "missing", true); err == nil {
		t.Fatal("Set accepted an unknown skill")
	}
}

func TestImportListSetPrepareAndNoSelection(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "store")
	source := filepath.Join(root, "my-skill")
	if err := os.Mkdir(source, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(source, "scripts"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "SKILL.md"), []byte("---\nname: my-skill\ndescription: Imported test skill.\n---\nUse the script.\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "scripts", "run.py"), []byte("print('ok')\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := Import(dir, source); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "scripts", "run.py"), []byte("changed\n"), 0644); err != nil {
		t.Fatal(err)
	}
	imported, err := os.ReadFile(filepath.Join(dir, "my-skill", "scripts", "run.py"))
	if err != nil || string(imported) != "print('ok')\n" {
		t.Fatalf("import did not copy script contents: %q, %v", imported, err)
	}
	list, err := List(dir)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, skill := range list {
		if skill.Name == "my-skill" && skill.Enabled && skill.Description == "Imported test skill." {
			found = true
		}
	}
	if !found {
		t.Fatal("imported skill missing from list")
	}
	if prompt, err := Prepare(dir, "", filepath.Join(root, "unused")); err != nil || prompt != "" {
		t.Fatalf("no selection should be empty: %q, %v", prompt, err)
	}
	prepared := filepath.Join(root, "prepared")
	prompt, err := Prepare(dir, "my-skill", prepared)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(prompt, "/opt/skill") || !strings.Contains(prompt, "Imported test skill") {
		t.Fatalf("prompt does not include skill/mount instructions: %s", prompt)
	}
	if data, err := os.ReadFile(filepath.Join(prepared, "scripts", "run.py")); err != nil || string(data) != "print('ok')\n" {
		t.Fatalf("prepared script mismatch: %q, %v", data, err)
	}
	if _, err := Prepare(dir, "my-skill", prepared); err == nil {
		t.Fatal("Prepare overwrote an existing destination")
	}
	if err := Set(dir, "my-skill", false); err != nil {
		t.Fatal(err)
	}
	if _, err := Prepare(dir, "my-skill", filepath.Join(root, "disabled")); err == nil {
		t.Fatal("Prepare accepted a disabled skill")
	}
}

func TestReviewedSkillImportDoesNotWriteBeforeConfirmationAndRejectsChanges(t *testing.T) {
	root := t.TempDir()
	store := filepath.Join(root, "store")
	source := filepath.Join(root, "reviewed-skill")
	if err := os.Mkdir(source, 0755); err != nil {
		t.Fatal(err)
	}
	readme := filepath.Join(source, "SKILL.md")
	if err := os.WriteFile(readme, []byte("---\nname: reviewed-skill\ndescription: Harmless fixture.\n---\nNo scripts.\n"), 0644); err != nil {
		t.Fatal(err)
	}
	preview, err := InspectImport(source)
	if err != nil {
		t.Fatal(err)
	}
	if preview.Name != "reviewed-skill" || preview.FileCount != 1 || preview.TotalBytes == 0 || preview.Fingerprint == "" {
		t.Fatalf("unexpected preview: %#v", preview)
	}
	if _, err := os.Stat(store); !os.IsNotExist(err) {
		t.Fatalf("preview changed installed store: %v", err)
	}
	if err := os.WriteFile(readme, []byte("---\nname: reviewed-skill\ndescription: Changed after review.\n---\nNo scripts.\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := ImportReviewedSkill(store, source, preview.Fingerprint); err == nil || !strings.Contains(err.Error(), "changed after review") {
		t.Fatalf("changed source was not rejected: %v", err)
	}
	if _, err := os.Stat(filepath.Join(store, "reviewed-skill")); !os.IsNotExist(err) {
		t.Fatalf("changed import created installed content: %v", err)
	}
	preview, err = InspectImport(source)
	if err != nil {
		t.Fatal(err)
	}
	name, err := ImportReviewedSkill(store, source, preview.Fingerprint)
	if err != nil || name != "reviewed-skill" {
		t.Fatalf("confirmed import = %q, %v", name, err)
	}
	if _, err := ImportReviewedSkill(store, source, preview.Fingerprint); err == nil {
		t.Fatal("stale preview fingerprint was accepted after install")
	}
}

func TestImportRejectsUnsafeContentAndSymlinks(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "store")
	source := filepath.Join(root, "unsafe")
	if err := os.Mkdir(source, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "SKILL.md"), []byte("---\nname: unsafe\ndescription: Unsafe test skill.\n---\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, ".env"), []byte("NOT_A_SECRET\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := Import(dir, source); err == nil {
		t.Fatal("Import accepted a secret-prone filename")
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("failed import made destination store: %v", err)
	}
	_ = os.Remove(filepath.Join(source, ".env"))
	if err := os.WriteFile(filepath.Join(source, "script.py"), []byte("token = 'ghp_123456789012345678901234567890123456'\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := Import(dir, source); err == nil {
		t.Fatal("Import accepted a likely credential in a file")
	}
	_ = os.Remove(filepath.Join(source, "script.py"))
	if runtime.GOOS != "windows" {
		outside := filepath.Join(root, "outside.txt")
		if err := os.WriteFile(outside, []byte("outside"), 0644); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, filepath.Join(source, "linked.txt")); err == nil {
			if err := Import(dir, source); err == nil {
				t.Fatal("Import accepted a symlink")
			}
		}
	}
}

func TestBuiltinReportPrepareIncludesScriptsAndPinnedInvocation(t *testing.T) {
	root := t.TempDir()
	prepared := filepath.Join(root, "report")
	prompt, err := Prepare(filepath.Join(root, "store"), "report", prepared)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(prompt, `python3 -m pip install`) || !strings.Contains(prompt, `tabulate==0.9.0`) || !strings.Contains(prompt, `$PIP_INDEX_URL`) {
		t.Fatal("report skill prompt is missing its exact dependency invocation")
	}
	for _, file := range []string{"scripts/report.py", "scripts/test_report.py"} {
		if _, err := os.Stat(filepath.Join(prepared, file)); err != nil {
			t.Fatalf("prepared report skill missing %s: %v", file, err)
		}
	}
}

func TestPrepareRequiresAbsoluteNewDestination(t *testing.T) {
	if _, err := Prepare("", "docs", "relative-destination"); err == nil {
		t.Fatal("Prepare accepted a relative destination")
	}
	root := t.TempDir()
	existing := filepath.Join(root, "existing")
	if err := os.Mkdir(existing, 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := Prepare("", "docs", existing); err == nil {
		t.Fatal("Prepare accepted an existing directory")
	}
}
