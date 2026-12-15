package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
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

	"lile/internal/pairing"
	"lile/internal/provider"
	"lile/internal/sandbox"
	"lile/internal/workspace"
	"lile/skills"
)

type object map[string]any

func respond(w http.ResponseWriter, v any, err error) {
	w.Header().Set("Content-Type", "application/json")
	if err != nil {
		w.WriteHeader(400)
		v = object{"error": err.Error()}
	}
	_ = json.NewEncoder(w).Encode(v)
}

var errFolderPickerCancelled = errors.New("folder selection cancelled")

func folderPickerOutput(output []byte, processErr error) (string, error) {
	if processErr != nil {
		return "", fmt.Errorf("folder picker failed: %w", processErr)
	}
	path := strings.TrimPrefix(string(output), "\ufeff")
	if path == "" {
		return "", errFolderPickerCancelled
	}
	return path, nil
}

func pick() (string, error) {
	cmd := exec.Command("powershell.exe", "-NoProfile", "-STA", "-NonInteractive", "-Command",
		`[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='Choose a folder to share with Lite Cowork'; if ($d.ShowDialog() -eq 'OK') { [Console]::Write($d.SelectedPath) }`)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	b, err := cmd.Output()
	return folderPickerOutput(b, err)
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
	if strings.HasPrefix(r.URL.Path, "/api/documents/") {
		if !local {
			return errors.New("open files on the Windows host only")
		}
		return a.documentsHTTP(w, r)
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
	case "POST /api/apps/open":
		if !local {
			return errors.New("open applications on the Windows host only")
		}
		if err := openApps(); err != nil {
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
		respond(w, object{"local": local, "appsAvailable": local && appsLauncher() != "", "ready": cfgErr == nil, "legacyKey": a.provider.Legacy(), "docker": docker, "models": object{"claude": model, "codex": model}, "settings": object{"config": cfg}, "tasks": tasks, "skills": list, "workspaces": projects}, nil)
	case "POST /api/tasks":
		var t Task
		if err := decode(&t); err != nil {
			return err
		}
		res, err := a.start(t)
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
			root = a.folder(id, "stage")
			if q.Get("base") == "1" {
				root = a.folder(id, "base")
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
		case "POST /api/skills":
			var req struct {
				Path, Name string
				Enabled    bool
			}
			if e := decode(&req); e != nil {
				return e
			}
			a.files.Lock()
			defer a.files.Unlock()
			if req.Name == "" {
				if req.Path == "" {
					var e error
					req.Path, e = pick()
					if e != nil {
						return e
					}
				}
				if e := skills.Import(sdir, req.Path); e != nil {
					return e
				}
			} else if e := skills.Set(sdir, req.Name, req.Enabled); e != nil {
				return e
			}
			ok()
		case "POST /api/stop":
			a.mu.Lock()
			defer a.mu.Unlock()
			if len(a.running) > 0 {
				return errors.New("wait for running tasks or cancel them before stopping")
			}
			a.stopping = true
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
