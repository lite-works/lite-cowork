package provider

import (
	"strings"
	"testing"
)

// The observer reads the cost and the generation identifier the provider
// reported for one upstream call.
func TestBillingObserverReadsReportedCostAndGeneration(t *testing.T) {
	cases := []struct {
		name       string
		protocol   string
		stream     string
		wantCost   string
		wantGen    string
		wantPrompt int
		wantDone   int
	}{
		{
			name:     "responses stream",
			protocol: ProtocolResponses,
			stream: "event: response.created\n" +
				"data: {\"type\":\"response.created\",\"response\":{\"id\":\"gen-abc\",\"usage\":{\"input_tokens\":10}}}\n\n" +
				"event: response.completed\n" +
				"data: {\"type\":\"response.completed\",\"response\":{\"id\":\"gen-abc\",\"usage\":{\"input_tokens\":10,\"output_tokens\":5,\"cost\":0.0123}}}\n\n",
			wantCost:   "0.0123",
			wantGen:    "gen-abc",
			wantPrompt: 10,
			wantDone:   5,
		},
		{
			name:       "responses body",
			protocol:   ProtocolResponses,
			stream:     "{\"id\":\"gen-body\",\"usage\":{\"input_tokens\":4,\"output_tokens\":2,\"total_cost\":0.000123}}",
			wantCost:   "0.000123",
			wantGen:    "gen-body",
			wantPrompt: 4,
			wantDone:   2,
		},
		{
			name:     "messages stream",
			protocol: ProtocolMessages,
			stream: "event: message_start\n" +
				"data: {\"type\":\"message_start\",\"message\":{\"id\":\"gen-xyz\",\"usage\":{\"input_tokens\":7}}}\n\n" +
				"event: message_delta\n" +
				"data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":9,\"cost\":\"0.00456\"}}\n\n" +
				"event: message_stop\n" +
				"data: {\"type\":\"message_stop\"}\n\n",
			wantCost:   "0.00456",
			wantGen:    "gen-xyz",
			wantPrompt: 7,
			wantDone:   9,
		},
		{
			name:     "chat stream",
			protocol: ProtocolChat,
			stream: "data: {\"id\":\"gen-chat\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"}}]}\n\n" +
				"data: {\"id\":\"gen-chat\",\"object\":\"chat.completion.chunk\",\"choices\":[],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":2,\"total_cost\":0.5}}\n\n" +
				"data: [DONE]\n\n",
			wantCost:   "0.5",
			wantGen:    "gen-chat",
			wantPrompt: 3,
			wantDone:   2,
		},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			observer := NewBillingObserver(test.protocol)
			written, err := observer.Write([]byte(test.stream))
			if err != nil || written != len(test.stream) {
				t.Fatalf("the observer changed the stream: written %d of %d, err %v", written, len(test.stream), err)
			}
			billing := observer.Result()
			if billing.CostUSD == nil || *billing.CostUSD != test.wantCost {
				t.Fatalf("the reported cost is %v instead of %s", billing.CostUSD, test.wantCost)
			}
			if billing.GenerationID != test.wantGen {
				t.Fatalf("the generation identifier is %q instead of %q", billing.GenerationID, test.wantGen)
			}
			if billing.PromptTokens != test.wantPrompt || billing.CompletionTokens != test.wantDone {
				t.Fatalf("the reported tokens are %d and %d instead of %d and %d", billing.PromptTokens, billing.CompletionTokens, test.wantPrompt, test.wantDone)
			}
			if !billing.CostKnown() || billing.CostText() != "$"+test.wantCost {
				t.Fatalf("the cost text is %q", billing.CostText())
			}
		})
	}
}

// A response without a reported cost is unknown. It is never estimated.
func TestBillingObserverReportsUnknownCost(t *testing.T) {
	cases := []struct {
		name     string
		protocol string
		stream   string
	}{
		{
			name:     "no usage at all",
			protocol: ProtocolResponses,
			stream:   "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"gen-abc\"}}\n\n",
		},
		{
			name:     "usage without a cost",
			protocol: ProtocolResponses,
			stream:   "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"gen-abc\",\"usage\":{\"input_tokens\":5,\"output_tokens\":5}}}\n\n",
		},
		{
			name:     "malformed frame",
			protocol: ProtocolChat,
			stream:   "data: {not json}\n\ndata: [DONE]\n\n",
		},
		{
			name:     "truncated stream",
			protocol: ProtocolResponses,
			stream:   "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"gen-abc\",\"usage\":{\"cost\":0.1",
		},
		{
			name:     "empty response",
			protocol: ProtocolResponses,
			stream:   "",
		},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			observer := NewBillingObserver(test.protocol)
			if _, err := observer.Write([]byte(test.stream)); err != nil {
				t.Fatal(err)
			}
			billing := observer.Result()
			if billing.CostUSD != nil {
				t.Fatalf("the cost was reported as %q instead of unknown", *billing.CostUSD)
			}
			if billing.CostKnown() || billing.CostText() != "unknown" {
				t.Fatalf("the cost text is %q", billing.CostText())
			}
		})
	}
}

