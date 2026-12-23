// Package pairing implements local bootstrap and persistent browser sessions
// for the Lite Cowork single-user Windows host.
package pairing

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	localTokenFile = "local.token"
	sessionFile    = "sessions.json"
	cookieName     = "lile_session"
	sessionAge     = 30 * 24 * time.Hour
	bootstrapAge   = 5 * time.Minute
	maxJSONBody    = 8 << 10
)

type session struct {
	ID        string    `json:"id"`
	Hash      string    `json:"hash"`
	CreatedAt time.Time `json:"createdAt"`
	LastSeen  time.Time `json:"lastSeenAt"`
}

type bootstrapToken struct {
	Hash      string
	ExpiresAt time.Time
}

// Manager owns the local CLI bearer, short-lived browser bootstrap tokens, and
// persistent browser sessions. dir must be private to the single-user host.
type Manager struct {
	dir   string
	port  int
	token string

	mu         sync.Mutex
	sessions   map[string]session
	bootstraps map[string]bootstrapToken
	matcher    CredentialMatcher
}

// New creates or loads the local CLI bearer and persistent browser sessions.
func New(dir string, port int) (*Manager, error) {
	if dir == "" || port < 1 || port > 65535 {
		return nil, errors.New("pairing: a state directory and valid port are required")
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, fmt.Errorf("pairing: create state directory: %w", err)
	}
	token, err := loadOrCreateToken(filepath.Join(dir, localTokenFile))
	if err != nil {
		return nil, err
	}
	m := &Manager{dir: dir, port: port, token: token, sessions: make(map[string]session), bootstraps: make(map[string]bootstrapToken)}
	if err := m.loadSessions(); err != nil {
		return nil, err
	}
	return m, nil
}

// Token returns the long-lived local CLI bearer. It must not be placed in a
// browser URL or given to browser JavaScript.
func (m *Manager) Token() string { return m.token }

// CredentialMatcher reports whether a submitted token is the credential of
// this workspace. The credential itself never leaves the matcher, so the
// browser never receives it and it is never written to a log.
type CredentialMatcher func(candidate string) bool

// UseWorkspaceCredential lets the workspace credential sign in to the local
// browser session. The matcher runs on every attempt, so a revoked, rotated
// or forgotten credential takes effect at once.
func (m *Manager) UseWorkspaceCredential(matcher CredentialMatcher) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.matcher = matcher
}

// Bootstrap creates a short-lived, one-use token for the local browser URL
// fragment. A host restart invalidates all unredeemed bootstrap tokens.
func (m *Manager) Bootstrap() string {
	value, err := randomSecret(32)
	if err != nil {
		return ""
	}
	h := hashSecret(value)
	now := time.Now()
	m.mu.Lock()
	for key, entry := range m.bootstraps {
		if !now.Before(entry.ExpiresAt) {
			delete(m.bootstraps, key)
		}
	}
	m.bootstraps[h] = bootstrapToken{Hash: h, ExpiresAt: now.Add(bootstrapAge)}
	m.mu.Unlock()
	return value
}

// IsLocal reports whether the peer and Host are directly loopback. Forwarded
// requests are never considered local, even if a local proxy connects to Lite Cowork.
func IsLocal(r *http.Request) bool {
	if r == nil || hasForwardingHeaders(r) {
		return false
	}
	remote, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil || !isLoopback(remote) {
		return false
	}
	return hostIsLoopback(r.Host)
}

