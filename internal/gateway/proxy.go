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
	"strings"
	"sync/atomic"
	"time"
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
type Proxy struct {
	Key, Engine, Model string
	Requests, Calls    atomic.Int32
}

var client = &http.Client{Timeout: 150 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
var pkgPath = regexp.MustCompile(`^/[a-zA-Z0-9_@.+%/-]+$`)

func (p *Proxy) route(r Request) (string, []byte, error) {
	fail := errors.New("destination not permitted")
	path, _, _ := strings.Cut(r.Path, "?")
	if p.Engine == "claude" && path == "/v1/messages" || p.Engine == "codex" && path == "/v1/responses" {
		if p.Calls.Add(1) > 24 {
			return "", nil, errors.New("per-task model request limit reached")
		}
		var m map[string]json.RawMessage
		if len(r.Data) > 8<<20 || json.Unmarshal(r.Data, &m) != nil || m == nil {
			return "", nil, fail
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
				return "", nil, fail
			}
			keep := make([]json.RawMessage, 0, len(list))
			for _, tool := range list {
				var decl struct{ Type string }
				if json.Unmarshal(tool, &decl) != nil {
					return "", nil, fail
				}
				switch decl.Type {
				case "", "function", "custom", "namespace":
					keep = append(keep, tool)
				}
			}
			m["tools"], _ = json.Marshal(keep)
		}
		m["model"], _ = json.Marshal(p.Model)
		if p.Engine == "claude" {
			var tokens int
			if json.Unmarshal(m["max_tokens"], &tokens) != nil || tokens > 8192 || tokens <= 0 {
				m["max_tokens"] = json.RawMessage("8192")
			}
		} else {
			m["store"] = json.RawMessage("false")
			m["max_output_tokens"] = json.RawMessage("8192")
		}
		data, err := json.Marshal(m)
		return "https://openrouter.ai/api" + path, data, err
	}
	decoded, err := url.PathUnescape(path)
	if err != nil || len(r.Data) > 0 || len(path) > 1024 || !pkgPath.MatchString(decoded) || strings.Contains(decoded, "..") || strings.Contains(decoded, "//") {
		return "", nil, fail
	}
	switch {
	case strings.HasPrefix(path, "/simple/"):
		return "https://pypi.org" + path, nil, nil
	case strings.HasPrefix(path, "/packages/"):
		return "https://files.pythonhosted.org" + path, nil, nil
	case strings.HasPrefix(path, "/npm/"):
		return "https://registry.npmjs.org" + path[4:], nil, nil
	}
	return "", nil, fail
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
	dest, body, err := p.route(r)
	if err != nil {
		fail(403, err.Error())
		return
	}
	method := "GET"
	if body != nil {
		method = "POST"
	}
	req, err := http.NewRequestWithContext(ctx, method, dest, bytes.NewReader(body))
	if err != nil {
		fail(400, "invalid request")
		return
	}
	if body != nil {
		req.Header.Set("Authorization", "Bearer "+p.Key)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Title", "Lite Cowork")
		if p.Engine == "claude" {
			req.Header.Set("anthropic-version", "2023-06-01")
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
	typ := resp.Header.Get("Content-Type")
	if send(Response{ID: r.ID, Code: resp.StatusCode, Content: typ}) != nil {
		return
	}
	reader := io.LimitReader(resp.Body, 64<<20)
	if body == nil && (strings.Contains(typ, "html") || strings.Contains(typ, "json")) {
		b, err := io.ReadAll(reader)
		if err != nil {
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
			return
		}
		if err != nil {
			return
		}
	}
}
func (p *Proxy) Summary() string {
	return fmt.Sprintf("%d model calls · %d gateway requests", p.Calls.Load(), p.Requests.Load())
}
