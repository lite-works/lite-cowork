package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"lile/internal/provider"
	"lile/internal/sandbox"
	"lile/internal/workspace"
)

func testApp(t *testing.T) (*App, string, http.Handler) {
	t.Helper()
	state := filepath.Join(t.TempDir(), "state")
	a, err := Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = a.Close() })
	return a, state, a.Handler(fstest.MapFS{})
}

func request(t *testing.T, h http.Handler, method, target string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		r = bytes.NewReader(b)
	}
	req := httptest.NewRequest(method, target, r)
	req.RemoteAddr = "127.0.0.1:43210"
	req.Host = "127.0.0.1"
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}

func TestHandlerAddsWorkspace(t *testing.T) {
	_, _, h := testApp(t)
	root := filepath.Join(t.TempDir(), "project")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	w := request(t, h, http.MethodPost, "/api/workspaces", map[string]string{"Path": root})
	if w.Code != http.StatusOK {
		t.Fatalf("add workspace status = %d: %s", w.Code, w.Body)
	}
	var got Project
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.ID == "" || got.Name != "project" {
		t.Fatalf("unexpected workspace response: %+v", got)
	}
	state := request(t, h, http.MethodGet, "/api/state", nil)
	if state.Code != http.StatusOK || !strings.Contains(state.Body.String(), `"id":"`+got.ID+`"`) {
		t.Fatalf("workspace missing from state: %d %s", state.Code, state.Body)
	}
}

func TestHandlerTaskIDReplayAndConflict(t *testing.T) {
	a, _, h := testApp(t)
	root := filepath.Join(t.TempDir(), "project")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	p, err := a.add(root)
	if err != nil {
		t.Fatal(err)
	}
	task := Task{ID: "e4e3df21-b942-44d3-948c-86a58377277d", Intent: "work", Workspace: p.ID, Engine: "codex", Prompt: "review only"}
	if err = a.save(Task{ID: task.ID, Intent: task.Intent, AttachmentDigest: attachmentDigest(nil), Workspace: task.Workspace, Engine: task.Engine, Prompt: task.Prompt, Status: "done"}); err != nil {
		t.Fatal(err)
	}
	w := request(t, h, http.MethodPost, "/api/tasks", task)
	if w.Code != http.StatusOK {
		t.Fatalf("identical replay status = %d: %s", w.Code, w.Body)
	}
	var replay Task
	if err = json.Unmarshal(w.Body.Bytes(), &replay); err != nil || replay.Status != "done" || replay.ID != task.ID {
		t.Fatalf("replay = %+v, err %v", replay, err)
	}
	task.Prompt = "different request"
	w = request(t, h, http.MethodPost, "/api/tasks", task)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "task id already used") {
		t.Fatalf("conflicting reuse response = %d %s", w.Code, w.Body)
	}
}

func TestHandlerEventsReconnectAndRestartInterruption(t *testing.T) {
	state := filepath.Join(t.TempDir(), "state")
	a, err := Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	id := "e4e3df21-b942-44d3-948c-86a58377277d"
	if err = a.save(Task{ID: id, Status: "running"}); err != nil {
		t.Fatal(err)
	}
	if _, err = a.db.Exec("INSERT INTO events(task,type,text) VALUES(?, 'text', 'persisted output')", id); err != nil {
		t.Fatal(err)
	}
	if err = a.save(Task{ID: id, Status: "done"}); err != nil {
		t.Fatal(err)
	}
	h := a.Handler(fstest.MapFS{})
	first := request(t, h, http.MethodGet, "/api/tasks/"+id+"/events", nil)
	if first.Code != http.StatusOK || !strings.Contains(first.Body.String(), "persisted output") {
		t.Fatalf("initial event stream = %d %s", first.Code, first.Body)
	}
	var firstSeq int64
	for _, line := range strings.Split(first.Body.String(), "\n") {
		if strings.HasPrefix(line, "id: ") && firstSeq == 0 {
			_, _ = fmt.Sscanf(line, "id: %d", &firstSeq)
		}
	}
	if firstSeq == 0 {
		t.Fatal("stream omitted event ids")
	}
	req := httptest.NewRequest(http.MethodGet, "/api/tasks/"+id+"/events", nil)
	req.RemoteAddr = "127.0.0.1:43210"
	req.Header.Set("Last-Event-ID", fmt.Sprint(firstSeq))
	res := httptest.NewRecorder()
	h.ServeHTTP(res, req)
	if res.Code != http.StatusOK || !strings.Contains(res.Body.String(), "persisted output") {
		t.Fatalf("reconnected stream = %d %s", res.Code, res.Body)
	}
	if err = a.save(Task{ID: id + "x", Status: "running"}); err != nil {
		t.Fatal(err)
	}
	a.Close()
	b, err := Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = b.Close() })
	interrupted, err := b.task(id + "x")
	if err != nil || interrupted.Status != "error" || !strings.Contains(interrupted.Error, "Host interrupted") {
		t.Fatalf("restart recovery = %+v, err %v", interrupted, err)
	}
	events, err := b.events(id+"x", 0)
	if err != nil || len(events) < 2 || events[len(events)-1].Text != "error" {
		t.Fatalf("recovery events = %+v, err %v", events, err)
	}
}

