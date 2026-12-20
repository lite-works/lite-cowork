package provider

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"strconv"
	"strings"
)

// Billing reports what one upstream call said about its own cost.
//
// CostUSD is nil when the provider did not report a cost. The value keeps the
// decimal text the provider sent, so a reported cost is never rounded and a
// missing cost is never estimated.
type Billing struct {
	Call             int     `json:"call,omitempty"`
	GenerationID     string  `json:"generationId,omitempty"`
	CostUSD          *string `json:"costUsd,omitempty"`
	PromptTokens     int     `json:"promptTokens,omitempty"`
	CompletionTokens int     `json:"completionTokens,omitempty"`
}

// CostKnown reports whether the provider reported a cost for the call.
func (b Billing) CostKnown() bool { return b.CostUSD != nil }

// CostText renders the reported cost in US dollars. A call without a
// reported cost is unknown, never an estimate.
func (b Billing) CostText() string {
	if b.CostUSD == nil {
		return "unknown"
	}
	return "$" + *b.CostUSD
}

// Describe renders one billing record for a diagnostic line. It never
// contains a credential, a prompt or an upstream body.
func (b Billing) Describe() string {
	parts := []string{fmt.Sprintf("call %d", b.Call), "cost " + b.CostText()}
	if b.GenerationID != "" {
		parts = append(parts, "generation "+b.GenerationID)
	}
	return strings.Join(parts, " · ")
}

// BillingSummary aggregates the calls of one task.
type BillingSummary struct {
	Calls        int      `json:"calls"`
	KnownCalls   int      `json:"knownCalls"`
	UnknownCalls int      `json:"unknownCalls"`
	CostUSD      *string  `json:"costUsd,omitempty"`
	Generations  []string `json:"generations,omitempty"`
}

// Summarize aggregates the billing records of the calls of one task. The
// total is the sum of the reported costs only. A call without a reported
// cost is counted as unknown and never estimated.
func Summarize(records []Billing) BillingSummary {
	summary := BillingSummary{Calls: len(records)}
	costs := make([]string, 0, len(records))
	seen := map[string]bool{}
	for _, record := range records {
		if record.CostUSD == nil {
			summary.UnknownCalls++
		} else {
			summary.KnownCalls++
			costs = append(costs, *record.CostUSD)
		}
		if record.GenerationID != "" && !seen[record.GenerationID] {
			seen[record.GenerationID] = true
			summary.Generations = append(summary.Generations, record.GenerationID)
		}
	}
	summary.CostUSD = sumDecimal(costs)
	return summary
}

// The observer reads an upstream response and keeps the billing metadata the
// provider reported. It never changes the bytes it observes and it only
// accepts the fields the protocol of the destination defines.
const (
	billingBodyLimit = 4 << 20
	billingLineLimit = 1 << 20
)

const (
	billingModeUnknown = iota
	billingModeStream
	billingModeBody
)

// BillingObserver collects the billing metadata of one upstream response.
type BillingObserver struct {
	protocol string
	mode     int
	line     []byte
	body     []byte
	overflow bool
	result   Billing
}

// NewBillingObserver returns an observer for one upstream response of the
// given protocol.
func NewBillingObserver(protocol string) *BillingObserver {
	return &BillingObserver{protocol: protocol}
}

// Write observes the bytes of the upstream response. It always accepts every
// byte, so the response that reaches the task is unchanged.
func (o *BillingObserver) Write(p []byte) (int, error) {
	total := len(p)
	if total == 0 {
		return 0, nil
	}
	if o.mode == billingModeUnknown {
		trimmed := bytes.TrimLeft(p, " \t\r\n")
		if len(trimmed) == 0 {
			return total, nil
		}
		if trimmed[0] == '{' {
			o.mode = billingModeBody
		} else {
			o.mode = billingModeStream
		}
		p = trimmed
	}
	switch o.mode {
	case billingModeStream:
		o.observeStream(p)
	case billingModeBody:
		o.body = append(o.body, p...)
		if len(o.body) > billingBodyLimit {
			o.overflow = true
			o.body = nil
		}
	}
	return total, nil
}

