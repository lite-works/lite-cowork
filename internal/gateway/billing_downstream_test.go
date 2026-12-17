package gateway

// This file checks the cost capture of an upstream call whose downstream
// stopped reading. The destination reports the cost at the tail of the
// stream, so the gateway has to finish reading the upstream body before it
// writes the billing record.

import (
	"context"
	"errors"
	"net/http"
	"runtime"
	"strings"
	"testing"
	"time"

	"lile/internal/provider"
)

// chatUsageStream is the answer of a chat destination. It reports the cost of
// the call in the last frame of the stream.
const chatUsageStream = "data: {\"id\":\"gen-bridge\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"}}]}\n\n" +
	"data: {\"id\":\"gen-bridge\",\"object\":\"chat.completion.chunk\",\"choices\":[],\"usage\":{\"prompt_tokens\":4,\"completion_tokens\":2,\"total_cost\":0.25}}\n\n" +
	"data: [DONE]\n\n"

// errTaskClosed is the answer of a task that stopped reading.
var errTaskClosed = errors.New("the task output is closed")

// largeUsageStream is the answer of a destination that sends more bytes than
// one chunk of the gateway holds. The cost is reported in the last frame of
// the stream, so it only reaches the observer when the rest of the body is
// read after the task stopped reading.
func largeUsageStream() string {
	var b strings.Builder
	for i := 0; i < 200; i++ {
		b.WriteString("data: {\"id\":\"gen-fixture\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"")
		b.WriteString(strings.Repeat("x", 200))
		b.WriteString("\"}}]}\n\n")
	}
	b.WriteString(openRouterCodexUsageStream)
	return b.String()
}

// largeChatUsageStream is the answer of a chat destination that sends more
// bytes than one chunk of the gateway holds. The cost is reported in the last
// frame of the stream.
func largeChatUsageStream() string {
	var b strings.Builder
	for i := 0; i < 2; i++ {
		b.WriteString("data: {\"id\":\"gen-bridge\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"")
		b.WriteString(strings.Repeat("x", 40000))
		b.WriteString("\"}}]}\n\n")
	}
	b.WriteString("data: {\"id\":\"gen-bridge\",\"object\":\"chat.completion.chunk\",\"choices\":[],\"usage\":{\"prompt_tokens\":4,\"completion_tokens\":2,\"total_cost\":0.25}}\n\n")
	b.WriteString("data: [DONE]\n\n")
	return b.String()
}

// The task refused the header of the response. The upstream body is still
// read to its end, so the cost the destination reports at the tail of the
// stream is not lost.
func TestGatewayKeepsTailCostWhenTheTaskRejectsTheHeader(t *testing.T) {
	transport := &recordingTransport{respond: func(*http.Request) (int, string, string) {
		return http.StatusOK, "text/event-stream", openRouterCodexUsageStream
	}}
	installTransport(t, transport)
	p := newFixtureProxy(t, provider.Config{Provider: provider.ProviderOpenRouter, Model: provider.DefaultOpenRouterModel}, provider.EngineCodex)

	p.Serve(context.Background(), Request{ID: 1, Path: codexPath, Data: []byte(`{"model":"ignored","input":"ping"}`)}, func(Response) error {
		return errTaskClosed
	})

	records := p.Billing()
	if len(records) != 1 {
		t.Fatalf("the gateway kept %d billing records instead of one", len(records))
	}
	if records[0].CostUSD == nil || *records[0].CostUSD != "0.0123" {
		t.Fatalf("the reported cost is %v instead of 0.0123", records[0].CostUSD)
	}
	if records[0].GenerationID != "gen-fixture" {
		t.Fatalf("the generation identifier is %q instead of gen-fixture", records[0].GenerationID)
	}
	if records[0].PromptTokens != 11 || records[0].CompletionTokens != 6 {
		t.Fatalf("the reported tokens are %d and %d", records[0].PromptTokens, records[0].CompletionTokens)
	}
}

// The task accepted the header and refused the chunks. The rest of the
// upstream body is still read, so the cost at the tail of the stream is kept.
func TestGatewayKeepsTailCostWhenTheTaskRejectsTheChunks(t *testing.T) {
	transport := &recordingTransport{respond: func(*http.Request) (int, string, string) {
		return http.StatusOK, "text/event-stream", largeUsageStream()
	}}
	installTransport(t, transport)
	p := newFixtureProxy(t, provider.Config{Provider: provider.ProviderOpenRouter, Model: provider.DefaultOpenRouterModel}, provider.EngineCodex)

	code := 0
	p.Serve(context.Background(), Request{ID: 1, Path: codexPath, Data: []byte(`{"model":"ignored","input":"ping"}`)}, func(response Response) error {
		if response.Code != 0 {
			code = response.Code
		}
		if len(response.Chunk) > 0 {
			return errTaskClosed
		}
		return nil
	})

	if code != http.StatusOK {
		t.Fatalf("the gateway answered %d instead of 200", code)
	}
	records := p.Billing()
	if len(records) != 1 {
		t.Fatalf("the gateway kept %d billing records instead of one", len(records))
	}
	if records[0].CostUSD == nil || *records[0].CostUSD != "0.0123" {
		t.Fatalf("the reported cost is %v instead of 0.0123", records[0].CostUSD)
	}
	if records[0].GenerationID != "gen-fixture" {
		t.Fatalf("the generation identifier is %q instead of gen-fixture", records[0].GenerationID)
	}
}

// The task refused the header of a chat destination. The upstream body is
// read to its end, so the cost the destination reports at the tail of the
// stream is kept.
func TestGatewayKeepsTailCostThroughTheBridgeWhenTheTaskRejectsTheHeader(t *testing.T) {
	transport := &recordingTransport{respond: func(*http.Request) (int, string, string) {
		return http.StatusOK, "text/event-stream", chatUsageStream
	}}
	installTransport(t, transport)
	p := newFixtureProxy(t, provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  fixtureURL,
		Protocol: provider.ProtocolChat,
		Model:    fixtureModel,
		Auth:     provider.AuthBearer,
	}, provider.EngineCodex)

	p.Serve(context.Background(), Request{ID: 1, Path: codexPath, Data: []byte(`{"model":"ignored","input":"ping"}`)}, func(Response) error {
		return errTaskClosed
	})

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

// The task refused the chunks of a chat destination. The translator ends and
// the rest of the upstream body is read, so the cost at the tail of the
// stream is kept and no goroutine outlives the call.
func TestGatewayKeepsTailCostThroughTheBridgeWhenTheTaskRejectsTheChunks(t *testing.T) {
	transport := &recordingTransport{respond: func(*http.Request) (int, string, string) {
		return http.StatusOK, "text/event-stream", largeChatUsageStream()
	}}
	installTransport(t, transport)
	p := newFixtureProxy(t, provider.Config{
		Provider: provider.ProviderOpenAI,
		BaseURL:  fixtureURL,
		Protocol: provider.ProtocolChat,
		Model:    fixtureModel,
		Auth:     provider.AuthBearer,
	}, provider.EngineCodex)

	before := runtime.NumGoroutine()
	p.Serve(context.Background(), Request{ID: 1, Path: codexPath, Data: []byte(`{"model":"ignored","input":"ping"}`)}, func(response Response) error {
		if len(response.Chunk) > 0 {
			return errTaskClosed
		}
		return nil
	})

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
	// The translator must not outlive the call.
	for i := 0; i < 100; i++ {
		if runtime.NumGoroutine() <= before {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("the translator outlived the call: %d goroutines are left", runtime.NumGoroutine()-before)
}
