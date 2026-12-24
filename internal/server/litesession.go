package server

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"lile/internal/miniapp"
	"lile/internal/pairing"
)

type liteSession struct {
	manifest                     miniapp.Manifest
	id, key, token, host, window string
	owner                        *App
	embedded                     bool
	workspace                    string
	packageDigest                [32]byte
	storageMu                    sync.Mutex
	storageReads                 map[string]string
	mcpReadArticles              map[string]struct{}
	server                       *http.Server
}

func (s *liteSession) rememberMCPArticleRead(articleID string) {
	if articleID == "" {
		return
	}
	s.storageMu.Lock()
	if s.mcpReadArticles == nil {
		s.mcpReadArticles = make(map[string]struct{})
	}
	s.mcpReadArticles[articleID] = struct{}{}
	s.storageMu.Unlock()
}

func (s *liteSession) hasMCPArticleRead(articleID string) bool {
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	_, ok := s.mcpReadArticles[articleID]
	return articleID != "" && ok
}

func (s *liteSession) consumeMCPArticleRead(articleID string) {
	s.storageMu.Lock()
	delete(s.mcpReadArticles, articleID)
	s.storageMu.Unlock()
}

func (s *liteSession) live() bool {
	v, ok := s.owner.sessions.Load(s.key)
	return ok && v == s
}
func (a *App) stopSession(s *liteSession) {
	if !a.sessions.CompareAndDelete(s.key, s) {
		return
	}
	s.server.Close()
}
func (a *App) stopSessions(id string) {
	a.sessions.Range(func(_, v any) bool {
		s := v.(*liteSession)
		if id == "" || s.id == id {
			a.stopSession(s)
		}
		return true
	})
}
func (a *App) sessionOK(r *http.Request, id string) bool {
	v, ok := a.sessions.Load(r.Header.Get("X-LiteApp-Session"))
	if !ok {
		return false
	}
	s := v.(*liteSession)
	return s.id == id && s.live()
}
func (a *App) runtimeHTTP(w http.ResponseWriter, r *http.Request) error {
	w.Header().Set("Cache-Control", "no-store")
	if !pairing.IsLocal(r) || r.Method != "POST" {
		http.NotFound(w, r)
		return nil
	}
	switch r.URL.Path {
	case "/api/liteapp/claim":
		window := rand.Text()
		launch, ok := a.appLaunches.LoadAndDelete(r.Header.Get("X-LiteApp-Launch"))
		if !ok {
			return errors.New("open Lite Apps from Lite Cowork")
		}
		if a.debugMCPTestInstallFixture {
			a.debugMCPManagerClaims.Add(1)
		}
		target := launch.(string)
		devWorkspace := ""
		if value, found := a.devMCPLaunches.LoadAndDelete(r.Header.Get("X-LiteApp-Launch")); found {
			devWorkspace, _ = value.(string)
		}
		standalone := strings.HasPrefix(target, "standalone:")
		if standalone {
			target = strings.TrimPrefix(target, "standalone:")
		}
		windowTarget := target
		if standalone {
			windowTarget = "standalone:" + target
		}
		a.windows.Store(window, windowTarget)
		time.AfterFunc(12*time.Hour, func() { a.windows.Delete(window) })
		devWindowID := ""
		if devWorkspace != "" {
			devWindowID = rand.Text()
			a.devMCPWindows.Store(devWindowID, devMCPWindow{workspace: devWorkspace, internal: window, expires: time.Now().Add(12 * time.Hour)})
			time.AfterFunc(12*time.Hour, func() { a.devMCPWindows.Delete(devWindowID) })
		}
		if strings.HasPrefix(target, "file:") {
			name := strings.TrimPrefix(target, "file:")
			data, err := os.ReadFile(name)
			if err != nil {
				return errors.New("package unavailable")
			}
			m, files, err := miniapp.Verify(data)
			if err != nil {
				return err
			}
			a.windows.Store(window, m.ID)
			key := rand.Text()
			a.pendingPackages.Store(window+":"+key, data)
			time.AfterFunc(5*time.Minute, func() { a.pendingPackages.Delete(window + ":" + key) })
			respond(w, object{"preview": previewManifest(m, files), "pending": key, "window": window, "devWindowId": devWindowID, "devWorkspace": devWorkspace}, nil)
			return nil
		}
		respond(w, object{"appId": target, "standalone": standalone, "window": window, "devWindowId": devWindowID, "devWorkspace": devWorkspace}, nil)
		return nil
	case "/api/liteapp/library":
		// Only the local manager parent holds the window token. Switching to
		// the library ends that window's app sessions without affecting other windows.
		old := r.Header.Get("X-LiteApp-Window")
		a.miniappsMu.Lock()
		defer a.miniappsMu.Unlock()
		if _, ok := a.windows.LoadAndDelete(old); !ok {
			http.Error(w, "launch required", http.StatusForbidden)
			return nil
		}
		a.sessions.Range(func(_, v any) bool {
			session := v.(*liteSession)
			if session.window == old {
				a.stopSession(session)
			}
			return true
		})
		a.pendingPackages.Range(func(key, _ any) bool {
			if strings.HasPrefix(key.(string), old+":") {
				a.pendingPackages.Delete(key)
			}
			return true
		})
		window := rand.Text()
		a.windows.Store(window, "")
		a.devMCPWindows.Range(func(key, value any) bool {
			entry, ok := value.(devMCPWindow)
			if ok && entry.internal == old {
				entry.internal = window
				a.devMCPWindows.Store(key, entry)
			}
			return true
		})
		time.AfterFunc(12*time.Hour, func() { a.windows.Delete(window) })
		respond(w, object{"window": window}, nil)
		return nil
	case "/api/liteapp/install":
		a.miniappsMu.Lock()
		defer a.miniappsMu.Unlock()
		if _, ok := a.windows.Load(r.Header.Get("X-LiteApp-Window")); !ok {
			http.Error(w, "launch required", http.StatusForbidden)
			return nil
		}
		value, ok := a.pendingPackages.LoadAndDelete(r.Header.Get("X-LiteApp-Window") + ":" + r.Header.Get("X-LiteApp-Pending"))
		if !ok {
			return errors.New("package expired")
		}
		m, e := a.installPackage(value.([]byte))
		respond(w, m, e)
		return nil
	case "/api/liteapp/close", "/api/liteapp/check":
		v, ok := a.sessions.Load(r.Header.Get("X-LiteApp-Session"))
		if !ok {
			http.NotFound(w, r)
			return nil
		}
		s := v.(*liteSession)
		if r.URL.Path == "/api/liteapp/close" {
			a.stopSession(s)
		} else if !s.live() {
			a.stopSession(s)
			return errors.New("session ended")
		}
		w.WriteHeader(204)
		return nil
	case "/api/liteapp/open":
		if _, ok := a.windows.Load(r.Header.Get("X-LiteApp-Window")); !ok {
			http.Error(w, "launch required", 403)
			return nil
		}
	default:
		http.NotFound(w, r)
		return nil
	}
	var req struct {
		ID string `json:"id"`
	}
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&req) != nil || !validMiniappID(req.ID) {
		return errors.New("invalid app")
	}
	a.miniappsMu.Lock()
	defer a.miniappsMu.Unlock()
	path := filepath.Join(a.miniappRoot(req.ID), "package.liteapp")
	info, e := os.Lstat(path)
	if e != nil || !info.Mode().IsRegular() || info.Size() > miniapp.MaxArchiveSize {
		return errors.New("reinstall signed package")
	}
	data, e := os.ReadFile(path)
	if e != nil {
		return errors.New("cannot read package")
	}
	m, files, e := miniapp.Verify(data)
	if e != nil || m.ID != req.ID || len(files["dist/index.html"]) == 0 {
		return errors.New("invalid signed package")
	}
	window := r.Header.Get("X-LiteApp-Window")
	scope, ok := a.windows.Load(window)
	standalone := false
	if scoped, valid := scope.(string); valid && strings.HasPrefix(scoped, "standalone:") {
		standalone = true
		scope = strings.TrimPrefix(scoped, "standalone:")
	}
	if !ok || (scope != "" && scope != m.ID) {
		return errors.New("open this app from Core")
	}
	l, e := net.Listen("tcp4", "127.0.0.1:0")
	if e != nil {

		return e
	}
	s := &liteSession{window: window, manifest: m, id: m.ID, owner: a, key: rand.Text(), token: rand.Text(), host: l.Addr().String(), embedded: !standalone, workspace: a.dir, packageDigest: sha256.Sum256(data)}
	prefix := "/lite/" + m.ID + "/"
	cookie := "lite_" + s.key
	parent := "http://" + r.Host
	s.server = &http.Server{ReadHeaderTimeout: 5 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, e := r.Cookie(cookie)
		if e != nil || c.Value != s.token || r.Host != s.host || !pairing.IsLocal(r) || !strings.HasPrefix(r.URL.Path, prefix) || !safeMiniappPath(r.URL.Path) || (r.Method != "GET" && r.Method != "HEAD") || !s.live() {
			http.NotFound(w, r)
			return
		}
		name := strings.TrimPrefix(r.URL.Path, prefix)
		if name == "" {
			name = "index.html"
		}
		b, ok := files["dist/"+name]
		if !ok || strings.HasSuffix(strings.ToLower(name), ".map") {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob:; connect-src 'self'; frame-ancestors "+parent+"; object-src 'none'; base-uri 'none'; form-action 'none'")
		http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(b))
	})}
	a.sessions.Store(s.key, s)
	go s.server.Serve(l)
	time.AfterFunc(12*time.Hour, func() { a.stopSession(s) })
	http.SetCookie(w, &http.Cookie{Name: cookie, Value: s.token, Path: prefix, HttpOnly: true, SameSite: http.SameSiteStrictMode})
	respond(w, object{"session": s.key, "url": "http://" + s.host + prefix, "app": m}, nil)
	return nil
}