// Result returns the billing metadata the provider reported. A response
// without a reported cost yields a record without a cost.
func (o *BillingObserver) Result() Billing {
	if o.mode == billingModeBody && !o.overflow && len(o.body) > 0 {
		o.observeJSON(o.body)
		o.body = nil
	}
	return o.result
}

// observeStream reads the event stream of the response.
func (o *BillingObserver) observeStream(p []byte) {
	o.line = append(o.line, p...)
	for {
		index := bytes.IndexByte(o.line, '\n')
		if index < 0 {
			break
		}
		line := o.line[:index]
		o.line = o.line[index+1:]
		o.observeLine(line)
	}
	if len(o.line) > billingLineLimit {
		o.line = nil
	}
}

// observeLine reads one event frame. Only the data payload of a frame is
// inspected; every other field of the event is ignored.
func (o *BillingObserver) observeLine(line []byte) {
	trimmed := strings.TrimSpace(string(line))
	if !strings.HasPrefix(trimmed, "data:") {
		return
	}
	payload := strings.TrimSpace(strings.TrimPrefix(trimmed, "data:"))
	if payload == "" || payload == "[DONE]" {
		return
	}
	o.observeJSON([]byte(payload))
}

// billingEnvelope holds the fields of a provider response that may carry
// billing metadata. Every other field of the response is ignored.
type billingEnvelope struct {
	ID       string          `json:"id"`
	Usage    *billingUsage   `json:"usage"`
	Message  *billingMessage `json:"message"`
	Response *billingMessage `json:"response"`
}

// billingMessage is the message or response object of an event.
type billingMessage struct {
	ID    string        `json:"id"`
	Usage *billingUsage `json:"usage"`
}

// billingUsage holds the usage fields a provider may report. The cost fields
// stay raw so the exact decimal text of the provider is kept.
type billingUsage struct {
	TotalCost        json.RawMessage `json:"total_cost"`
	Cost             json.RawMessage `json:"cost"`
	PromptTokens     int             `json:"prompt_tokens"`
	CompletionTokens int             `json:"completion_tokens"`
	InputTokens      int             `json:"input_tokens"`
	OutputTokens     int             `json:"output_tokens"`
}

// observeJSON reads one JSON object of the response. The identifier and the
// usage come from the fields the protocol of the destination defines.
func (o *BillingObserver) observeJSON(raw []byte) {
	var envelope billingEnvelope
	if json.Unmarshal(raw, &envelope) != nil {
		return
	}
	id, usage := o.selectFields(&envelope)
	o.merge(id, usage)
}

// selectFields returns the identifier and the usage of the response for the
// protocol of the destination.
func (o *BillingObserver) selectFields(envelope *billingEnvelope) (string, *billingUsage) {
	switch o.protocol {
	case ProtocolResponses:
		if envelope.Response != nil {
			return envelope.Response.ID, envelope.Response.Usage
		}
		return envelope.ID, envelope.Usage
	case ProtocolMessages:
		id := envelope.ID
		if envelope.Message != nil && envelope.Message.ID != "" {
			id = envelope.Message.ID
		}
		if envelope.Usage != nil {
			return id, envelope.Usage
		}
		if envelope.Message != nil {
			return id, envelope.Message.Usage
		}
		return id, nil
	default:
		return envelope.ID, envelope.Usage
	}
}

// merge keeps the first reported cost and the last reported token counts. A
// later event without a cost never clears a reported one.
func (o *BillingObserver) merge(id string, usage *billingUsage) {
	if o.result.GenerationID == "" && strings.HasPrefix(id, "gen-") && len(id) <= 128 && !hasControl(id) {
		o.result.GenerationID = id
	}
	if usage == nil {
		return
	}
	if o.result.CostUSD == nil {
		if text, ok := costText(usage.TotalCost); ok {
			o.result.CostUSD = &text
		} else if text, ok := costText(usage.Cost); ok {
			o.result.CostUSD = &text
		}
	}
	if usage.PromptTokens > 0 {
		o.result.PromptTokens = usage.PromptTokens
	} else if usage.InputTokens > 0 {
		o.result.PromptTokens = usage.InputTokens
	}
	if usage.CompletionTokens > 0 {
		o.result.CompletionTokens = usage.CompletionTokens
	} else if usage.OutputTokens > 0 {
		o.result.CompletionTokens = usage.OutputTokens
	}
}