// Wrap protects the local API, exposes CLI bootstrap and logout, and passes
// authenticated API requests through to next. Static GET and HEAD requests are
// public so a fresh PWA can load before the browser session exists.
func (m *Manager) Wrap(next http.Handler) http.Handler {
	if next == nil {
		next = http.NotFoundHandler()
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/") {
			m.handleAPI(w, r, next)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (m *Manager) handleAPI(w http.ResponseWriter, r *http.Request, next http.Handler) {
	if !m.directLocal(r) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	path := strings.TrimSuffix(r.URL.Path, "/")
	switch path {
	case "/api/bootstrap":
		if r.Method != http.MethodPost || !m.hasLocalBearer(r) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		// The request body carries nothing the host needs, but it has to
		// leave the socket before the answer is written. A client that
		// splits the headers and the body would otherwise see the
		// connection reset.
		if ok, tooLarge := consumeRequestBody(w, r, bootstrapBodyLimit); !ok {
			if tooLarge {
				http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
			} else {
				http.Error(w, "invalid request body", http.StatusBadRequest)
			}
			return
		}
		value := m.Bootstrap()
		if value == "" {
			http.Error(w, "internal error", http.StatusInternalServerError)
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"token": value})
		return
	case "/api/auth/local":
		if r.Method != http.MethodPost || !m.checkBrowserOrigin(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var req struct {
			Token string `json:"token"`
		}
		if !decodeJSON(w, r, &req) {
			return
		}
		// The one-use bootstrap token stays the first way in. The workspace
		// credential is a second way, and both end in the same session.
		if !m.consumeBootstrap(req.Token) && !m.matchesWorkspaceCredential(req.Token) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if !m.createSession(w) {
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
		return
	case "/api/auth/logout":
		if r.Method != http.MethodPost || !m.checkBrowserOrigin(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		sess, ok := m.authenticated(r)
		if !ok {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if err := m.revoke(sess.ID); err != nil {
			http.Error(w, "internal error", http.StatusInternalServerError)
			return
		}
		expireCookie(w)
		w.WriteHeader(http.StatusNoContent)
		return
	}

	// The long-lived CLI bearer is valid only for direct local requests. It is
	// never accepted as a browser bootstrap token.
	if m.hasLocalBearer(r) {
		next.ServeHTTP(w, r)
		return
	}
	if path == "/api/apps/package" {
		http.Error(w, "CLI required", http.StatusForbidden)
		return
	}
	if !m.checkBrowserOrigin(r) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	if _, ok := m.authenticated(r); !ok {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	next.ServeHTTP(w, r)
}

func (m *Manager) directLocal(r *http.Request) bool {
	return IsLocal(r) && localHostMatchesPort(r.Host, m.port)
}

func (m *Manager) hasLocalBearer(r *http.Request) bool {
	const prefix = "Bearer "
	value := r.Header.Get("Authorization")
	if !strings.HasPrefix(value, prefix) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(strings.TrimPrefix(value, prefix)), []byte(m.token)) == 1
}

func (m *Manager) checkBrowserOrigin(r *http.Request) bool {
	if !m.directLocal(r) {
		return false
	}
	origin := r.Header.Get("Origin")
	if origin == "" {
		return (r.Method == http.MethodGet || r.Method == http.MethodHead) && r.Header.Get("Sec-Fetch-Site") == "same-origin"
	}
	if hasForwardingHeaders(r) {
		return false
	}
	u, err := url.Parse(origin)
	if err != nil || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return false
	}
	return (u.Scheme == "http" || u.Scheme == "https") && strings.EqualFold(u.Host, r.Host)
}

func (m *Manager) consumeBootstrap(value string) bool {
	if value == "" {
		return false
	}
	h := hashSecret(value)
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now()
	for key, entry := range m.bootstraps {
		if !now.Before(entry.ExpiresAt) {
			delete(m.bootstraps, key)
		}
	}
	entry, ok := m.bootstraps[h]
	if !ok || subtle.ConstantTimeCompare([]byte(entry.Hash), []byte(h)) != 1 {
		return false
	}
	delete(m.bootstraps, h)
	return true
}

// matchesWorkspaceCredential reports whether the candidate is the credential
// of this workspace. The long-lived CLI bearer never opens a browser session,
// not even when the matcher would accept it.
func (m *Manager) matchesWorkspaceCredential(candidate string) bool {
	m.mu.Lock()
	matcher := m.matcher
	m.mu.Unlock()
	if matcher == nil {
		return false
	}
	candidate = strings.TrimSpace(candidate)
	if candidate == "" {
		return false
	}
	if subtle.ConstantTimeCompare([]byte(hashSecret(candidate)), []byte(hashSecret(m.token))) == 1 {
		return false
	}
	return matcher(candidate)
}

func (m *Manager) createSession(w http.ResponseWriter) bool {
	value, err := randomSecret(32)
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return false
	}
	id, err := randomSecret(12)
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return false
	}
	now := time.Now().UTC()
	s := session{ID: id, Hash: hashSecret(value), CreatedAt: now, LastSeen: now}
	m.mu.Lock()
	m.sessions[s.ID] = s
	err = m.saveSessionsLocked()
	if err != nil {
		delete(m.sessions, s.ID)
	}
	m.mu.Unlock()
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return false
	}
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: value, Path: "/", Expires: now.Add(sessionAge), MaxAge: int(sessionAge.Seconds()), HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode})
	return true
}

