package server

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"lile/internal/sandbox"
)

func TestCloseCancelsAndPersistsRunningTask(t *testing.T) {
	a, state, h := testApp(t)
	project, err := a.add(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	storeProvider(t, a, openRouterConfig(t, "synthetic-secret"))
	started := make(chan struct{})
	a.runTask = func(_ sandbox.Task, ctx context.Context) error {
		close(started)
		<-ctx.Done()
		return ctx.Err()
	}
	w := request(t, h, http.MethodPost, "/api/tasks", map[string]any{
		"workspace": project.ID, "engine": "codex", "prompt": "shutdown probe",
	})
	if w.Code != http.StatusOK {
		t.Fatalf("start task: %d", w.Code)
	}
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("task did not start")
	}
	if err := a.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	reopened, err := Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	tasks, err := reopened.tasks()
	if err != nil || len(tasks) != 1 {
		t.Fatalf("reopen tasks: %v, count %d", err, len(tasks))
	}
	if tasks[0].Status != "cancelled" {
		t.Fatalf("task status = %q, want cancelled", tasks[0].Status)
	}
}

func TestConcurrentStartSameIDIsIdempotent(t *testing.T) {
	a, _, _ := testApp(t)
	project, err := a.add(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	storeProvider(t, a, openRouterConfig(t, "synthetic-secret"))
	started := make(chan struct{}, 2)
	a.runTask = func(_ sandbox.Task, ctx context.Context) error {
		started <- struct{}{}
		<-ctx.Done()
		return ctx.Err()
	}
	task := Task{ID: uuid.NewString(), Workspace: project.ID, Engine: "codex", Prompt: "same id"}
	type result struct {
		task Task
		err  error
	}
	results := make(chan result, 2)
	for i := 0; i < 2; i++ {
		go func() { got, err := a.start(task); results <- result{got, err} }()
	}
	for i := 0; i < 2; i++ {
		select {
		case got := <-results:
			if got.err != nil || got.task.ID != task.ID {
				t.Fatalf("start = %+v, %v", got.task, got.err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("start blocked")
		}
	}
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("task did not start")
	}
	select {
	case <-started:
		t.Fatal("same task started twice")
	default:
	}
	a.mu.Lock()
	count := len(a.running)
	a.mu.Unlock()
	if count != 1 {
		t.Fatalf("running = %d, want 1", count)
	}
}

func TestConcurrentStartEnforcesThreeTaskLimit(t *testing.T) {
	a, _, _ := testApp(t)
	project, err := a.add(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	storeProvider(t, a, openRouterConfig(t, "synthetic-secret"))
	a.runTask = func(_ sandbox.Task, ctx context.Context) error { <-ctx.Done(); return ctx.Err() }
	errors := make(chan error, 4)
	for i := 0; i < 4; i++ {
		go func() {
			_, err := a.start(Task{ID: uuid.NewString(), Workspace: project.ID, Engine: "codex", Prompt: "limit"})
			errors <- err
		}()
	}
	success, busy := 0, 0
	for i := 0; i < 4; i++ {
		select {
		case err := <-errors:
			if err == nil {
				success++
			} else if err.Error() == "host busy, try again later" {
				busy++
			} else {
				t.Fatalf("unexpected error: %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("start blocked")
		}
	}
	if success != 3 || busy != 1 {
		t.Fatalf("success=%d busy=%d", success, busy)
	}
}

func TestCancelWaitsForAdmissionRegistration(t *testing.T) {
	a, _, _ := testApp(t)
	project, err := a.add(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	storeProvider(t, a, openRouterConfig(t, "synthetic-secret"))
	a.runTask = func(_ sandbox.Task, ctx context.Context) error { <-ctx.Done(); return ctx.Err() }
	conn, err := a.db.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	id := uuid.NewString()
	started := make(chan error, 1)
	go func() {
		_, err := a.start(Task{ID: id, Workspace: project.ID, Engine: "codex", Prompt: "cancel during admission"})
		started <- err
	}()
	deadline := time.Now().Add(5 * time.Second)
	for a.db.Stats().WaitCount == 0 {
		if time.Now().After(deadline) {
			conn.Close()
			t.Fatal("admission did not wait for database")
		}
		time.Sleep(time.Millisecond)
	}
	cancelled := make(chan error, 1)
	go func() { _, err := a.action(id, "cancel"); cancelled <- err }()
	conn.Close()
	for _, ch := range []<-chan error{started, cancelled} {
		select {
		case err := <-ch:
			if err != nil {
				t.Fatalf("request failed: %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("request blocked")
		}
	}
	deadline = time.Now().Add(5 * time.Second)
	for {
		task, err := a.task(id)
		if err != nil {
			t.Fatal(err)
		}
		if task.Status == "cancelled" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("status = %q, want cancelled", task.Status)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestCloseReturnsWhenTaskIgnoresCancellation(t *testing.T) {
	a, _, h := testApp(t)
	project, err := a.add(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	storeProvider(t, a, openRouterConfig(t, "synthetic-secret"))
	started, release := make(chan struct{}), make(chan struct{})
	a.runTask = func(_ sandbox.Task, _ context.Context) error {
		close(started)
		<-release
		return nil
	}
	w := request(t, h, http.MethodPost, "/api/tasks", map[string]any{
		"workspace": project.ID, "engine": "codex", "prompt": "unresponsive task",
	})
	if w.Code != http.StatusOK {
		t.Fatalf("start task: %d", w.Code)
	}
	<-started
	done := make(chan error, 1)
	go func() { done <- a.Close() }()
	select {
	case err := <-done:
		if !errors.Is(err, ErrShutdownTimeout) {
			t.Fatalf("Close error = %v, want timeout", err)
		}
	case <-time.After(7 * time.Second):
		close(release)
		t.Fatal("Close did not return within the timeout")
	}
	close(release)
	select {
	case <-a.closed:
	case <-time.After(5 * time.Second):
		t.Fatal("database did not close after task returned")
	}
}

func TestCloseReportsFinalStatusPersistenceFailure(t *testing.T) {
	a, _, h := testApp(t)
	project, err := a.add(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	storeProvider(t, a, openRouterConfig(t, "synthetic-secret"))
	started := make(chan struct{})
	a.runTask = func(_ sandbox.Task, ctx context.Context) error {
		close(started)
		<-ctx.Done()
		return ctx.Err()
	}
	w := request(t, h, http.MethodPost, "/api/tasks", map[string]any{
		"workspace": project.ID, "engine": "codex", "prompt": "persistence failure",
	})
	if w.Code != http.StatusOK {
		t.Fatalf("start: %d", w.Code)
	}
	<-started
	if _, err := a.db.Exec("DROP TABLE tasks"); err != nil {
		t.Fatal(err)
	}
	if err := a.Close(); err == nil || !strings.Contains(err.Error(), "persist final task status") {
		t.Fatalf("Close error = %v, want final status persistence failure", err)
	}
}

func TestAutoApplyBoundaryRejectsShutdownAndCancellation(t *testing.T) {
	a, _, _ := testApp(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if !a.beginAutoApply(ctx) {
		t.Fatal("active task should be allowed to enter commit boundary")
	}
	a.files.Unlock()
	a.mu.Lock()
	checked := make(chan bool, 1)
	go func() { checked <- a.beginAutoApply(ctx) }()
	a.stopping.Store(true)
	cancel()
	a.mu.Unlock()
	select {
	case allowed := <-checked:
		if allowed {
			t.Fatal("automatic apply entered after shutdown and cancellation")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("commit boundary remained blocked")
	}
}

func TestManualAndAutomaticApplyLockOrder(t *testing.T) {
	a, _, _ := testApp(t)
	project, err := a.add(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	task := Task{ID: "parallel-apply", Workspace: project.ID, Status: "done"}
	if err := a.save(task); err != nil {
		t.Fatal(err)
	}
	a.files.Lock()
	manualDone := make(chan struct{})
	go func() { _, _ = a.action(task.ID, "apply"); close(manualDone) }()
	autoDone := make(chan struct{})
	go func() {
		if a.beginAutoApply(context.Background()) {
			a.files.Unlock()
		}
		close(autoDone)
	}()
	a.files.Unlock()
	for _, done := range []<-chan struct{}{manualDone, autoDone} {
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("concurrent apply deadlocked")
		}
	}
}

func TestCloseBoundedWhenFilesLocked(t *testing.T) {
	a, _, _ := testApp(t)
	a.files.Lock()
	started := make(chan struct{})
	a.workers.Add(1)
	go func() {
		defer a.workers.Done()
		close(started)
		if a.beginAutoApply(context.Background()) {
			a.files.Unlock()
		}
	}()
	<-started
	done := make(chan struct{})
	go func() { a.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(7 * time.Second):
		a.files.Unlock()
		t.Fatal("Close blocked while file lock was held")
	}
	a.files.Unlock()
	select {
	case <-a.closed:
	case <-time.After(5 * time.Second):
		t.Fatal("database did not close after file lock released")
	}
}

func TestManualApplyWaitingForFilesRejectedAfterClose(t *testing.T) {
	a, _, _ := testApp(t)
	a.files.Lock()
	result := make(chan error, 1)
	go func() {
		_, err := a.action("pending-manual-apply", "apply")
		result <- err
	}()
	done := make(chan struct{})
	go func() { a.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		a.files.Unlock()
		t.Fatal("Close blocked on pending manual apply")
	}
	a.files.Unlock()
	select {
	case err := <-result:
		if err == nil || err.Error() != "host is stopping" {
			t.Fatalf("manual apply after close = %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("pending manual apply did not return")
	}
}

func TestCloseBoundedWhenAdmissionOrRejectWaitsForDatabase(t *testing.T) {
	for _, operation := range []string{"start", "reject"} {
		t.Run(operation, func(t *testing.T) {
			a, _, _ := testApp(t)
			conn, err := a.db.Conn(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			finished := make(chan struct{})
			go func() {
				defer close(finished)
				if operation == "start" {
					_, _ = a.start(Task{Engine: "codex", Prompt: "probe"})
				} else {
					_, _ = a.action("missing", "reject")
				}
			}()
			deadline := time.Now().Add(2 * time.Second)
			for {
				if a.db.Stats().WaitCount > 0 {
					break
				}
				if time.Now().After(deadline) {
					conn.Close()
					t.Fatal("operation did not wait for database")
				}
				time.Sleep(time.Millisecond)
			}
			closed := make(chan struct{})
			go func() { a.Close(); close(closed) }()
			select {
			case <-closed:
			case <-time.After(7 * time.Second):
				conn.Close()
				t.Fatal("Close blocked on database access")
			}
			conn.Close()
			select {
			case <-finished:
			case <-time.After(5 * time.Second):
				t.Fatal("operation did not finish")
			}
			select {
			case <-a.closed:
			case <-time.After(5 * time.Second):
				t.Fatal("database did not close")
			}
		})
	}
}
