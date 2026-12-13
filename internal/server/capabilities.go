package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"lile/internal/pairing"
	"lile/internal/vault"
)

const (
	maxCapabilityBody = 8 << 20
	maxCapabilityText = 4 << 20
)

type capabilityRequest struct {
	Method string          `json:"method"`
	Key    string          `json:"key,omitempty"`
	Value  json.RawMessage `json:"value,omitempty"`
	URL    string          `json:"url,omitempty"`
	Prompt string          `json:"prompt,omitempty"`
}

func (a *App) capabilityHTTP(w http.ResponseWriter, r *http.Request, id string) {
	writeFailure := func(status int) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(object{"error": "capability request failed"})
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST")
		writeFailure(http.StatusMethodNotAllowed)
		return
	}
	if !pairing.IsLocal(r) {
		writeFailure(http.StatusForbidden)
		return
	}
	if !validMiniappID(id) {
		writeFailure(http.StatusNotFound)
		return
	}
	a.miniappsMu.Lock()
	m, err := readInstalledManifest(a.miniappRoot(id))
	a.miniappsMu.Unlock()
	if err != nil || m.ID != id {
		writeFailure(http.StatusNotFound)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxCapabilityBody+(64<<10))
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	var req capabilityRequest
	if dec.Decode(&req) != nil || dec.Decode(new(any)) != io.EOF || req.Method == "" {
		writeFailure(http.StatusBadRequest)
		return
	}
	allowed := func(permission string) bool {
		for _, p := range m.Permissions {
			if p == permission {
				return true
			}
		}
		return false
	}
	var value any
	switch req.Method {
	case "storage.get":
		if !allowed("storage") || !validStorageKey(req.Key) {
			writeFailure(http.StatusForbidden)
			return
		}
		if _, err = a.db.Exec(`CREATE TABLE IF NOT EXISTS miniapp_storage(app_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(app_id,key))`); err != nil {
			writeFailure(http.StatusInternalServerError)
			return
		}
		var raw string
		err = a.db.QueryRow("SELECT value FROM miniapp_storage WHERE app_id=? AND key=?", id, req.Key).Scan(&raw)
		if errors.Is(err, sql.ErrNoRows) {
			value = nil
		} else if err != nil || json.Unmarshal([]byte(raw), &value) != nil {
			writeFailure(http.StatusInternalServerError)
			return
		}
	case "storage.set":
		if !allowed("storage") || !validStorageKey(req.Key) || len(req.Value) == 0 || len(req.Value) > maxCapabilityBody || !json.Valid(req.Value) {
			writeFailure(http.StatusForbidden)
			return
		}
		if _, err = a.db.Exec(`CREATE TABLE IF NOT EXISTS miniapp_storage(app_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(app_id,key))`); err == nil {
			_, err = a.db.Exec("INSERT INTO miniapp_storage(app_id,key,value) VALUES(?,?,?) ON CONFLICT(app_id,key) DO UPDATE SET value=excluded.value", id, req.Key, string(req.Value))
		}
		if err != nil {
			writeFailure(http.StatusInternalServerError)
			return
		}
		value = true
	case "request":
		if !allowed("request") {
			writeFailure(http.StatusForbidden)
			return
		}
		value, err = miniappRequest(r.Context(), req.URL, m.AllowedHosts)
		if err != nil {
			writeFailure(http.StatusBadGateway)
			return
		}
	case "ai.generate":
		if !allowed("ai") {
			writeFailure(http.StatusForbidden)
			return
		}
		value, err = miniappGenerate(r.Context(), a.dir, req.Prompt)
		if err != nil {
			writeFailure(http.StatusBadGateway)
			return
		}
	default:
		writeFailure(http.StatusForbidden)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(object{"value": value})
}

func validStorageKey(key string) bool {
	return key != "" && len(key) <= 1024 && strings.TrimSpace(key) == key
}

