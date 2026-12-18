// Package gateway connects a single offline task to a fixed set of upstreams.
// The task has no TCP connection to the host and cannot choose request headers.
package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"lile/internal/chatbridge"
	"lile/internal/provider"
)

type Request struct {
	ID   int    `json:"id"`
	Path string `json:"path"`
	Data []byte `json:"data"`
}
type Response struct {
	ID      int    `json:"id"`
	Code    int    `json:"code,omitempty"`
	Content string `json:"content,omitempty"`
	Chunk   []byte `json:"chunk,omitempty"`
	End     bool   `json:"end,omitempty"`
}

// Proxy relays the requests of one isolated task. The destination comes from
// the provider settings. The legacy key and model fields stay supported for
// callers that predate those settings.
type Proxy struct {
	Key, Engine, Model string
	Provider           provider.Config
	Requests, Calls    atomic.Int32

	// OnBilling receives the billing metadata of every upstream model call.
	// The callback runs on the goroutine of the call and must not block.
	OnBilling func(provider.Billing)

	mu      sync.Mutex
	records []provider.Billing
}

var client = &http.Client{Timeout: 150 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
var pkgPath = regexp.MustCompile(`^/[a-zA-Z0-9_@.+%/-]+$`)

// responseCap bounds the number of bytes read from one upstream response.
// The bytes the task receives and the bytes the billing observer reads are
// bound by the same limit.
const responseCap = 64 << 20

// drain reads the rest of a bounded upstream body and discards it. The bytes
// are still observed by the billing observer, so the cost the provider reports
// at the end of the stream is not lost when the task stopped reading.
func drain(reader io.Reader) {
	_, _ = io.Copy(io.Discard, reader)
}

// Effective merges the provider settings with the legacy key and model fields
// and returns the normalized destination the task must use. The credential is
// only carried over when the destination expects one.
func Effective(c provider.Config, key, model string) (provider.Config, error) {
	if strings.TrimSpace(c.Provider) == "" {
		c.Provider = provider.ProviderOpenRouter
	}
	if strings.TrimSpace(c.Model) == "" {
		c.Model = model
	}
	if strings.TrimSpace(c.Key) == "" && !c.NoAuth {
		c.Key = key
	}
	return provider.Normalize(c)
}

// plan describes the upstream request for one task request.
type plan struct {
	target   string
	body     []byte
	protocol string
	bridge   bool
	call     int
}

// route resolves the upstream request for a task request. The agent of the
// task decides which protocol the request speaks: the Codex client speaks
// responses, the Claude client speaks messages.
func (p *Proxy) route(c provider.Config, r Request) (plan, error) {
	path, _, _ := strings.Cut(r.Path, "?")
	switch p.Engine {
	case provider.EngineClaude:
		if path == "/v1/messages" || path == "/messages" {
			return p.model(c, provider.EngineClaude, r)
		}
	case provider.EngineCodex:
		if path == "/v1/responses" || path == "/responses" {
			return p.model(c, provider.EngineCodex, r)
		}
	}
	return p.mirror(path, r)
}

// model resolves a model request of the agent for the configured destination.
func (p *Proxy) model(c provider.Config, engine string, r Request) (plan, error) {
	call := p.Calls.Add(1)
	if call > 24 {
		return plan{}, errors.New("per-task model request limit reached")
	}
	task := provider.ProtocolResponses
	if engine == provider.EngineClaude {
		task = provider.ProtocolMessages
	}
	// The standard native destination serves the engine of the task, every
	// other destination serves the protocol it was configured with.
	destination := c.ProtocolFor(engine)
	if destination == "" {
		destination = task
	}
	bridge := false
	if destination != task {
		// Only a chat destination can serve the Codex client, through the
		// bridge. Every other mismatch is refused.
		if destination == provider.ProtocolChat && task == provider.ProtocolResponses {
			bridge = true
		} else {
			return plan{}, errors.New("the configured destination cannot serve this agent")
		}
	}
	target := c.Endpoint(engine)
	if target == "" {
		return plan{}, errors.New("the destination address is not configured")
	}
	body, err := p.body(c, r, task, bridge)
	if err != nil {
		return plan{}, err
	}
	return plan{target: target, body: body, protocol: destination, bridge: bridge, call: int(call)}, nil
}

// body prepares the upstream request body. It drops the fields that would
// reroute or reidentify the request and keeps only the tools the agent
// declares.
func (p *Proxy) body(c provider.Config, r Request, task string, bridge bool) ([]byte, error) {
	fail := errors.New("destination not permitted")
	if len(r.Data) > 8<<20 {
		return nil, fail
	}
	var m map[string]json.RawMessage
	if json.Unmarshal(r.Data, &m) != nil || m == nil {
		return nil, fail
	}
	// Never relay custom routing, remote services or additional credentials.
	for _, key := range []string{"provider", "plugins", "models", "user", "metadata", "session_id", "service_tier", "web_search_options", "background", "previous_response_id", "trace", "transforms"} {
		delete(m, key)
	}
	// Built-in server tools do not run in the isolated Linux task.
	// Only the client-defined tool calls are part of the agent contract.
	if tools, exists := m["tools"]; exists {
		var list []json.RawMessage
		if json.Unmarshal(tools, &list) != nil {
			return nil, fail
		}
		keep := make([]json.RawMessage, 0, len(list))
		for _, tool := range list {
			var decl struct{ Type string }
			if json.Unmarshal(tool, &decl) != nil {
				return nil, fail
			}
			switch decl.Type {
			case "", "function", "custom", "namespace":
				keep = append(keep, tool)
			}
		}
		m["tools"], _ = json.Marshal(keep)
	}
	m["model"], _ = json.Marshal(c.Model)
	switch task {
	case provider.ProtocolResponses:
		m["store"] = json.RawMessage("false")
		m["max_output_tokens"] = json.RawMessage("8192")
	case provider.ProtocolMessages:
		var tokens int
		if json.Unmarshal(m["max_tokens"], &tokens) != nil || tokens > 8192 || tokens <= 0 {
			m["max_tokens"] = json.RawMessage("8192")
		}
	}
	raw, err := json.Marshal(m)
	if err != nil {
		return nil, fail
	}
	if !bridge {
		return raw, nil
	}
	chat, err := chatbridge.Request(raw)
	if err != nil {
		return nil, errors.New("the request cannot be sent to the configured destination")
	}
	return chat, nil
}

// mirror resolves an offline package request. These routes never carry a
// credential and never reach the model destination.
func (p *Proxy) mirror(path string, r Request) (plan, error) {
	fail := errors.New("destination not permitted")
	decoded, err := url.PathUnescape(path)
	if err != nil || len(r.Data) > 0 || len(path) > 1024 || !pkgPath.MatchString(decoded) || strings.Contains(decoded, "..") || strings.Contains(decoded, "//") {
		return plan{}, fail
	}
	switch {
	case strings.HasPrefix(path, "/simple/"):
		return plan{target: "https://pypi.org" + path}, nil
	case strings.HasPrefix(path, "/packages/"):
		return plan{target: "https://files.pythonhosted.org" + path}, nil
	case strings.HasPrefix(path, "/npm/"):
		return plan{target: "https://registry.npmjs.org" + path[4:]}, nil
	}
	return plan{}, fail
}

func (p *Proxy) Serve(ctx context.Context, r Request, send func(Response) error) {
	defer func() { _ = send(Response{ID: r.ID, End: true}) }()
	fail := func(status int, msg string) {
		b, _ := json.Marshal(map[string]any{"error": map[string]string{"message": msg, "type": "gateway_error"}})
		_ = send(Response{ID: r.ID, Code: status, Content: "application/json", Chunk: b})
	}
	if p.Requests.Add(1) > 256 {
		fail(429, "task request budget exceeded")
		return
	}
	c, err := Effective(p.Provider, p.Key, p.Model)
	if err != nil {
		fail(403, err.Error())
		return
	}
	pl, err := p.route(c, r)
	if err != nil {
		fail(403, err.Error())
		return
	}
	method := "GET"
	if pl.body != nil {
		method = "POST"
	}
	req, err := http.NewRequestWithContext(ctx, method, pl.target, bytes.NewReader(pl.body))
	if err != nil {
		fail(400, "invalid request")
		return
	}
	if pl.body != nil {
		c.Authorize(req)
		req.Header.Set("Content-Type", "application/json")
		if pl.protocol == provider.ProtocolMessages {
			req.Header.Set("anthropic-version", provider.AnthropicVersion)
		}
	} else if strings.HasPrefix(r.Path, "/simple/") {
		req.Header.Set("Accept", "text/html")
	}
	resp, err := client.Do(req)
	if err != nil {
		fail(502, "upstream unavailable or timed out")
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		fail(502, "redirect blocked")
		return
	}
	if resp.StatusCode >= 400 {
		// The upstream body may quote the request or the credential. It is
		// dropped and only the status is reported.
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		fail(resp.StatusCode, fmt.Sprintf("upstream request failed (HTTP %d)", resp.StatusCode))
		return
	}
	typ := resp.Header.Get("Content-Type")
	// The billing metadata of the call is read from the response while it
	// travels to the task. The observer never changes the bytes it reads.
	var body io.Reader = resp.Body
	if pl.body != nil {
		observer := provider.NewBillingObserver(pl.protocol)
		body = io.TeeReader(resp.Body, observer)
		defer func() { p.record(pl.call, observer.Result()) }()
	}
	if pl.bridge {
		// The Codex client only reads a Responses event stream.
		typ = "text/event-stream"
	}
	// The bounded reader keeps the number of bytes the task may receive. The
	// same reader finishes the upstream body when the task stopped reading, so
	// the observer still sees the metadata at the end of the stream.
	reader := io.LimitReader(body, responseCap)
	if send(Response{ID: r.ID, Code: resp.StatusCode, Content: typ}) != nil {
		// The task stopped reading. The upstream body is read to its end, so
		// the cost the provider reports at the tail is not lost.
		drain(reader)
		return
	}
	if pl.bridge {
		p.bridgeStream(reader, c.Model, r.ID, send)
		return
	}
	if pl.body == nil && (strings.Contains(typ, "html") || strings.Contains(typ, "json")) {
		b, err := io.ReadAll(reader)
		if err != nil {
			drain(reader)
			return
		}
		b = bytes.ReplaceAll(b, []byte("https://files.pythonhosted.org/"), []byte("http://127.0.0.1:8787/"))
		b = bytes.ReplaceAll(b, []byte("https://registry.npmjs.org/"), []byte("http://127.0.0.1:8787/npm/"))
		reader = bytes.NewReader(b)
	}
	buf := make([]byte, 32768)
	for {
		n, err := reader.Read(buf)
		if n > 0 && send(Response{ID: r.ID, Chunk: buf[:n]}) != nil {
			// The task stopped reading. The rest of the upstream body is still
			// read, so the cost at the tail of the stream is not lost.
			drain(reader)
			return
		}
		if err != nil {
			return
		}
	}
}

// bridgeStream converts a chat destination stream into the Responses event
// stream the Codex client expects. The conversion runs beside the transfer,
// so the client starts receiving events while the upstream is still writing.
// record keeps the billing metadata of one upstream model call. A call
// without a reported cost is kept as unknown.
func (p *Proxy) record(call int, billing provider.Billing) {
	if call <= 0 {
		return
	}
	billing.Call = call
	p.mu.Lock()
	p.records = append(p.records, billing)
	p.mu.Unlock()
	if p.OnBilling != nil {
		p.OnBilling(billing)
	}
}

// Billing returns the billing metadata of the upstream model calls of this
// task in call order.
func (p *Proxy) Billing() []provider.Billing {
	p.mu.Lock()
	defer p.mu.Unlock()
	records := make([]provider.Billing, len(p.records))
	copy(records, p.records)
	sort.SliceStable(records, func(i, j int) bool { return records[i].Call < records[j].Call })
	return records
}

// bridgeStream converts a chat destination stream into the Responses event
// stream the Codex client expects. The conversion runs beside the transfer,
// so the client starts receiving events while the upstream is still writing.
//
// The translator owns the upstream body. It reads the rest of the body after
// the transfer stopped, so the cost the provider reports at the tail of the
// stream is observed, and it ends before the call returns, so it never
// outlives the request.
func (p *Proxy) bridgeStream(body io.Reader, model string, id int, send func(Response) error) {
	pr, pw := io.Pipe()
	done := make(chan struct{})
	go func() {
		defer close(done)
		err := chatbridge.Translate(body, pw, model)
		_ = pw.CloseWithError(err)
		// The task may have stopped reading. The rest of the upstream body is
		// read here, so the observer sees the metadata at the end of the stream.
		drain(body)
	}()
	buf := make([]byte, 32768)
	for {
		n, err := pr.Read(buf)
		if n > 0 && send(Response{ID: id, Chunk: buf[:n]}) != nil {
			break
		}
		if err != nil {
			break
		}
	}
	// Closing the pipe ends the translator and the upstream body is finished
	// before the billing record of the call is written.
	_ = pr.Close()
	<-done
}
func (p *Proxy) Summary() string {
	return fmt.Sprintf("%d model calls · %d gateway requests", p.Calls.Load(), p.Requests.Load())
}