func stageTask(t *testing.T, a *App, root, id string, original, staged string) Task {
	t.Helper()
	p, err := a.add(root)
	if err != nil {
		t.Fatal(err)
	}
	base, stage := a.folder(id, "base"), a.folder(id, "stage")
	if err = os.MkdirAll(filepath.Dir(base), 0700); err != nil {
		t.Fatal(err)
	}
	if err = workspace.Snapshot(root, base); err != nil {
		t.Fatal(err)
	}
	if err = os.MkdirAll(stage, 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(stage, "file.txt"), []byte(staged), 0600); err != nil {
		t.Fatal(err)
	}
	changes, err := workspace.Diff(base, stage)
	if err != nil {
		t.Fatal(err)
	}
	task := Task{ID: id, Workspace: p.ID, Engine: "codex", Prompt: "fixture", Status: "done", Changes: changes}
	if err = a.save(task); err != nil {
		t.Fatal(err)
	}
	_ = original
	return task
}

func TestHandlerRawAndStagedFilePreview(t *testing.T) {
	a, _, h := testApp(t)
	root := filepath.Join(t.TempDir(), "project")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "file.txt"), []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	id := "e4e3df21-b942-44d3-948c-86a58377277d"
	task := stageTask(t, a, root, id, "original", "staged")
	query := url.Values{"workspace": {task.Workspace}, "path": {"file.txt"}}
	raw := request(t, h, http.MethodGet, "/api/file?"+query.Encode(), nil)
	if raw.Code != http.StatusOK || raw.Body.String() != "original" {
		t.Fatalf("raw file response = %d %q", raw.Code, raw.Body.String())
	}
	query.Set("task", id)
	preview := request(t, h, http.MethodGet, "/api/file?"+query.Encode(), nil)
	if preview.Code != http.StatusOK || preview.Body.String() != "staged" {
		t.Fatalf("staged preview = %d %q", preview.Code, preview.Body.String())
	}
}

