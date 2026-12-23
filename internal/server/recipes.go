package server

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
	"lile/skills"
)

var sensitiveRecipePatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=]`),
	regexp.MustCompile(`(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{12,}`),
	regexp.MustCompile(`(?i)\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*\S+`),
	regexp.MustCompile(`(?i)-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----`),
	regexp.MustCompile(`\bAKIA[0-9A-Z]{16}\b`),
	regexp.MustCompile(`\bgh[pousr]_[A-Za-z0-9_]{30,}\b`),
}

func rejectSensitiveRecipeText(value string) error {
	for _, pattern := range sensitiveRecipePatterns {
		if pattern.MatchString(value) {
			return errors.New("recipe content cannot include credentials or authorization headers")
		}
	}
	return nil
}

// Recipe stores one locally reviewed and immutable task prompt version.
type Recipe struct {
	ID           string    `json:"id"`
	Version      int       `json:"version"`
	TaskID       string    `json:"taskId"`
	Name         string    `json:"name"`
	Prompt       string    `json:"prompt"`
	Workspace    string    `json:"workspace"`
	Skill        string    `json:"skill,omitempty"`
	SkillVersion string    `json:"skillVersion,omitempty"`
	Enabled      bool      `json:"enabled"`
	Created      time.Time `json:"created"`
}

func (a *App) ensureRecipes() error {
	_, err := a.db.Exec(`CREATE TABLE IF NOT EXISTS recipes(id TEXT NOT NULL,version INTEGER NOT NULL,task_id TEXT NOT NULL,info TEXT NOT NULL,created TEXT NOT NULL,PRIMARY KEY(id,version)); CREATE INDEX IF NOT EXISTS recipes_by_task ON recipes(task_id,version);`)
	return err
}

func (a *App) recipesHTTP(w http.ResponseWriter, r *http.Request) error {
	if err := a.ensureRecipes(); err != nil {
		return err
	}
	rest := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/recipes"), "/")
	if rest == "" {
		switch r.Method {
		case http.MethodGet:
			list, err := a.listRecipes()
			if err != nil {
				return err
			}
			respond(w, object{"recipes": list}, nil)
		case http.MethodPost:
			var req struct {
				TaskID string `json:"taskId"`
				Name   string `json:"name"`
				Prompt string `json:"prompt"`
			}
			if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxTaskInputBytes+2048)).Decode(&req); err != nil {
				return err
			}
			recipe, err := a.createRecipe(req.TaskID, req.Name, req.Prompt)
			if err != nil {
				return err
			}
			respond(w, recipe, nil)
		default:
			http.NotFound(w, r)
		}
		return nil
	}
	id, action, _ := strings.Cut(rest, "/")
	if id != "" && action == "versions" && r.Method == http.MethodGet {
		versions, err := a.recipeVersions(id)
		if errors.Is(err, sql.ErrNoRows) {
			http.NotFound(w, r)
			return nil
		}
		if err != nil {
			return err
		}
		respond(w, object{"recipes": versions}, nil)
		return nil
	}
	if id == "" || action != "toggle" || r.Method != http.MethodPost {
		http.NotFound(w, r)
		return nil
	}
	recipe, err := a.toggleRecipe(id)
	if errors.Is(err, sql.ErrNoRows) {
		http.NotFound(w, r)
		return nil
	}
	if err != nil {
		return err
	}
	respond(w, recipe, nil)
	return nil
}

func (a *App) createRecipe(taskID, name, prompt string) (Recipe, error) {
	taskID, name, prompt = strings.TrimSpace(taskID), strings.TrimSpace(name), strings.TrimSpace(prompt)
	if taskID == "" || name == "" || prompt == "" || len(name) > 160 || len(prompt) > maxTaskInputBytes {
		return Recipe{}, errors.New("taskId, name and reviewed prompt are required and must fit within their size limits")
	}
	if err := rejectSensitiveRecipeText(prompt); err != nil {
		return Recipe{}, err
	}
	task, err := a.task(taskID)
	if err != nil {
		return Recipe{}, errors.New("source task not found")
	}
	if (task.Status != "applied" && task.Status != "done") || task.Intent == "ask" || task.ChatOnly || task.Engine == "local" || (task.Status == "done" && len(task.Changes) != 0) {
		return Recipe{}, errors.New("only a completed non-local work task can become a recipe; done tasks must have no file changes")
	}
	projects, err := a.projects()
	if err != nil {
		return Recipe{}, err
	}
	workspaceFound := false
	for _, project := range projects {
		if project.ID == task.Workspace {
			workspaceFound = true
			break
		}
	}
	if !workspaceFound {
		return Recipe{}, errors.New("source task workspace is no longer available")
	}
	skillVersion := ""
	if task.Skill != "" {
		skillVersion, err = skillDigest(filepath.Join(a.dir, "skills"), task.Skill)
		if err != nil {
			return Recipe{}, fmt.Errorf("cannot pin source task skill %q: %w", task.Skill, err)
		}
	}
	a.files.Lock()
	defer a.files.Unlock()
	if err = a.ensureRecipes(); err != nil {
		return Recipe{}, err
	}
	var id string
	var version int
	err = a.db.QueryRow("SELECT id,version FROM recipes WHERE task_id=? ORDER BY version DESC LIMIT 1", taskID).Scan(&id, &version)
	if errors.Is(err, sql.ErrNoRows) {
		id, version, err = uuid.NewString(), 0, nil
	}
	if err != nil {
		return Recipe{}, err
	}
	recipe := Recipe{ID: id, Version: version + 1, TaskID: taskID, Name: name, Prompt: prompt, Workspace: task.Workspace, Skill: task.Skill, SkillVersion: skillVersion, Enabled: true, Created: time.Now()}
	data, err := json.Marshal(recipe)
	if err != nil {
		return Recipe{}, err
	}
	_, err = a.db.Exec("INSERT INTO recipes(id,version,task_id,info,created) VALUES(?,?,?,?,?)", recipe.ID, recipe.Version, taskID, string(data), recipe.Created.UTC().Format(time.RFC3339Nano))
	return recipe, err
}

func (a *App) listRecipes() ([]Recipe, error) {
	if err := a.ensureRecipes(); err != nil {
		return nil, err
	}
	rows, err := a.db.Query(`SELECT r.info FROM recipes r WHERE r.version=(SELECT MAX(v.version) FROM recipes v WHERE v.id=r.id) ORDER BY r.created DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []Recipe{}
	for rows.Next() {
		var recipe Recipe
		var raw string
		if err = rows.Scan(&raw); err != nil {
			return nil, err
		}
		if err = json.Unmarshal([]byte(raw), &recipe); err != nil {
			return nil, err
		}
		list = append(list, recipe)
	}
	return list, rows.Err()
}

