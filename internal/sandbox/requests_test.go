package sandbox

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"lile/internal/gateway"
	"lile/internal/provider"
)

// The billing snapshot of a task must wait for the model requests that are
// still running. The record of a concurrent call is never lost. The fixture
// is a local upstream, so no live service and no isolated runtime are used.
func TestTaskStreamDrainsTheInFlightRequestsBeforeTheBillingSnapshot(t *testing.T) {
	release := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-release
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "data: {\"response\":{\"id\":\"gen-fixture\",\"usage\":{\"total_cost\":0.25,\"prompt_tokens\":4,\"completion_tokens\":2}}}\n\n")
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
	}))
	defer upstream.Close()

	cfg, err := provider.Normalize(provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  upstream.URL,
		Model:    "fixture-model",
		NoAuth:   true,
	})
	if err != nil {
		t.Fatalf("the fixture destination is not valid: %v", err)
	}
	proxy := &gateway.Proxy{Engine: provider.EngineCodex, Model: cfg.Model, Provider: cfg}
	billing := &billingLog{}
	proxy.OnBilling = billing.add

	var mu sync.Mutex
	var responses []gateway.Response
	send := func(response gateway.Response) error {
		mu.Lock()
		defer mu.Unlock()
		responses = append(responses, response)
		return nil
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	requests := newModelRequests(12)
	if !requests.serve(ctx, proxy, gateway.Request{ID: 1, Path: "/v1/responses", Data: []byte(`{"model":"fixture-model","input":"ping"}`)}, send) {
		t.Fatal("the model request was refused")
	}

	drained := make(chan struct{})
	go func() {
		requests.drain()
		close(drained)
	}()
	select {
	case <-drained:
		t.Fatal("the drain returned while the model request was still running")
	case <-time.After(200 * time.Millisecond):
	}
	close(release)
	select {
	case <-drained:
	case <-time.After(20 * time.Second):
		t.Fatal("the drain did not return after the model request finished")
	}

	records := billing.snapshot()
	if len(records) != 1 {
		t.Fatalf("the billing snapshot kept %d records instead of one", len(records))
	}
	if records[0].CostUSD == nil || *records[0].CostUSD != "0.25" {
		t.Fatalf("the billing record holds the cost %v instead of 0.25", records[0].CostUSD)
	}
	if records[0].GenerationID != "gen-fixture" {
		t.Fatalf("the billing record holds the generation %q", records[0].GenerationID)
	}
	if proxy.Calls.Load() != 1 {
		t.Fatalf("the gateway made %d model calls instead of one", proxy.Calls.Load())
	}
	mu.Lock()
	defer mu.Unlock()
	if len(responses) == 0 || !responses[len(responses)-1].End {
		t.Fatal("the task never received the end of the response")
	}
}

// The task accepts at most twelve model requests at the same time. A request
// above the limit is refused and the accepted requests are released again.
func TestTaskStreamKeepsTheConcurrentRequestLimit(t *testing.T) {
	requests := newModelRequests(12)
	release := make(chan struct{})
	var running sync.WaitGroup
	for i := 0; i < 12; i++ {
		running.Add(1)
		accepted := requests.start(func() {
			defer running.Done()
			<-release
		})
		if !accepted {
			t.Fatalf("the request %d was refused", i+1)
		}
	}
	if requests.start(func() {}) {
		t.Fatal("the thirteenth concurrent request was accepted")
	}
	close(release)
	requests.drain()
	running.Wait()
	if len(requests.limit) != 0 {
		t.Fatalf("the tracker kept %d busy slots after the drain", len(requests.limit))
	}
	if requests.start(func() {}) {
		t.Fatal("the tracker accepted a request after the drain")
	}
}
