package gateway

import (
	"net/http"
	"strings"
	"sync"
	"testing"

	"lile/internal/provider"
)

// The tasks of the host run at the same time. Every task keeps its own
// billing records.
func TestGatewayKeepsTheBillingOfConcurrentTasksApart(t *testing.T) {
	transport := &recordingTransport{respond: func(*http.Request) (int, string, string) {
		return http.StatusOK, "text/event-stream", openRouterCodexUsageStream
	}}
	installTransport(t, transport)

	first := newFixtureProxy(t, provider.Config{Provider: provider.ProviderOpenRouter, Model: provider.DefaultOpenRouterModel}, provider.EngineCodex)
	second := newFixtureProxy(t, provider.Config{Provider: provider.ProviderOpenRouter, Model: provider.DefaultOpenRouterModel}, provider.EngineCodex)

	var mu sync.Mutex
	firstSeen, secondSeen := 0, 0
	first.OnBilling = func(provider.Billing) {
		mu.Lock()
		firstSeen++
		mu.Unlock()
	}
	second.OnBilling = func(provider.Billing) {
		mu.Lock()
		secondSeen++
		mu.Unlock()
	}

	var wait sync.WaitGroup
	wait.Add(2)
	go func() {
		defer wait.Done()
		serveRequest(first, Request{ID: 1, Path: codexPath, Data: []byte(`{"model":"ignored","input":"ping"}`)})
	}()
	go func() {
		defer wait.Done()
		serveRequest(second, Request{ID: 2, Path: codexPath, Data: []byte(`{"model":"ignored","input":"ping"}`)})
	}()
	wait.Wait()

	mu.Lock()
	defer mu.Unlock()
	if firstSeen != 1 || secondSeen != 1 {
		t.Fatalf("the tasks reported %d and %d billing records", firstSeen, secondSeen)
	}
	if len(first.Billing()) != 1 || len(second.Billing()) != 1 {
		t.Fatalf("the tasks kept %d and %d billing records", len(first.Billing()), len(second.Billing()))
	}
}

// The record of a call holds the reported cost and the generation identifier.
// It holds no answer of the model and no credential.
func TestGatewayBillingRecordHoldsNoAnswerText(t *testing.T) {
	answer := "data: {\"id\":\"gen-fixture\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"the secret answer of the model\"}}]}\n\n" +
		"data: {\"id\":\"gen-fixture\",\"object\":\"chat.completion.chunk\",\"choices\":[],\"usage\":{\"prompt_tokens\":4,\"completion_tokens\":2,\"total_cost\":0.25}}\n\n" +
		"data: [DONE]\n\n"
	transport := &recordingTransport{respond: func(*http.Request) (int, string, string) {
		return http.StatusOK, "text/event-stream", answer
	}}
	installTransport(t, transport)
	p := newFixtureProxy(t, provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  fixtureURL,
		Protocol: provider.ProtocolChat,
		Model:    fixtureModel,
		Auth:     provider.AuthBearer,
	}, provider.EngineCodex)

	result := serveRequest(p, Request{ID: 1, Path: codexPath, Data: []byte(`{"model":"ignored","input":"ping"}`)})
	if !strings.Contains(result.body, "the secret answer of the model") {
		t.Fatalf("the answer did not reach the task: %s", result.body)
	}
	records := p.Billing()
	if len(records) != 1 {
		t.Fatalf("the gateway kept %d billing records instead of one", len(records))
	}
	text := records[0].Describe()
	if strings.Contains(text, "the secret answer of the model") || strings.Contains(text, fixtureKey) {
		t.Fatalf("the record holds the answer or the credential: %q", text)
	}
}