func (m *Manager) authenticated(r *http.Request) (session, bool) {
	c, err := r.Cookie(cookieName)
	if err != nil || c.Value == "" {
		return session{}, false
	}
	h := hashSecret(c.Value)
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, s := range m.sessions {
		if subtle.ConstantTimeCompare([]byte(s.Hash), []byte(h)) != 1 {
			continue
		}
		if time.Since(s.CreatedAt) > sessionAge {
			delete(m.sessions, id)
			_ = m.saveSessionsLocked()
			return session{}, false
		}
		s.LastSeen = time.Now().UTC()
		m.sessions[id] = s
		_ = m.saveSessionsLocked()
		return s, true
	}
	return session{}, false
}

func (m *Manager) revoke(id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.sessions, id)
	return m.saveSessionsLocked()
}

func (m *Manager) loadSessions() error {
	b, err := os.ReadFile(filepath.Join(m.dir, sessionFile))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("pairing: read sessions: %w", err)
	}
	var items []session
	if err := json.Unmarshal(b, &items); err != nil {
		return fmt.Errorf("pairing: parse sessions: %w", err)
	}
	now := time.Now()
	for _, s := range items {
		if s.ID == "" || s.Hash == "" || now.Sub(s.CreatedAt) > sessionAge {
			continue
		}
		m.sessions[s.ID] = s
	}
	return nil
}

func (m *Manager) saveSessionsLocked() error {
	items := make([]session, 0, len(m.sessions))
	for _, s := range m.sessions {
		items = append(items, s)
	}
	b, err := json.Marshal(items)
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(m.dir, ".sessions-*.tmp")
	if err != nil {
		return err
	}
	name := f.Name()
	defer os.Remove(name)
	if err = f.Chmod(0600); err == nil {
		_, err = f.Write(b)
	}
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(name, filepath.Join(m.dir, sessionFile))
}

func loadOrCreateToken(path string) (string, error) {
	b, err := os.ReadFile(path)
	if err == nil {
		t := strings.TrimSpace(string(b))
		if len(t) < 40 {
			return "", errors.New("pairing: local.token is invalid; remove it to regenerate")
		}
		return t, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("pairing: read local token: %w", err)
	}
	t, err := randomSecret(32)
	if err != nil {
		return "", err
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return "", fmt.Errorf("pairing: create local token: %w", err)
	}
	_, writeErr := io.WriteString(f, t+"\n")
	closeErr := f.Close()
	if writeErr != nil {
		return "", writeErr
	}
	if closeErr != nil {
		return "", closeErr
	}
	return t, nil
}

func randomSecret(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("pairing: secure random: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

func hashSecret(s string) string {
	sum := sha256.Sum256([]byte(s))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func hasForwardingHeaders(r *http.Request) bool {
	for _, k := range []string{"Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Real-Ip"} {
		if r.Header.Get(k) != "" {
			return true
		}
	}
	return false
}

func isLoopback(host string) bool {
	host = strings.Trim(strings.TrimSpace(host), "[]")
	return net.ParseIP(host) != nil && net.ParseIP(host).IsLoopback()
}

func hostIsLoopback(host string) bool {
	h, _, err := net.SplitHostPort(host)
	if err == nil {
		host = h
	}
	host = strings.Trim(strings.TrimSpace(host), "[]")
	return strings.EqualFold(host, "localhost") || isLoopback(host)
}

func localHostMatchesPort(host string, expected int) bool {
	h, port, err := net.SplitHostPort(host)
	if err != nil {
		return false
	}
	parsedPort, err := strconv.Atoi(port)
	return err == nil && parsedPort == expected && (strings.EqualFold(h, "localhost") || isLoopback(h))
}

func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	if r.Header.Get("Content-Type") != "application/json" && !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json;") {
		http.Error(w, "content type must be application/json", http.StatusUnsupportedMediaType)
		return false
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxJSONBody)
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(dst); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return false
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func expireCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: "", Path: "/", Expires: time.Unix(0, 0), MaxAge: -1, HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode})
}
