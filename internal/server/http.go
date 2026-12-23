package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/google/uuid"
	"lile/internal/pairing"
	"lile/internal/provider"
	"lile/internal/sandbox"
	"lile/internal/workspace"
	"lile/skills"
)

type object map[string]any

type pendingSkillPreview struct {
	path        string
	fingerprint string
	expires     time.Time
	cleanupRoot string
	repository  string
	skillPath   string
	commit      string
}

func respond(w http.ResponseWriter, v any, err error) {
	w.Header().Set("Content-Type", "application/json")
	if err != nil {
		w.WriteHeader(400)
		v = object{"error": err.Error()}
	}
	_ = json.NewEncoder(w).Encode(v)
}

var errFolderPickerCancelled = errors.New("folder selection cancelled")

func pick() (string, error) {
	cmd := exec.Command("powershell.exe", "-NoProfile", "-STA", "-NonInteractive", "-Command",
		`[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='Choose a folder to share with Lite Cowork'; if ($d.ShowDialog() -eq 'OK') { [Console]::Write($d.SelectedPath) }`)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	b, err := cmd.Output()
	s := strings.TrimSpace(strings.TrimPrefix(string(b), "\ufeff"))
	if s == "" {
		return "", errors.New("folder selection cancelled")
	}
	return s, err
}

const (
	maxTaskInputBytes     = 128 << 10
	maxTaskMultipartExtra = 256 << 10
)

func taskRequest(w http.ResponseWriter, r *http.Request) (Task, []sandbox.Attachment, error) {
	contentType := r.Header.Get("Content-Type")
	mediaType, _, mediaErr := mime.ParseMediaType(contentType)
	if mediaErr != nil && strings.HasPrefix(strings.ToLower(contentType), "multipart/form-data") {
		return Task{}, nil, errors.New("invalid multipart task request")
	}
	if mediaType != "multipart/form-data" {
		var t Task
		err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxTaskInputBytes)).Decode(&t)
		if err == nil {
			err = validateTaskEnvelope(t, nil)
		}
		return t, nil, err
	}

	r.Body = http.MaxBytesReader(w, r.Body, sandbox.MaxAttachmentBytes+maxTaskMultipartExtra)
	reader, err := r.MultipartReader()
	if err != nil {
		return Task{}, nil, errors.New("invalid multipart task request")
	}
	var input []byte
	inputSeen := false
	var attachments []sandbox.Attachment
	remaining := int64(sandbox.MaxAttachmentBytes)
	for {
		part, nextErr := reader.NextPart()
		if errors.Is(nextErr, io.EOF) {
			break
		}
		if nextErr != nil {
			return Task{}, nil, errors.New("invalid multipart task request")
		}
		_, params, dispositionErr := mime.ParseMediaType(part.Header.Get("Content-Disposition"))
		if dispositionErr != nil || params["name"] == "" {
			return Task{}, nil, errors.New("invalid multipart task field")
		}
		field := params["name"]
		filename, hasFilename := params["filename"]
		if params["filename*"] != "" {
			return Task{}, nil, errors.New("extended attachment filenames are not supported")
		}
		switch field {
		case "input":
			if inputSeen || hasFilename {
				return Task{}, nil, errors.New("multipart task input must be one JSON field")
			}
			inputSeen = true
			input, err = io.ReadAll(io.LimitReader(part, maxTaskInputBytes+1))
			if err != nil || len(input) > maxTaskInputBytes {
				return Task{}, nil, errors.New("task input exceeds 128 KiB")
			}
		case "attachment":
			if len(attachments) >= sandbox.MaxAttachments {
				return Task{}, nil, errors.New("a task accepts at most 20 attachments")
			}
			if !hasFilename || filename == "" || strings.ContainsAny(filename, "/\\") || !workspace.Allowed(filename) {
				return Task{}, nil, errors.New("invalid attachment filename")
			}
			data, readErr := io.ReadAll(io.LimitReader(part, remaining+1))
			if readErr != nil || int64(len(data)) > remaining {
				return Task{}, nil, errors.New("attachment exceeds 16 MiB")
			}
			remaining -= int64(len(data))
			attachments = append(attachments, sandbox.Attachment{Name: filename, Bytes: data})
		default:
			return Task{}, nil, errors.New("unexpected multipart task field")
		}
		if closeErr := part.Close(); closeErr != nil {
			return Task{}, nil, errors.New("invalid multipart task field")
		}
	}
	if _, err = io.Copy(io.Discard, r.Body); err != nil {
		return Task{}, nil, errors.New("multipart task request exceeds size limit")
	}
	if !inputSeen {
		return Task{}, nil, errors.New("multipart task input is required")
	}
	var t Task
	decoder := json.NewDecoder(bytes.NewReader(input))
	if err = decoder.Decode(&t); err != nil {
		return Task{}, nil, errors.New("invalid task input JSON")
	}
	var trailing any
	if err = decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		return Task{}, nil, errors.New("task input must contain one JSON value")
	}
	if t.ID != "" {
		return Task{}, nil, errors.New("multipart task requests cannot choose an id")
	}
	if len(attachments) == 0 {
		return Task{}, nil, errors.New("multipart task requires an attachment")
	}
	if err = validateTaskEnvelope(t, attachments); err != nil {
		return Task{}, nil, err
	}
	return t, attachments, nil
}