// A reported cost of zero is a cost and not a missing cost.
func TestBillingObserverKeepsZeroCost(t *testing.T) {
	observer := NewBillingObserver(ProtocolResponses)
	if _, err := observer.Write([]byte("data: {\"type\":\"response.completed\",\"response\":{\"id\":\"gen-abc\",\"usage\":{\"cost\":0}}}\n\n")); err != nil {
		t.Fatal(err)
	}
	billing := observer.Result()
	if billing.CostUSD == nil || *billing.CostUSD != "0" {
		t.Fatalf("the reported cost is %v instead of zero", billing.CostUSD)
	}
}

// Only the identifier field of the protocol may name a generation. Text that
// mentions a generation identifier is ignored.
func TestBillingObserverIgnoresTextThatLooksLikeAGeneration(t *testing.T) {
	observer := NewBillingObserver(ProtocolResponses)
	stream := "data: {\"type\":\"response.output_text.delta\",\"delta\":\"the generation gen-999 is only text\"}\n\n" +
		"data: {\"type\":\"response.completed\",\"response\":{\"id\":\"gen-real\",\"usage\":{\"cost\":0.25}}}\n\n"
	if _, err := observer.Write([]byte(stream)); err != nil {
		t.Fatal(err)
	}
	billing := observer.Result()
	if billing.GenerationID != "gen-real" {
		t.Fatalf("the generation identifier is %q instead of gen-real", billing.GenerationID)
	}
}

// The identifier of another protocol is not a generation identifier.
func TestBillingObserverIgnoresForeignIdentifier(t *testing.T) {
	observer := NewBillingObserver(ProtocolMessages)
	if _, err := observer.Write([]byte("data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_123\",\"usage\":{\"input_tokens\":2}}}\n\n")); err != nil {
		t.Fatal(err)
	}
	if billing := observer.Result(); billing.GenerationID != "" {
		t.Fatalf("a message identifier became the generation identifier %q", billing.GenerationID)
	}
}

// The summary adds the reported costs exactly and counts the calls without a
// reported cost as unknown.
func TestBillingSummaryAddsReportedCosts(t *testing.T) {
	first, second, third := "0.1", "0.2", "0.005"
	summary := Summarize([]Billing{
		{Call: 1, CostUSD: &first, GenerationID: "gen-a"},
		{Call: 2, CostUSD: &second, GenerationID: "gen-b"},
		{Call: 3, CostUSD: &third, GenerationID: "gen-c"},
		{Call: 4, GenerationID: "gen-d"},
	})
	if summary.Calls != 4 || summary.KnownCalls != 3 || summary.UnknownCalls != 1 {
		t.Fatalf("the summary counts are %+v", summary)
	}
	if summary.CostUSD == nil || *summary.CostUSD != "0.305" {
		t.Fatalf("the total cost is %v instead of 0.305", summary.CostUSD)
	}
	if len(summary.Generations) != 4 || summary.Generations[0] != "gen-a" {
		t.Fatalf("the generations are %v", summary.Generations)
	}
	empty := Summarize([]Billing{{Call: 1}})
	if empty.CostUSD != nil || empty.UnknownCalls != 1 {
		t.Fatalf("a silent call was not reported as unknown: %+v", empty)
	}
}

// The record of a call never holds a credential or a prompt.
func TestBillingRecordHoldsNoSecret(t *testing.T) {
	cost := "0.5"
	record := Billing{Call: 1, CostUSD: &cost, GenerationID: "gen-abc"}
	text := record.Describe()
	if strings.Contains(text, "key") || strings.Contains(text, "prompt") {
		t.Fatalf("the record names a secret: %q", text)
	}
}
