package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"lile/internal/gateway"
	"lile/internal/provider"
	"lile/internal/sandbox"
)

// The billing of two real gateway calls reaches the stored task: one call
// reports its cost at the tail of the stream, the other reports none. Every
// call is counted once and the credential and the prompt never reach the
// stored billing.
func TestBillingOfRealGatewayCallsReachesTheStoredTask(t *testing.T) {
	const credential = "sentinel-credential-9911"
	const prompt = "sentinel-prompt-9911"
	var mu sync.Mutex
	calls := 0
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		calls++
		call := calls
		mu.Unlock()
		if got := r.Header.Get("Authorization"); got != "Bearer "+credential {
			t.Errorf("the credential reached the destination as %q", got)
	}
		body, _ := io.ReadAll(r.Body)
		if !strings.Contains(string(body), prompt) {
			t.Errorf("the request did not carry the prompt: %s", body)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		if call == 1 {
			// The cost of the first call is reported at the tail of the stream.
			_, _ = io.WriteString(w, "data: {\"id\":\"gen-cost\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"}}]}\n\n")
			_, _ = io.WriteString(w, "data: {\"id\":\"gen-cost\",\"object\":\"chat.completion.chunk\",\"choices\":[],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":2,\"total_cost\":0.25}}\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			return
		}
		// The second call reports tokens but no cost. Its cost stays unknown.
		_, _ = io.WriteString(w, "data: {\"id\":\"gen-silent\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"}}]}\n\n")
		_, _ = io.WriteString(w, "data: {\"id\":\"gen-silent\",\"object\":\"chat.completion.chunk\",\"choices\":[],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":2}}\n\n")
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
	}))
	defer upstream.Close()

	a, _, h := testApp(t)
	root := t.TempDir()
	project, err := a.add(root)
	if err != nil {
		t.Fatal(err)
	}
	storeProvider(t, a, provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  upstream.URL,
		Protocol: provider.ProtocolChat,
		Model:    "fixture-model",
		Auth:     provider.AuthBearer,
		Key:      credential,
	})
	a.runTask = func(run sandbox.Task, ctx context.Context) error {
		cfg, cfgErr := gateway.Effective(run.Provider, run.Key, run.Model)
		if cfgErr != nil {
			return cfgErr
		}
		p := &gateway.Proxy{Engine: provider.EngineCodex, Model: cfg.Model, Key: cfg.Key, Provider: cfg}
		send := func(gateway.Response) error { return nil }
		for index := 1; index <= 2; index++ {
			body := []byte(`{"model":"fixture-model","input":"` + prompt + `"}`)
			p.Serve(ctx, gateway.Request{ID: index, Path: "/v1/responses", Data: body}, send)
		}
		// The task reports the billing of its calls the same way the runtime
		// does.
		sandbox.EmitBilling(run.Emit, p.Billing())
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
	saved, err := a.task(taskID)
	if err != nil {
		t.Fatal(err)
	}
	// Every call is stored once. A call is never counted twice.
	if len(saved.Billing) != 2 {
		t.Fatalf("the task kept %d billing records instead of two: %+v", len(saved.Billing), saved.Billing)
	}
	first := saved.Billing[0]
	if first.Call != 1 || first.GenerationID != "gen-cost" {
		t.Fatalf("the first billing record is %+v", first)
	}
	if first.CostUSD == nil || *first.CostUSD != "0.25" {
		t.Fatalf("the reported cost is %v instead of 0.25", first.CostUSD)
	}
	second := saved.Billing[1]
	if second.Call != 2 || second.GenerationID != "gen-silent" {
		t.Fatalf("the second billing record is %+v", second)
	}
	// The cost of a call without a reported cost stays unknown.
	if second.CostUSD != nil || second.CostKnown() {
		t.Fatalf("the silent call was given the cost %v", second.CostUSD)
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
	if record.Call != 1 || record.CostUSD == nil || *record.CostUSD != "0.25" {
		t.Fatalf("the billing event is %+v", record)
	}
	// Neither the credential nor the prompt reaches the stored billing.
	payload, err := json.Marshal(saved.Billing)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(payload), credential) || strings.Contains(string(payload), prompt) {
		t.Fatalf("the stored billing holds a credential or a prompt: %s", payload)
	}
	for _, text := range events {
		if strings.Contains(text, credential) || strings.Contains(text, prompt) {
			t.Fatalf("the billing event holds a credential or a prompt: %s", text)
		}
	}
}