func TestHandlerApplyOnceAndRejectsWorkspaceOrStageDrift(t *testing.T) {
	t.Run("apply once", func(t *testing.T) {
		a, _, h := testApp(t)
		root := filepath.Join(t.TempDir(), "project")
		if err := os.Mkdir(root, 0700); err != nil {
			t.Fatal(err)
		}
		_ = os.WriteFile(filepath.Join(root, "file.txt"), []byte("old"), 0600)
		id := "e4e3df21-b942-44d3-948c-86a58377277d"
		stageTask(t, a, root, id, "old", "new")
		for i := 0; i < 2; i++ {
			w := request(t, h, http.MethodPost, "/api/tasks/"+id+"/apply", nil)
			if w.Code != http.StatusOK {
				t.Fatalf("apply %d = %d %s", i+1, w.Code, w.Body)
			}
		}
		got, _ := os.ReadFile(filepath.Join(root, "file.txt"))
		if string(got) != "new" {
			t.Fatalf("applied bytes = %q", got)
		}
	})
	t.Run("unrelated workspace change", func(t *testing.T) {
		a, _, h := testApp(t)
		root := filepath.Join(t.TempDir(), "project")
		_ = os.Mkdir(root, 0700)
		_ = os.WriteFile(filepath.Join(root, "file.txt"), []byte("old"), 0600)
		id := "e4e3df21-b942-44d3-948c-86a58377277d"
		stageTask(t, a, root, id, "old", "new")
		_ = os.WriteFile(filepath.Join(root, "unrelated.txt"), []byte("user edit"), 0600)
		w := request(t, h, http.MethodPost, "/api/tasks/"+id+"/apply", nil)
		if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "workspace changed since review") {
			t.Fatalf("stale workspace response = %d %s", w.Code, w.Body)
		}
		got, _ := os.ReadFile(filepath.Join(root, "file.txt"))
		if string(got) != "old" {
			t.Fatalf("stale apply changed reviewed file: %q", got)
		}
	})
	t.Run("staged bytes changed", func(t *testing.T) {
		a, _, h := testApp(t)
		root := filepath.Join(t.TempDir(), "project")
		_ = os.Mkdir(root, 0700)
		_ = os.WriteFile(filepath.Join(root, "file.txt"), []byte("old"), 0600)
		id := "e4e3df21-b942-44d3-948c-86a58377277d"
		stageTask(t, a, root, id, "old", "new")
		_ = os.WriteFile(filepath.Join(a.folder(id, "stage"), "file.txt"), []byte("tampered"), 0600)
		w := request(t, h, http.MethodPost, "/api/tasks/"+id+"/apply", nil)
		if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "reviewed changes do not match staged bytes") {
			t.Fatalf("stage drift response = %d %s", w.Code, w.Body)
		}
		got, _ := os.ReadFile(filepath.Join(root, "file.txt"))
		if string(got) != "old" {
			t.Fatalf("stage drift apply changed reviewed file: %q", got)
		}
	})
}

func TestHandlerCancelSignalsRunningTask(t *testing.T) {
	a, _, h := testApp(t)
	id := "e4e3df21-b942-44d3-948c-86a58377277d"
	if err := a.save(Task{ID: id, Status: "running"}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	a.running[id] = cancel
	w := request(t, h, http.MethodPost, "/api/tasks/"+id+"/cancel", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("cancel = %d %s", w.Code, w.Body)
	}
	select {
	case <-ctx.Done():
	case <-time.After(time.Second):
		t.Fatal("cancel endpoint did not cancel the running task")
	}
}

func TestHandlerSettingsAcceptsRawKeyWithoutEchoingIt(t *testing.T) {
	a, _, h := testApp(t)
	key := "sk-or-v1-" + strings.Repeat("a", 64)
	body := map[string]any{"provider": "openrouter", "model": Model, "auth": "bearer", "remember": true, "key": key}
	w := request(t, h, http.MethodPost, "/api/settings", body)
	if w.Code != http.StatusOK {
		t.Fatalf("settings = %d %s", w.Code, w.Body)
	}
	if strings.Contains(w.Body.String(), key) {
		t.Fatalf("settings echoed the key: %s", w.Body)
	}
	state := request(t, h, http.MethodGet, "/api/state", nil)
	if state.Code != http.StatusOK {
		t.Fatalf("state = %d %s", state.Code, state.Body)
	}
	text := state.Body.String()
	if !strings.Contains(text, `"ready":true`) {
		t.Fatalf("state = %s", text)
	}
	if strings.Contains(text, key) {
		t.Fatalf("state published the key: %s", text)
	}
	active, err := a.provider.Active()
	if err != nil || active.Key != key {
		t.Fatalf("stored key = %q, err %v", active.Key, err)
	}
	// The encrypted key file of the previous workflow is not an API key.
	legacy := "sk-bar-v1-" + strings.Repeat("b", 64)
	w = request(t, h, http.MethodPost, "/api/settings", map[string]any{"provider": "openrouter", "model": Model, "auth": "bearer", "key": legacy})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("settings accepted an encrypted key file: %d %s", w.Code, w.Body)
	}
	if strings.Contains(w.Body.String(), legacy) {
		t.Fatalf("error echoed the key: %s", w.Body)
	}
	active, err = a.provider.Active()
	if err != nil || active.Key != key {
		t.Fatalf("stored key after the rejection = %q, err %v", active.Key, err)
	}
}

type taskMultipartPart struct {
	field    string
	filename string
	isFile   bool
	data     []byte
}