func miniappRequest(ctx context.Context, rawURL string, hosts []string) (string, error) {
	if len(rawURL) > 4096 || len(hosts) == 0 {
		return "", errors.New("denied")
	}
	current, err := url.Parse(rawURL)
	if err != nil {
		return "", errors.New("denied")
	}
	for redirects := 0; redirects <= 3; redirects++ {
		if !validCapabilityURL(current, hosts) {
			return "", errors.New("denied")
		}
		host := strings.ToLower(current.Hostname())
		ips, err := resolvePublic(ctx, host)
		if err != nil {
			return "", errors.New("denied")
		}
		transport := &http.Transport{TLSHandshakeTimeout: 4 * time.Second, ResponseHeaderTimeout: 5 * time.Second, DisableKeepAlives: true,
			DialContext: func(c context.Context, network, _ string) (net.Conn, error) {
				d := net.Dialer{Timeout: 4 * time.Second}
				var last error
				for _, ip := range ips {
					conn, e := d.DialContext(c, "tcp", net.JoinHostPort(ip.String(), "443"))
					if e == nil {
						return conn, nil
					}
					last = e
				}
				return nil, last
			},
		}
		client := &http.Client{Transport: transport, Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, current.String(), nil)
		resp, err := client.Do(req)
		transport.CloseIdleConnections()
		if err != nil {
			return "", errors.New("denied")
		}
		if resp.StatusCode >= 300 && resp.StatusCode < 400 {
			loc, e := resp.Location()
			resp.Body.Close()
			if e != nil || redirects == 3 {
				return "", errors.New("denied")
			}
			current = current.ResolveReference(loc)
			continue
		}
		defer resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 || !textContentType(resp.Header.Get("Content-Type")) {
			return "", errors.New("denied")
		}
		b, err := io.ReadAll(io.LimitReader(resp.Body, maxCapabilityText+1))
		if err != nil || len(b) > maxCapabilityText || !utf8.Valid(b) {
			return "", errors.New("denied")
		}
		return string(b), nil
	}
	return "", errors.New("denied")
}

func isAllowedHost(host string, allowed []string) bool {
	for _, h := range allowed {
		if host == h {
			return true
		}
	}
	return false
}

func validCapabilityURL(u *url.URL, hosts []string) bool {
	if u == nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || (u.Port() != "" && u.Port() != "443") {
		return false
	}
	return isAllowedHost(strings.ToLower(u.Hostname()), hosts)
}

func resolvePublic(ctx context.Context, host string) ([]net.IP, error) {
	ips, err := net.DefaultResolver.LookupIP(ctx, "ip", host)
	if err != nil || len(ips) == 0 {
		return nil, errors.New("denied")
	}
	for _, ip := range ips {
		if ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsUnspecified() || ip.IsMulticast() {
			return nil, errors.New("denied")
		}
	}
	return ips, nil
}

func textContentType(value string) bool {
	t, _, _ := strings.Cut(strings.ToLower(value), ";")
	t = strings.TrimSpace(t)
	return strings.HasPrefix(t, "text/") || t == "application/json" || t == "application/xml" ||
		t == "application/rss+xml" || t == "application/atom+xml" || t == "application/xhtml+xml"
}

func miniappGenerate(ctx context.Context, dir, prompt string) (string, error) {
	if strings.TrimSpace(prompt) == "" || len(prompt) > 64000 {
		return "", errors.New("denied")
	}
	key, err := vault.Load(dir)
	if err != nil {
		return "", errors.New("denied")
	}
	body, _ := json.Marshal(object{"model": Model, "max_tokens": 4096, "messages": []object{{"role": "user", "content": prompt}}})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://openrouter.ai/api/v1/chat/completions", bytes.NewReader(body))
	if err != nil {
		return "", errors.New("denied")
	}
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Content-Type", "application/json")
	// Generation is non-streaming. Allow a complete draft before the SDK times out.
	client := &http.Client{Transport: &http.Transport{Proxy: nil, TLSHandshakeTimeout: 5 * time.Second}, Timeout: 120 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return "", errors.New("denied")
	}
	defer resp.Body.Close()
	var result struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil || resp.StatusCode < 200 || resp.StatusCode >= 300 || json.Unmarshal(b, &result) != nil || len(result.Choices) == 0 || len(result.Choices[0].Message.Content) > maxCapabilityText {
		return "", fmt.Errorf("denied")
	}
	return result.Choices[0].Message.Content, nil
}
