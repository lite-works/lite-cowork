package gateway

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"

	"lile/internal/provider"
)

// openRouterCodexUsageStream is the answer of a chat destination. It reports the cost
// of the call and the generation it belongs to.
const openRouterCodexUsageStream = "data: {\"id\":\"gen-fixture\",\"object\":\"chat.completion.chunk\",\"created\":11,\"model\":\"gpt-fixture\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"pong\"},\"finish_reason\":null}]}\n\n" +
	"data: {\"id\":\"gen-fixture\",\"object\":\"chat.completion.chunk\",\"created\":11,\"model\":\"gpt-fixture\",\"choices\":[],\"usage\":{\"prompt_tokens\":11,\"completion_tokens\":6,\"total_tokens\":17,\"cost\":0.0123}}\n\n" +
	"data: [DONE]\n\n"

// The gateway keeps the cost and the generation the destination reported for
// every model call and forwards the answer unchanged.
func TestGatewayCapturesReportedCostPerCall(t *testing.T) {
	transport := &recordingTransport{respond: func(*http.Request) (int, string, string) {
		return http.StatusOK, "text/event-stream", openRouterCodexUsageStream
	}}
	installTransport(t, transport)
	p := newFixtureProxy(t, provider.Config{Provider: provider.ProviderOpenRouter, Model: provider.DefaultOpenRouterModel}, provider.EngineCodex)

	var mu sync.Mutex
	var seen []provider.Billing
	p.OnBilling = func(record provider.Billing) {
		mu.Lock()
		seen = append(seen, record)
		mu.Unlock()
	}

	first := serveRequest(p, Request{ID: 1, Path: codexPath, Data: []byte(`{"model":"ignored","input":"ping"}`)})
	if first.code >= 400 {
		t.Fatalf("the gateway answered %d: %s", first.code, first.body)
	}
	if first.content != "text/event-stream" {
		t.Fatalf("the content type of the answer is %q", first.content)
	}
	for _, want := range []string{"response.created", "pong", "response.completed"} {
		if !strings.Contains(first.body, want) {
			t.Fatalf("the event stream does not carry %q: %s", want, first.body)
		}
	}

	records := p.Billing()
	if len(records) != 1 {
		t.Fatalf("the gateway kept %d billing records instead of one", len(records))
	}
	record := records[0]
	if record.Call != 1 {
		t.Fatalf("the record names call %d instead of the first call", record.Call)
	}
	if record.CostUSD == nil || *record.CostUSD != "0.0123" {
		t.Fatalf("the reported cost is %v instead of 0.0123", record.CostUSD)
	}
	if record.GenerationID != "gen-fixture" {
		t.Fatalf("the generation identifier is %q instead of gen-fixture", record.GenerationID)
	}
	if record.PromptTokens != 11 || record.CompletionTokens != 6 {
		t.Fatalf("the reported tokens are %d and %d", record.PromptTokens, record.CompletionTokens)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(seen) != 1 || seen[0].GenerationID != "gen-fixture" {
		t.Fatalf("the billing callback saw %d records", len(seen))
	}
	// The record holds no credential.
	payload, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(payload), fixtureKey) {
		t.Fatalf("the credential reached the billing record: %s", payload)
	}
}

// Every call of a task is kept on its own.
func TestGatewayKeepsOneRecordPerCall(t *testing.T) {
	transport := &recordingTransport{respond: func(*http.Request) (int, string, string) {
		return http.StatusOK, "text/event-stream", openRouterCodexUsageStream
	}}
	installTransport(t, transport)
	p := newFixtureProxy(t, provider.Config{Provider: provider.ProviderOpenRouter, Model: provider.DefaultOpenRouterModel}, provider.EngineCodex)

	serveRequest(p, Request{ID: 1, Path: codexPath, Data: []byte(`{"model":"ignored","input":"ping"}`)})
	serveRequest(p, Request{ID: 2, Path: codexPath, Data: []byte(`{"model":"ignored","input":"ping"}`)})

	records := p.Billing()
	if len(records) != 2 {
		t.Fatalf("the gateway kept %d billing records instead of two", len(records))
	}
	if records[0].Call != 1 || records[1].Call != 2 {
		t.Fatalf("the records name the calls %d and %d", records[0].Call, records[1].Call)
	}
}

// A destination that reports no cost leaves the cost unknown. It is never
// estimated.
func TestGatewayReportsUnknownCostWhenProviderIsSilent(t *testing.T) {
	silent := "data: {\"id\":\"gen-fixture\",\"object\":\"chat.completion.chunk\",\"created\":11,\"model\":\"gpt-fixture\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"pong\"},\"finish_reason\":\"stop\"}]}\n\n" +
		"data: [DONE]\n\n"
	transport := &recordingTransport{respond: func(*http.Request) (int, string, string) {
		return http.StatusOK, "text/event-stream", silent
	}}
	installTransport(t, transport)
	p := newFixtureProxy(t, provider.Config{Provider: provider.ProviderOpenRouter, Model: provider.DefaultOpenRouterModel}, provider.EngineCodex)

	serveRequest(p, Request{ID: 1, Path: codexPath, Data: []byte(`{"model":"ignored","input":"ping"}`)})

	records := p.Billing()
	if len(records) != 1 {
		t.Fatalf("the gateway kept %d billing records instead of one", len(records))
	}
	if records[0].CostUSD != nil || records[0].CostKnown() {
		t.Fatalf("the cost was reported as %v instead of unknown", records[0].CostUSD)
	}
	if records[0].GenerationID != "gen-fixture" {
		t.Fatalf("the generation identifier is %q instead of gen-fixture", records[0].GenerationID)
	}
}

// A destination that speaks the chat protocol is read through the bridge and
// its reported cost is kept as well.
func TestGatewayCapturesReportedCostThroughTheBridge(t *testing.T) {
	stream := "data: {\"id\":\"gen-bridge\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"}}]}\n\n" +
		"data: {\"id\":\"gen-bridge\",\"object\":\"chat.completion.chunk\",\"choices\":[],\"usage\":{\"prompt_tokens\":4,\"completion_tokens\":2,\"total_cost\":0.25}}\n\n" +
		"data: [DONE]\n\n"
	transport := &recordingTransport{respond: func(*http.Request) (int, string, string) {
		return http.StatusOK, "text/event-stream", stream
	}}
	installTransport(t, transport)
	p := newFixtureProxy(t, provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  fixtureURL,
		Protocol: provider.ProtocolChat,
		Model:    fixtureModel,
		Auth:     provider.AuthBearer,
	}, provider.EngineCodex)

	serveRequest(p, Request{ID: 1, Path: codexPath, Data: []byte(`{"model":"ignored","input":"ping"}`)})

	records := p.Billing()
	if len(records) != 1 {
		t.Fatalf("the gateway kept %d billing records instead of one", len(records))
	}
	if records[0].CostUSD == nil || *records[0].CostUSD != "0.25" {
		t.Fatalf("the reported cost is %v instead of 0.25", records[0].CostUSD)
	}
	if records[0].GenerationID != "gen-bridge" {
		t.Fatalf("the generation identifier is %q instead of gen-bridge", records[0].GenerationID)
	}
}