func (a *App) recipeVersion(id string, version int) (Recipe, error) {
	if err := a.ensureRecipes(); err != nil {
		return Recipe{}, err
	}
	var raw string
	if err := a.db.QueryRow("SELECT info FROM recipes WHERE id=? AND version=?", id, version).Scan(&raw); err != nil {
		return Recipe{}, err
	}
	var recipe Recipe
	err := json.Unmarshal([]byte(raw), &recipe)
	return recipe, err
}

func (a *App) recipeVersions(id string) ([]Recipe, error) {
	if err := a.ensureRecipes(); err != nil {
		return nil, err
	}
	rows, err := a.db.Query("SELECT info FROM recipes WHERE id=? ORDER BY version DESC", id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []Recipe{}
	for rows.Next() {
		var raw string
		var recipe Recipe
		if err = rows.Scan(&raw); err != nil {
			return nil, err
		}
		if err = json.Unmarshal([]byte(raw), &recipe); err != nil {
			return nil, err
		}
		list = append(list, recipe)
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	if len(list) == 0 {
		return nil, sql.ErrNoRows
	}
	return list, nil
}

func (a *App) recipeEnabled(id string) bool {
	if err := a.ensureRecipes(); err != nil {
		return false
	}
	var raw string
	err := a.db.QueryRow(`SELECT info FROM recipes WHERE id=? AND version=(SELECT MAX(version) FROM recipes WHERE id=?)`, id, id).Scan(&raw)
	if err != nil {
		return false
	}
	var recipe Recipe
	return json.Unmarshal([]byte(raw), &recipe) == nil && recipe.Enabled
}

func (a *App) toggleRecipe(id string) (Recipe, error) {
	a.files.Lock()
	defer a.files.Unlock()
	var raw string
	err := a.db.QueryRow(`SELECT info FROM recipes WHERE id=? AND version=(SELECT MAX(version) FROM recipes WHERE id=?)`, id, id).Scan(&raw)
	if err != nil {
		return Recipe{}, err
	}
	var recipe Recipe
	if err = json.Unmarshal([]byte(raw), &recipe); err != nil {
		return Recipe{}, err
	}
	recipe.Enabled = !recipe.Enabled
	data, err := json.Marshal(recipe)
	if err != nil {
		return Recipe{}, err
	}
	_, err = a.db.Exec("UPDATE recipes SET info=? WHERE id=? AND version=?", string(data), id, recipe.Version)
	return recipe, err
}

func skillDigest(dir, name string) (string, error) {
	tmp, err := os.MkdirTemp("", "lile-skill-version-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(tmp)
	dest := filepath.Join(tmp, "skill")
	if _, err = skills.Prepare(dir, name, dest); err != nil {
		return "", err
	}
	var paths []string
	err = filepath.WalkDir(dest, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.Type()&os.ModeSymlink != 0 {
			return errors.New("skill copy contains a symbolic link")
		}
		if entry.Type().IsRegular() {
			rel, e := filepath.Rel(dest, path)
			if e != nil {
				return e
			}
			paths = append(paths, rel)
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	sort.Strings(paths)
	hash := sha256.New()
	for _, rel := range paths {
		data, e := os.ReadFile(filepath.Join(dest, rel))
		if e != nil {
			return "", e
		}
		_, _ = hash.Write([]byte(filepath.ToSlash(rel) + "\x00"))
		_, _ = hash.Write(data)
		_, _ = hash.Write([]byte{0})
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

func renderRecipePrompt(template string, params map[string]string) (string, error) {
	if err := rejectSensitiveRecipeText(template); err != nil {
		return "", err
	}
	if len(params) > 64 {
		return "", errors.New("recipe accepts at most 64 parameters")
	}
	used := map[string]bool{}
	var out strings.Builder
	for i := 0; i < len(template); {
		start := strings.Index(template[i:], "{{")
		if start < 0 {
			out.WriteString(template[i:])
			break
		}
		start += i
		out.WriteString(template[i:start])
		relEnd := strings.Index(template[start+2:], "}}")
		if relEnd < 0 {
			return "", errors.New("recipe has an incomplete parameter placeholder")
		}
		end := start + 2 + relEnd
		key := strings.TrimSpace(template[start+2 : end])
		if key == "" || len(key) > 128 || strings.ContainsAny(key, "{}") {
			return "", errors.New("recipe has an invalid parameter name")
		}
		value, ok := params[key]
		if !ok {
			return "", fmt.Errorf("missing recipe parameter %q", key)
		}
		if strings.Contains(value, "{{") || strings.Contains(value, "}}") {
			return "", fmt.Errorf("recipe parameter %q contains a placeholder", key)
		}
		if err := rejectSensitiveRecipeText(value); err != nil {
			return "", fmt.Errorf("recipe parameter %q: %w", key, err)
		}
		used[key] = true
		out.WriteString(value)
		i = end + 2
	}
	for key := range params {
		if !used[key] {
			return "", fmt.Errorf("unexpected recipe parameter %q", key)
		}
	}
	return out.String(), nil
}

func skillAvailable(dir, name, expected string) error {
	if name == "" {
		if expected != "" {
			return errors.New("recipe skill version is invalid")
		}
		return nil
	}
	actual, err := skillDigest(dir, name)
	if err != nil {
		return err
	}
	if actual != expected {
		return fmt.Errorf("skill %q changed since recipe version was approved", name)
	}
	return nil
}

func workspaceExists(projects []Project, id string) error {
	if id == "" {
		return errors.New("select a workspace")
	}
	for _, project := range projects {
		if project.ID == id {
			return nil
		}
	}
	return errors.New("workspace not found")
}
