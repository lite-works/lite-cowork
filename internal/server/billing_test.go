package server

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"lile/internal/provider"
	"lile/internal/sandbox"
)

// The billing metadata of the calls of a task is kept with that task and is
// reported as a task event of its own.
func TestTaskKeepsTheBillingOfItsCalls(t *testing.T) {
	a, _, h := testApp(t)
	root := t.TempDir()
	project, err := a.add(root)
	if err != nil {
		t.Fatal(err)
	}
	storeProvider(t, a, provider.Config{Provider: "openrouter", Model: Model, Key: "synthetic-only"})
	a.runTask = func(run sandbox.Task, ctx context.Context) error {
		run.Emit("billing", `{"call":1,"generationId":"gen-fixture","costUsd":"0.0123","promptTokens":11,"completionTokens":6}`)
		run.Emit("billing", `{"call":2,"generationId":"gen-other"}`)
		return nil
	}
	if w := request(t, h, http.MethodPost, "/api/tasks", map[string]any{"workspace": project.ID, "engine": "codex", "prompt": "verify billing"}); w.Code != http.StatusOK {
		t.Fatalf("task = %d %s", w.Code, w.Body)
	}
	var taskID string
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		tasks, err := a.tasks()
		if err != nil {
			t.Fatal(err)
		}
		if len(tasks) > 0 {
			taskID = tasks[0].ID
			if terminal(tasks[0].Status) {
				break
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	if taskID == "" {
		t.Fatal("the task never started")
	}
	saved, err := a.task(taskID)
	if err != nil {
		t.Fatal(err)
	}
	if len(saved.Billing) != 2 {
		t.Fatalf("the task kept %d billing records instead of two", len(saved.Billing))
	}
	first := saved.Billing[0]
	if first.Call != 1 || first.GenerationID != "gen-fixture" {
		t.Fatalf("the first billing record is %+v", first)
	}
	if first.CostUSD == nil || *first.CostUSD != "0.0123" {
		t.Fatalf("the reported cost is %v instead of 0.0123", first.CostUSD)
	}
	if first.PromptTokens != 11 || first.CompletionTokens != 6 {
		t.Fatalf("the reported tokens are %d and %d", first.PromptTokens, first.CompletionTokens)
	}
	second := saved.Billing[1]
	if second.Call != 2 || second.GenerationID != "gen-other" {
		t.Fatalf("the second billing record is %+v", second)
	}
	if second.CostUSD != nil {
		t.Fatalf("the silent call was given the cost %v", *second.CostUSD)
	}
	// The task state of the host exposes the billing without a secret.
	w := request(t, h, http.MethodGet, "/api/tasks/"+taskID, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("task state = %d %s", w.Code, w.Body)
	}
	if !strings.Contains(w.Body.String(), "costUsd") || !strings.Contains(w.Body.String(), "gen-fixture") {
		t.Fatalf("the task state does not carry the billing: %s", w.Body)
	}
	if strings.Contains(w.Body.String(), "synthetic-only") {
		t.Fatalf("the credential reached the task state: %s", w.Body)
	}
	// Every call is reported as an event of the task.
	rows, err := a.db.Query("SELECT text FROM events WHERE task=? AND type='billing' ORDER BY seq", taskID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var events []string
	for rows.Next() {
		var text string
		if err = rows.Scan(&text); err != nil {
			t.Fatal(err)
		}
		events = append(events, text)
	}
	if len(events) != 2 {
		t.Fatalf("the task holds %d billing events instead of two", len(events))
	}
	var record provider.Billing
	if err = json.Unmarshal([]byte(events[0]), &record); err != nil {
		t.Fatal(err)
	}
	if record.Call != 1 || record.CostUSD == nil || *record.CostUSD != "0.0123" {
		t.Fatalf("the billing event is %+v", record)
	}
}

// A billing event of another task never reaches the task of a caller.
func TestBillingEventStaysWithItsTask(t *testing.T) {
	a, _, _ := testApp(t)
	if err := a.save(Task{ID: "e4e3df21-b942-44d3-948c-86a58377277d", Status: "done"}); err != nil {
		t.Fatal(err)
	}
	if _, err := a.db.Exec("INSERT INTO events(task,type,text) VALUES(?, 'billing', ?)", "e4e3df21-b942-44d3-948c-86a58377277d", `{"call":1,"costUsd":"0.5"}`); err != nil {
		t.Fatal(err)
	}
	events, err := a.events("e4e3df21-b942-44d3-948c-86a58377277d", 0)
	if err != nil {
		t.Fatal(err)
	}
	found := 0
	for _, event := range events {
		if event.Type == "billing" {
			found++
		}
	}
	if found != 1 {
		t.Fatalf("the task holds %d billing events instead of one", found)
	}
	other, err := a.events("11111111-2222-3333-4444-555555555555", 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, event := range other {
		if event.Type == "billing" {
			t.Fatal("the billing event of one task reached another task")
		}
	}
}

// The persisted billing fields hold the cost and the generation identifier
// only. They hold no prompt and no answer of the model.
func TestBillingFieldsHoldNoPromptOrAnswer(t *testing.T) {
	a, _, h := testApp(t)
	root := t.TempDir()
	project, err := a.add(root)
	if err != nil {
		t.Fatal(err)
	}
	prompt := "synthetic-prompt-text-9911"
	storeProvider(t, a, provider.Config{Provider: "openrouter", Model: Model, Key: "synthetic-only"})
	a.runTask = func(run sandbox.Task, ctx context.Context) error {
		run.Emit("billing", `{"call":1,"generationId":"gen-fixture","costUsd":"0.0123"}`)
		return nil
	}
	if w := request(t, h, http.MethodPost, "/api/tasks", map[string]any{"workspace": project.ID, "engine": "codex", "prompt": prompt}); w.Code != http.StatusOK {
		t.Fatalf("task = %d %s", w.Code, w.Body)
	}
	var taskID string
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		tasks, err := a.tasks()
		if err != nil {
			t.Fatal(err)
		}
		if len(tasks) > 0 {
			taskID = tasks[0].ID
			if terminal(tasks[0].Status) {
				break
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	if taskID == "" {
		t.Fatal("the task never started")
	}
	var text string
	if err = a.db.QueryRow("SELECT text FROM events WHERE task=? AND type='billing' ORDER BY seq LIMIT 1", taskID).Scan(&text); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(text, prompt) || strings.Contains(text, "synthetic-only") {
		t.Fatalf("the billing event holds a prompt or a credential: %s", text)
	}
	saved, err := a.task(taskID)
	if err != nil {
		t.Fatal(err)
	}
	if len(saved.Billing) != 1 {
		t.Fatalf("the task kept %d billing records instead of one", len(saved.Billing))
	}
	payload, err := json.Marshal(saved.Billing)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(payload), prompt) || strings.Contains(string(payload), "synthetic-only") {
		t.Fatalf("the persisted billing holds a prompt or a credential: %s", payload)
	}
}