func postMultipartTask(t *testing.T, h http.Handler, input any, parts ...taskMultipartPart) *httptest.ResponseRecorder {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	encodedInput, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	if err = writer.WriteField("input", string(encodedInput)); err != nil {
		t.Fatal(err)
	}
	for _, item := range parts {
		if item.isFile {
			var part io.Writer
			part, err = writer.CreateFormFile(item.field, item.filename)
			if err == nil {
				_, err = part.Write(item.data)
			}
		} else {
			var part io.Writer
			part, err = writer.CreateFormField(item.field)
			if err == nil {
				_, err = part.Write(item.data)
			}
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	if err = writer.Close(); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/tasks", &body)
	req.RemoteAddr = "127.0.0.1:43210"
	req.Host = "127.0.0.1"
	req.Header.Set("Content-Type", writer.FormDataContentType())
	response := httptest.NewRecorder()
	h.ServeHTTP(response, req)
	return response
}

func TestTaskMultipartAttachmentIsPrivateToOneTask(t *testing.T) {
	a, _, h := testApp(t)
	root := filepath.Join(t.TempDir(), "project")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	project, err := a.add(root)
	if err != nil {
		t.Fatal(err)
	}
	if err = a.provider.Save(provider.Config{Provider: "openai", BaseURL: "http://127.0.0.1:11435", Protocol: "chat", Model: "local-model", Auth: "bearer", NoAuth: true}); err != nil {
		t.Fatal(err)
	}
	seen := make(chan sandbox.Task, 2)
	release := make(chan struct{})
	var releaseOnce sync.Once
	t.Cleanup(func() { releaseOnce.Do(func() { close(release) }) })
	a.runTask = func(task sandbox.Task, _ context.Context) error {
		seen <- task
		<-release
		return nil
	}
	marker := []byte("task-private-attachment-marker-4e6e")
	firstResponse := postMultipartTask(t, h, Task{Workspace: project.ID, Engine: "codex", Prompt: "read the supplied files"},
		taskMultipartPart{field: "attachment", filename: "private.txt", isFile: true, data: marker},
		taskMultipartPart{field: "attachment", filename: "second.csv", isFile: true, data: []byte("value,2")},
		taskMultipartPart{field: "attachment", filename: "order.xls", isFile: true, data: []byte("legacy workbook")},
		taskMultipartPart{field: "attachment", filename: "prices.xlsx", isFile: true, data: []byte("modern workbook")},
		taskMultipartPart{field: "attachment", filename: "未来 order.csv", isFile: true, data: []byte("date,price")})
	if firstResponse.Code != http.StatusOK {
		t.Fatalf("multipart task = %d %s", firstResponse.Code, firstResponse.Body)
	}
	var firstTask Task
	if err = json.Unmarshal(firstResponse.Body.Bytes(), &firstTask); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(firstResponse.Body.String(), string(marker)) {
		t.Fatal("task response included attachment bytes")
	}
	secondResponse := request(t, h, http.MethodPost, "/api/tasks", Task{Workspace: project.ID, Engine: "codex", Prompt: "no attachment"})
	if secondResponse.Code != http.StatusOK {
		t.Fatalf("legacy JSON task = %d %s", secondResponse.Code, secondResponse.Body)
	}
	var secondTask Task
	if err = json.Unmarshal(secondResponse.Body.Bytes(), &secondTask); err != nil {
		t.Fatal(err)
	}
	var received [2]sandbox.Task
	for i := range received {
		select {
		case received[i] = <-seen:
		case <-time.After(5 * time.Second):
			t.Fatal("runner did not receive both tasks")
		}
	}
	withAttachment, withoutAttachment := 0, 0
	for _, task := range received {
		if len(task.Attachments) > 0 {
			withAttachment++
			if len(task.Attachments) != 5 {
				t.Fatalf("attachment count = %d, want five", len(task.Attachments))
			}
			for _, name := range []string{"private.txt", "second.csv", "order.xls", "prices.xlsx", "未来 order.csv"} {
				if !strings.Contains(task.Prompt, "/opt/lite-attachment/"+name) {
					t.Fatalf("task brief omitted attachment %s", name)
				}
			}
			if task.Attachments[0].Name != "private.txt" || !bytes.Equal(task.Attachments[0].Bytes, marker) {
				t.Fatalf("attachment contents/name changed: %+v", task.Attachments)
			}
			if !strings.Contains(task.Prompt, "/opt/lite-attachment/private.txt") {
				t.Fatalf("task brief omitted host attachment location: %q", task.Prompt)
			}
		} else {
			withoutAttachment++
			if strings.Contains(task.Prompt, "/opt/lite-attachment") {
				t.Fatal("task without attachment received an attachment location")
			}
		}
	}
	if withAttachment != 1 || withoutAttachment != 1 {
		t.Fatalf("attachment task isolation counts: with=%d without=%d", withAttachment, withoutAttachment)
	}
	for _, id := range []string{firstTask.ID, secondTask.ID} {
		var stored string
		if err = a.db.QueryRow("SELECT info FROM tasks WHERE id=?", id).Scan(&stored); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(stored, string(marker)) {
			t.Fatal("attachment bytes were persisted in task row")
		}
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 0 {
		t.Fatalf("selected workspace changed: entries=%v err=%v", entries, err)
	}
	releaseOnce.Do(func() { close(release) })
	for _, id := range []string{firstTask.ID, secondTask.ID} {
		deadline := time.Now().Add(5 * time.Second)
		for {
			stored, e := a.task(id)
			if e == nil && stored.Status != "queued" && stored.Status != "running" {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("task %s did not finish: %+v err=%v", id, stored, e)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
}

func TestRequireSandboxAttachmentRejectsBuiltinBeforeAcceptance(t *testing.T) {
	t.Setenv("LILE_TASK_RUNTIME", "builtin")
	a, _, h := testApp(t)
	root := filepath.Join(t.TempDir(), "project")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	project, err := a.add(root)
	if err != nil {
		t.Fatal(err)
	}
	response := postMultipartTask(t, h, Task{
		Workspace: project.ID, Engine: "claude", Prompt: "inspect these reports", RequireSandbox: true,
	}, taskMultipartPart{field: "attachment", filename: "order.xls", isFile: true, data: []byte("synthetic")})
	if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), "isolated Docker sandbox") || !strings.Contains(response.Body.String(), "start Docker Desktop") {
		t.Fatalf("required sandbox response = %d %s", response.Code, response.Body)
	}
	var count int
	if err = a.db.QueryRow("SELECT count(*) FROM tasks").Scan(&count); err != nil || count != 0 {
		t.Fatalf("task was accepted without sandbox: count=%d err=%v", count, err)
	}
}

func TestTaskMultipartRejectsUnsafeAndAmbiguousInput(t *testing.T) {
	a, _, h := testApp(t)
	root := filepath.Join(t.TempDir(), "project")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	project, err := a.add(root)
	if err != nil {
		t.Fatal(err)
	}
	tooMany := make([]taskMultipartPart, sandbox.MaxAttachments+1)
	for i := range tooMany {
		tooMany[i] = taskMultipartPart{field: "attachment", filename: fmt.Sprintf("file%d.csv", i), isFile: true}
	}
	cases := []struct {
		name  string
		input Task
		parts []taskMultipartPart
	}{
		{name: "traversal", parts: []taskMultipartPart{{field: "attachment", filename: "../private.txt", isFile: true}}},
		{name: "empty multipart"},
		{name: "too many", parts: tooMany},
		{name: "oversized total", parts: []taskMultipartPart{{field: "attachment", filename: "first.txt", isFile: true, data: make([]byte, sandbox.MaxAttachmentBytes)}, {field: "attachment", filename: "second.txt", isFile: true, data: []byte("x")}}},
		{name: "duplicate names", parts: []taskMultipartPart{{field: "attachment", filename: "one.txt", isFile: true}, {field: "attachment", filename: "ONE.txt", isFile: true}}},
		{name: "unexpected field", parts: []taskMultipartPart{{field: "other", data: []byte("x")}}},
		{name: "caller id", input: Task{ID: "a35b1a39-b908-482a-99a6-adc98cff6521"}},
		{name: "oversized file", parts: []taskMultipartPart{{field: "attachment", filename: "large.bin", isFile: true, data: make([]byte, sandbox.MaxAttachmentBytes+1)}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			input := tc.input
			input.Workspace = project.ID
			input.Engine = "codex"
			input.Prompt = "test"
			response := postMultipartTask(t, h, input, tc.parts...)
			if response.Code != http.StatusBadRequest {
				t.Fatalf("invalid multipart request status=%d body=%s", response.Code, response.Body)
			}
		})
	}
	rows, err := a.tasks()
	if err != nil || len(rows) != 0 {
		t.Fatalf("invalid requests queued tasks: %d err=%v", len(rows), err)
	}
}