func validateTaskEnvelope(t Task, attachments []sandbox.Attachment) error {
	if t.Intent != "" && t.Intent != "ask" && t.Intent != "work" {
		return errors.New("intent must be ask or work")
	}
	if t.Intent == "" && !t.NativeTools.Empty() {
		return errors.New("native tools require an explicit work intent")
	}
	if t.AttachmentDigest != "" {
		return errors.New("attachment digest is host managed")
	}
	if t.Intent == "ask" && (t.WorkspaceWriteback || t.Skill != "" || t.RepeatOf != "" || !t.NativeTools.Empty() || t.LiteIO != nil || len(attachments) != 0) {
		return errors.New("ask tasks cannot select a skill, repeat, use tools, write back, or attach files")
	}
	return nil
}
func (a *App) Handler(ui fs.FS) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if err := a.api(w, r); err != nil {
			respond(w, nil, err)
		}
	})
	mux.Handle("/", http.FileServerFS(ui))
	return mux
}
func (a *App) api(w http.ResponseWriter, r *http.Request) error {
	local := pairing.IsLocal(r)
	op := r.Method + " " + r.URL.Path
	sdir := filepath.Join(a.dir, "skills")
	q := r.URL.Query()
	decode := func(v any) error { return json.NewDecoder(http.MaxBytesReader(w, r.Body, 128<<10)).Decode(v) }
	ok := func() { respond(w, object{"ok": true}, nil) }
	if strings.HasPrefix(r.URL.Path, "/api/native-tools") {
		if !local {
			return errors.New("native tools are available on the local Windows host only")
		}
		return a.nativeToolsHTTP(w, r)
	}
	if strings.HasPrefix(r.URL.Path, "/api/dev-mcp/") {
		if !local {
			return errors.New("debug MCP is available on the local host only")
		}
		return a.debugMCPHTTP(w, r)
	}
	if strings.HasPrefix(r.URL.Path, "/api/checkpoints") {
		if !local {
			return errors.New("checkpoints are available on the local host only")
		}
		return a.checkpointsHTTP(w, r)
	}
	if strings.HasPrefix(r.URL.Path, "/api/liteapp/") {
		return a.runtimeHTTP(w, r)
	}
	if r.URL.Path == "/api/miniapps" || strings.HasPrefix(r.URL.Path, "/api/miniapps/") {
		if _, known := a.windows.Load(r.Header.Get("X-LiteApp-Window")); !known && !strings.HasPrefix(r.URL.Path, "/api/miniapps/icon/") {
			http.NotFound(w, r)
			return nil
		}
		return a.miniappHTTP(w, r)
	}
	if strings.HasPrefix(r.URL.Path, "/api/app-bridge/") {
		id := strings.TrimPrefix(r.URL.Path, "/api/app-bridge/")
		if !a.sessionOK(r, id) {
			http.NotFound(w, r)
			return nil
		}
		a.capabilityHTTP(w, r, id)
		return nil
	}
	if r.URL.Path == "/api/schedules" || strings.HasPrefix(r.URL.Path, "/api/schedules/") {
		return a.schedulesHTTP(w, r)
	}
	if r.URL.Path == "/api/recipes" || strings.HasPrefix(r.URL.Path, "/api/recipes/") {
		if !local {
			return errors.New("recipes are available on the local host only")
		}
		return a.recipesHTTP(w, r)
	}
	if strings.HasPrefix(r.URL.Path, "/api/documents/") {
		if !local {
			return errors.New("open files on the Windows host only")
		}
		return a.documentsHTTP(w, r)
	}
	if op == "POST /api/reports/ask" || op == "POST /api/reports/edit" {
		if !local {
			http.Error(w, "local only", http.StatusForbidden)
			return nil
		}
		if op == "POST /api/reports/edit" {
			return a.editReports(w, r)
		}
		return a.askReport(w, r)
	}
	if strings.HasPrefix(r.URL.Path, "/api/reports/") {
		action := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/reports/"), "/")
		switch action {
		case "scan", "save", "undo":
		default:
			// Business report routes belong to the hosted product only.
			http.NotFound(w, r)
			return nil
		}
		if !local {
			return errors.New("reports are available on the Windows host only")
		}
		return a.reportsHTTP(w, r, action)
	}
	if r.URL.Path == "/api/brain" {
		return a.brainHTTP(w, r)
	}
	switch op {
	case "POST /api/apps/package":
		var pkg struct{ Path string }
		if !local || decode(&pkg) != nil || !validPackagePath(pkg.Path) {
			return errors.New("invalid LiteApp package")
		}
		var err error
		if a.OpenManager != nil {
			err = a.openManager("file:" + pkg.Path)
		} else {
			err = openApps("file:" + pkg.Path)
		}
		if err != nil {
			return err
		}
		ok()
	case "GET /api/apps/catalog":
		if !local {
			return errors.New("local only")
		}
		respond(w, object{"apps": appCatalog()}, nil)
	case "POST /api/apps/composer":
		if !local {
			return errors.New("run application tasks on the Windows host only")
		}
		return a.appComposerHTTP(w, r)
	case "POST /api/apps/open":
		if !local {
			return errors.New("open applications on the Windows host only")
		}
		var launch struct {
			AppID string `json:"appId"`
		}
		if r.ContentLength != 0 {
			if err := decode(&launch); err != nil {
				return err
			}
		}
		if launch.AppID != "" && !appKey.MatchString(launch.AppID) {
			return errors.New("invalid app ID")
		}
		if err := a.openInstalledApp(launch.AppID); err != nil {
			return err
		}
		ok()
	case "POST /api/apps/manager":
		if !local {
			return errors.New("open the Lite App Manager on the Windows host only")
		}
		var launch struct {
			AppID      string `json:"appId"`
			Package    string `json:"package"`
			Standalone bool   `json:"standalone"`
		}
		if r.ContentLength != 0 {
			if err := decode(&launch); err != nil {
				return err
			}
		}
		target, err := managerTargetMode(launch.AppID, launch.Package, launch.Standalone)
		if err != nil {
			return err
		}
		if a.OpenManager == nil {
			if launch.Standalone {
				err = openApps("standalone:" + launch.AppID)
			} else if launch.Package != "" {
				err = openApps(target)
			} else {
				err = a.openInstalledApp(launch.AppID)
			}
		} else {
			err = a.openManager(target)
		}
		if err != nil {
			return err
		}
		ok()
	case "GET /api/access", "POST /api/access":
		return a.accessHTTP(w, r)
	case "PUT /api/file":
		return a.writeHTTP(w, r)
	case "POST /api/browser":
		var req struct{ URL string }
		if err := decode(&req); err != nil {
			return err
		}
		dest, err := url.Parse(req.URL)
		if err != nil || dest.Host == "" || (dest.Scheme != "http" && dest.Scheme != "https") || dest.User != nil {
			return errors.New("expected a web address")
		}
		exe := filepath.Join(resources("browser"), "lile-browser.exe")
		if _, err = os.Stat(exe); err != nil {
			return errors.New("install the Windows version to use the browser")
		}
		cmd := exec.Command(exe, "--browse", dest.String())
		if err = cmd.Start(); err != nil {
			return err
		}
		go cmd.Wait()
		ok()
	case "GET /api/state":
		projects, err := a.projects()
		if err != nil {
			return err
		}
		if !local {
			for i := range projects {
				projects[i].Path = ""
			}
		}
		tasks, err := a.tasks()
		if err != nil {
			return err
		}
		list, err := skills.List(sdir)
		if err != nil {
			return err
		}
		docker := false
		if q.Get("diagnostics") == "1" {
			docker = dockerReady()
		}
		// The published configuration never carries the credential.
		cfg, cfgErr := a.provider.Snapshot()
		// The engines report the model of the selected destination.
		model := Model
		if strings.TrimSpace(cfg.Model) != "" {
			model = cfg.Model
		}
		debugMCPWorkspace := ""
		if a.devMCP != nil {
			debugMCPWorkspace = a.devMCP.workspace
		}
		respond(w, object{"local": local, "appsAvailable": local && (a.OpenManager != nil || appsLauncher() != ""), "ready": cfgErr == nil, "legacyKey": a.provider.Legacy(), "docker": docker, "models": object{"claude": model, "codex": model}, "settings": object{"config": cfg}, "tasks": tasks, "skills": list, "workspaces": projects, "debugMCP": debugMCPWorkspace != "", "debugMCPWorkspace": debugMCPWorkspace, "loopbackAITest": a.devLoopbackAITest}, nil)
	case "POST /api/tasks":
		t, attachments, err := taskRequest(w, r)
		if err != nil {
			return err
		}
		if !local && t.LiteIO != nil {
			return errors.New("Lite IO is available on the local Windows host only")
		}
		if !local {
			for _, id := range []string{t.ID, t.Parent, t.RepeatOf} {
				if id == "" {
					continue
				}
				if source, err := a.task(id); err == nil && source.LiteIO != nil {
					return errors.New("Lite IO tasks are local only")
				}
			}
		}
		res, err := a.startWithAttachmentLocal(t, attachments, local)
		respond(w, res, err)
	case "GET /api/files", "GET /api/file", "POST /api/upload":
		root, err := a.root(q.Get("workspace"))
		if err != nil {
			return err
		}
		if id := q.Get("task"); id != "" {
			t, e := a.task(id)
			if e != nil || t.Workspace != q.Get("workspace") || r.Method != "GET" || (t.Status != "done" && t.Status != "applied") {
				return errors.New("preview unavailable")
			}
			// Chat-only tasks deliberately have neither a base nor a stage.
			// Never substitute the live workspace for an absent snapshot.
			if t.ChatOnly {
				if op == "GET /api/files" {
					respond(w, object{"files": []string{}}, nil)
					return nil
				}
				return errors.New("preview unavailable")
			}
			root = a.folder(id, "stage")
			if q.Get("base") == "1" {
				root = a.folder(id, "base")
			}
			// Older builds recorded this mode only in the first tool event.
			// Require both that marker and an absent snapshot directory so a
			// damaged file task still surfaces its original error.
			if op == "GET /api/files" && t.Status == "done" && len(t.Changes) == 0 {
				if _, statErr := os.Lstat(root); errors.Is(statErr, fs.ErrNotExist) {
					var chat bool
					err := a.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM
						(SELECT type,text FROM events WHERE task=? AND type='tool' ORDER BY seq LIMIT 1)
						WHERE type='tool' AND text IN (?,?,?,?))`, id,
						"Chat only. This turn does not access workspace files or run commands.",
						"仅对话。本轮不读取工作区文件，也不执行命令。",
						"Chat only. Docker is unavailable. Workspace files are not accessed and commands cannot run.",
						"仅对话。Docker 不可用，无法读取工作区文件或执行命令。").Scan(&chat)
					if err != nil {
						return err
					}
					if chat {
						respond(w, object{"files": []string{}}, nil)
						return nil
					}
				}
			}
		}
		if op == "GET /api/files" {
			paths, e := workspace.List(root)
			if paths == nil {
				paths = []string{}
			}
			respond(w, object{"files": paths}, e)
			return nil
		}
		if op == "GET /api/file" {
			b, e := workspace.Read(root, q.Get("path"))
			if errors.Is(e, fs.ErrNotExist) {
				http.Error(w, "404 Not Found", http.StatusNotFound)
				return nil
			}
			if e != nil {
				return e
			}
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Header().Set("Content-Disposition", "attachment")
			w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
			_, _ = w.Write(b)
			return nil
		}
		r.Body = http.MaxBytesReader(w, r.Body, 65<<20)
		f, h, e := r.FormFile("file")
		if e != nil {
			return e
		}
		defer f.Close()
		data, e := io.ReadAll(f)
		if e != nil {
			return e
		}
		a.files.Lock()
		defer a.files.Unlock()
		// Explicit file uploads may add new files, never overwrite existing files.
		if !workspace.Allowed(h.Filename) || strings.ContainsAny(h.Filename, "/\\") {
			return errors.New("invalid filename")
		}
		if e = workspace.Add(root, h.Filename, data); e != nil {
			return e
		}
		respond(w, object{"path": h.Filename}, nil)
	default:
		if strings.HasPrefix(r.URL.Path, "/api/tasks/") {
			id, action, _ := strings.Cut(strings.TrimPrefix(r.URL.Path, "/api/tasks/"), "/")
			if r.Method == "GET" {
				t, e := a.task(id)
				if e != nil {
					return e
				}
				if action == "events" {
					return a.stream(w, r, id)
				}
				if action == "" {
					respond(w, t, nil)
					return nil
				}
			}
			if r.Method == "POST" && (action == "apply" || action == "cancel" || action == "reject") {
				if a.devLoopbackAITest && action != "cancel" {
					return errors.New("isolated AI test tasks cannot be applied or rejected")
				}
				if a.devLoopbackAITest && action == "cancel" {
					task, err := a.task(id)
					if err != nil {
						return err
					}
					if task.Intent != "ask" || task.Workspace != a.devAITestWorkspace {
						return errors.New("only the isolated AI test task can be stopped")
					}
				}
				if !local {
					task, err := a.task(id)
					if err != nil {
						return err
					}
					if task.Report != nil {
						return errors.New("review local reports on the Windows host")
					}
				}
				t, e := a.action(id, action)
				respond(w, t, e)
				return nil
			}
		}
		if !local {
			return errors.New("this action is available on the Windows host only")
		}
		switch op {
		case "POST /api/workspaces/restore-default":
			project, e := a.restoreDefaultWorkspace()
			respond(w, project, e)
		case "POST /api/workspaces":
			var req struct{ Path string }
			if err := decode(&req); err != nil {
				return err
			}
			if req.Path == "" {
				picker := a.pickWorkspace
				if picker == nil {
					picker = pick
				}
				selected, e := picker()
				if errors.Is(e, errFolderPickerCancelled) {
					respond(w, object{"cancelled": true}, nil)
					return nil
				}
				if e != nil {
					return e
				}
				if selected == "" {
					return errors.New("folder picker returned an empty path")
				}
				req.Path = selected
			}
			p, e := a.add(req.Path)
			respond(w, p, e)
		case "POST /api/settings":
			var req settingsRequest
			if err := decode(&req); err != nil {
				return err
			}
			a.files.Lock()
			defer a.files.Unlock()
			if err := a.saveSettings(req); err != nil {
				return err
			}
			ok()
		case "DELETE /api/settings":
			a.files.Lock()
			defer a.files.Unlock()
			if err := a.provider.Clear(); err != nil {
				return err
			}
			ok()
		case "POST /api/check":
			mode := q.Get("mode")
			if len(q["mode"]) > 1 || (mode != "" && mode != "key") {
				respondCheckFailure(w, checkFailure(http.StatusBadRequest, "unsupported", "Unsupported AI service check mode", 0))
				return nil
			}
			cfg, err := a.provider.Active()
			if err != nil {
				if mode == "key" {
					snapshot, _ := a.provider.Snapshot()
					if snapshot.Provider != "" && snapshot.Provider != provider.ProviderOpenRouter {
						respondCheckFailure(w, checkFailure(http.StatusBadRequest, "unsupported", "Key verification is only available for native OpenRouter", 0))
					} else {
						respondCheckFailure(w, checkFailure(http.StatusBadRequest, "missing_key", "OpenRouter API key is not configured", 0))
					}
					return nil
				}
				return errors.New("AI service is not configured")
			}
			if mode == "key" {
				err = checkOpenRouterKey(cfg)
			} else {
				err = checkProvider(cfg)
			}
			if err != nil {
				respondCheckFailure(w, err)
				return nil
			}
			ok()
		case "POST /api/skills/inspect":
			if !local {
				return errors.New("skill installation is available on the local host only")
			}
			var req struct{ Path string }
			if e := decode(&req); e != nil {
				return e
			}
			if req.Path == "" {
				picker := a.pickSkill
				if picker == nil {
					picker = pickSkillFolder
				}
				selected, pickerErr := picker()
				if errors.Is(pickerErr, errFolderPickerCancelled) {
					respond(w, object{"cancelled": true}, nil)
					return nil
				}
				if pickerErr != nil {
					return pickerErr
				}
				req.Path = selected
			}
			if req.Path == "" {
				return errors.New("skill folder picker returned an empty path")
			}
			preview, e := skills.InspectImport(req.Path)
			if e != nil {
				return e
			}
			listed, e := skills.List(sdir)
			if e != nil {
				return e
			}
			for _, skill := range listed {
				if skill.Name == preview.Name {
					return fmt.Errorf("skill %q already exists", preview.Name)
				}
			}
			ticket := uuid.NewString()
			a.skillPreviews.Store(ticket, pendingSkillPreview{path: req.Path, fingerprint: preview.Fingerprint, expires: time.Now().Add(2 * time.Minute)})
			time.AfterFunc(2*time.Minute, func() { a.skillPreviews.Delete(ticket) })
			respond(w, object{"name": preview.Name, "sourceName": preview.SourceName, "description": preview.Description, "fileCount": preview.FileCount, "totalBytes": preview.TotalBytes, "previewId": ticket}, nil)
		case "POST /api/skills/inspect-link":
			if !local {
				return errors.New("skill installation is available on the local host only")
			}
			var req struct{ URL string }
			if e := decode(&req); e != nil {
				return e
			}
			if len(req.URL) == 0 || len(req.URL) > 2048 {
				return errors.New("Enter a supported public GitHub Skill link.")
			}
			stageRoot := filepath.Join(a.dir, "skill-link-review")
			if e := os.MkdirAll(stageRoot, 0700); e != nil {
				return errors.New("Could not prepare the temporary Skill review area.")
			}
			snapshot, e := fetchGitHubSkill(r.Context(), req.URL, stageRoot)
			if e != nil {
				return e
			}
			listed, e := skills.List(sdir)
			if e != nil {
				_ = os.RemoveAll(filepath.Dir(snapshot.Directory))
				return e
			}
			for _, skill := range listed {
				if skill.Name == snapshot.Preview.Name {
					_ = os.RemoveAll(filepath.Dir(snapshot.Directory))
					return fmt.Errorf("skill %q already exists", snapshot.Preview.Name)
				}
			}
			ticket := uuid.NewString()
			pending := pendingSkillPreview{path: snapshot.Directory, fingerprint: snapshot.Preview.Fingerprint,
				expires: time.Now().Add(2 * time.Minute), cleanupRoot: filepath.Dir(snapshot.Directory), repository: snapshot.Repository,
				skillPath: snapshot.SkillPath, commit: snapshot.Commit}
			a.skillPreviews.Store(ticket, pending)
			time.AfterFunc(2*time.Minute, func() {
				if value, ok := a.skillPreviews.LoadAndDelete(ticket); ok {
					if item, ok := value.(pendingSkillPreview); ok && item.cleanupRoot != "" {
						_ = os.RemoveAll(item.cleanupRoot)
					}
				}
			})
			respond(w, object{"name": snapshot.Preview.Name, "sourceName": snapshot.Preview.SourceName,
				"description": snapshot.Preview.Description, "fileCount": snapshot.Preview.FileCount,
				"totalBytes": snapshot.Preview.TotalBytes, "previewId": ticket, "repository": snapshot.Repository,
				"skillPath": snapshot.SkillPath, "commit": snapshot.Commit}, nil)
		case "POST /api/skills/cancel-preview":
			if !local {
				return errors.New("skill installation is available on the local host only")
			}
			var req struct{ Preview string }
			if e := decode(&req); e != nil {
				return e
			}
			value, found := a.skillPreviews.LoadAndDelete(req.Preview)
			pending, ok := value.(pendingSkillPreview)
			if found && ok && pending.cleanupRoot != "" {
				_ = os.RemoveAll(pending.cleanupRoot)
			}
			respond(w, object{"ok": true}, nil)
		case "POST /api/skills":
			if !local {
				return errors.New("skill installation is available on the local host only")
			}
			var req struct {
				Name, Preview string
				Enabled       bool
			}
			if e := decode(&req); e != nil {
				return e
			}
			a.files.Lock()
			defer a.files.Unlock()
			if req.Name == "" {
				value, found := a.skillPreviews.LoadAndDelete(req.Preview)
				pending, ok := value.(pendingSkillPreview)
				if !found || !ok || req.Preview == "" || time.Now().After(pending.expires) {
					return errors.New("skill review expired; inspect the folder again")
				}
				name, e := skills.ImportReviewedSkill(sdir, pending.path, pending.fingerprint)
				if e != nil {
					if pending.cleanupRoot != "" {
						_ = os.RemoveAll(pending.cleanupRoot)
					}
					return e
				}
				if pending.cleanupRoot != "" {
					_ = os.RemoveAll(pending.cleanupRoot)
				}
				respond(w, object{"ok": true, "name": name}, nil)
				return nil
			}
			if e := skills.Set(sdir, req.Name, req.Enabled); e != nil {
				return e
			}
			ok()
		case "POST /api/stop":
			a.mu.Lock()
			defer a.mu.Unlock()
			if len(a.running) > 0 {
				return errors.New("wait for running tasks or cancel them before stopping")
			}
			a.stopping.Store(true)
			respond(w, object{"ok": true, "pid": os.Getpid()}, nil)
			go a.stop()
		default:
			http.NotFound(w, r)
		}
	}
	return nil
}
func (a *App) stream(w http.ResponseWriter, r *http.Request, id string) error {
	last, _ := strconv.ParseInt(r.Header.Get("Last-Event-ID"), 10, 64)
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("X-Accel-Buffering", "no")
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		rows, err := a.events(id, last)
		if err != nil {
			return nil
		}
		done := false
		for _, e := range rows {
			b, _ := json.Marshal(e)
			if _, err = fmt.Fprintf(w, "id: %d\ndata: %s\n\n", e.Seq, b); err != nil {
				return nil
			}
			last = e.Seq
			if e.Type == "status" && terminal(e.Text) {
				done = true
			}
		}
		if len(rows) == 0 {
			if current, e := a.task(id); e != nil || terminal(current.Status) {
				if remaining, _ := a.events(id, last); len(remaining) == 0 {
					return nil
				}
			}
		}
		if len(rows) > 0 {
			w.(http.Flusher).Flush()
		}
		if done {
			return nil
		}
		select {
		case <-r.Context().Done():
			return nil
		case <-tick.C:
		}
	}
}

var dockerStatus struct {
	sync.Mutex
	ok      bool
	expires time.Time
}

// Never block the first paint on Docker Desktop startup. The UI refreshes
// this advisory indicator periodically; task launch checks the runtime itself.
func dockerReady() bool {
	dockerStatus.Lock()
	defer dockerStatus.Unlock()
	if time.Now().After(dockerStatus.expires) {
		dockerStatus.expires = time.Now().Add(20 * time.Second)
		go func() {
			ok := sandbox.Available()
			dockerStatus.Lock()
			dockerStatus.ok = ok
			dockerStatus.Unlock()
		}()
	}
	return dockerStatus.ok
}