// costText returns the exact decimal text of a reported cost. A missing or
// malformed value is not a cost.
func costText(raw json.RawMessage) (string, bool) {
	text := strings.TrimSpace(string(raw))
	if text == "" || text == "null" {
		return "", false
	}
	if strings.HasPrefix(text, "\"") {
		var quoted string
		if json.Unmarshal(raw, &quoted) != nil {
			return "", false
		}
		text = strings.TrimSpace(quoted)
	}
	if text == "" {
		return "", false
	}
	value, err := strconv.ParseFloat(text, 64)
	if err != nil || math.IsNaN(value) || math.IsInf(value, 0) || value > 1e15 || value < -1e15 {
		return "", false
	}
	if strings.ContainsAny(text, "eE") {
		text = strconv.FormatFloat(value, 'f', -1, 64)
	}
	if _, scale, ok := parseDecimal(text); !ok || scale < 0 {
		return "", false
	}
	return text, true
}

// hasControl reports whether the text holds a control character.
func hasControl(text string) bool {
	for _, r := range text {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

// sumDecimal adds the reported costs without losing their precision.
func sumDecimal(values []string) *string {
	var total *big.Int
	scale := 0
	for _, value := range values {
		unscaled, valueScale, ok := parseDecimal(value)
		if !ok {
			continue
		}
		if total == nil {
			total = unscaled
			scale = valueScale
			continue
		}
		if valueScale > scale {
			total = new(big.Int).Mul(total, powerOfTen(valueScale-scale))
			scale = valueScale
		} else {
			unscaled = new(big.Int).Mul(unscaled, powerOfTen(scale-valueScale))
		}
		total.Add(total, unscaled)
	}
	if total == nil {
		return nil
	}
	text := formatDecimal(total, scale)
	return &text
}

// parseDecimal splits a decimal text into its unscaled number and its scale.
func parseDecimal(text string) (*big.Int, int, bool) {
	text = strings.TrimSpace(text)
	if text == "" {
		return nil, 0, false
	}
	negative := false
	switch text[0] {
	case '-':
		negative = true
		text = text[1:]
	case '+':
		text = text[1:]
	}
	if text == "" {
		return nil, 0, false
	}
	whole, fraction, _ := strings.Cut(text, ".")
	if whole == "" {
		whole = "0"
	}
	if !digits(whole) || !digits(fraction) {
		return nil, 0, false
	}
	value, ok := new(big.Int).SetString(whole+fraction, 10)
	if !ok {
		return nil, 0, false
	}
	if negative {
		value.Neg(value)
	}
	return value, len(fraction), true
}

// digits reports whether the text holds decimal digits only.
func digits(text string) bool {
	for _, r := range text {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// powerOfTen returns ten to the power of the exponent.
func powerOfTen(exponent int) *big.Int {
	return new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(exponent)), nil)
}

// formatDecimal renders a number with the given scale. The result keeps at
// least two decimal places so the text reads as an amount in US dollars.
func formatDecimal(value *big.Int, scale int) string {
	negative := value.Sign() < 0
	digitsText := new(big.Int).Abs(value).String()
	if scale > 0 {
		for len(digitsText) <= scale {
			digitsText = "0" + digitsText
		}
		whole := digitsText[:len(digitsText)-scale]
		fraction := strings.TrimRight(digitsText[len(digitsText)-scale:], "0")
		for len(fraction) < 2 {
			fraction += "0"
		}
		digitsText = whole + "." + fraction
	}
	if negative {
		digitsText = "-" + digitsText
	}
	return digitsText
}
