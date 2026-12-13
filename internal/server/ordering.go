package server

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"lile/internal/pairing"
	"lile/internal/vault"
)

// The optional ordering process runs on loopback. Only the authenticated Go
// endpoint knows its bearer. The child never receives the provider credential.
type orderingHost struct {
	runtime orderingRuntime
	mu      sync.Mutex
	proxy   *httputil.ReverseProxy
	gateway *http.Server
	input   io.WriteCloser
	done    chan struct{}
	process *os.Process
}

func resources(name string) string {
	exe, _ := os.Executable()
	return filepath.Join(filepath.Dir(exe), name)
}
func (o *orderingHost) close() {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.stop()
}
func (o *orderingHost) stop() {
	if o.gateway != nil {
		_ = o.gateway.Close()
		o.gateway = nil
	}
	if o.input != nil {
		_ = o.input.Close()
		o.input = nil
	}
	if o.done != nil {
		select {
		case <-o.done:
		case <-time.After(3 * time.Second):
			if o.process != nil {
				_ = o.process.Kill()
				<-o.done
			}
		}
		o.done = nil
	}
	o.process = nil
	o.proxy = nil
}

func (a *App) orderingHTTP(w http.ResponseWriter, r *http.Request) error {
	if !pairing.IsLocal(r) {
		http.Error(w, "local access required", http.StatusForbidden)
		return nil
	}
	a.miniappsMu.Lock()
	root := a.miniappRoot("ordering")
	manifest, err := readInstalledManifest(root)
	if err != nil || manifest.ID != "ordering" || legacyOrdering.MatchString(manifest.Version) {
		a.miniappsMu.Unlock()
		http.NotFound(w, r)
		return nil
	}
	proxy, err := a.ordering.start(r.Context(), a.dir, root)
	a.miniappsMu.Unlock()
	if err != nil {
		return err
	}
	proxy.ServeHTTP(w, r)
	return nil
}
func (o *orderingHost) start(ctx context.Context, dataDir, root string) (*httputil.ReverseProxy, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.proxy != nil {
		select {
		case <-o.done:
			o.stop()
		default:
			return o.proxy, nil
		}
	}
	if _, err := os.Stat(filepath.Join(root, "service.mjs")); err != nil {
		return nil, errors.New("Ordering is not installed")
	}
	node, err := o.runtime.resolve(root)
	if err != nil {
		return nil, err
	}
	worker := filepath.Join(resources("runtime"), "lile-worker.exe")
	if st, err := os.Stat(worker); err != nil || !st.Mode().IsRegular() {
		return nil, errors.New("the bundled Lite Cowork worker is missing")
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	secret := make([]byte, 32)
	if _, err = rand.Read(secret); err != nil {
		listener.Close()
		return nil, err
	}
	token := hex.EncodeToString(secret)
	o.gateway = &http.Server{Handler: orderingGateway(dataDir, token), ReadHeaderTimeout: 8 * time.Second, IdleTimeout: 30 * time.Second}
	go o.gateway.Serve(listener)
	success := false
	defer func() {
		if !success {
			o.stop()
		}
	}()
	cmd := exec.Command(node, "--no-warnings", "service.mjs")
	cmd.Dir = root
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	workersDir := filepath.Join(root, "workers")
	cmd.Env = []string{"PORT=0", "NODE_ENV=production", "CELLAR_DESKTOP=1", "CELLAR_DATA_DIR=" + filepath.Join(dataDir, "ordering"),
		"LILE_ORDERING_TOKEN=" + token, "LILE_ORDERING_GATEWAY=http://" + listener.Addr().String(),
		"CELLAR_OCR_WORKER=" + filepath.Join(workersDir, "ocr.py"), "CELLAR_FORECAST_WORKER=" + filepath.Join(workersDir, "forecast.py"),
		"CELLAR_OCR_MODELS=" + workersDir, "CELLAR_FORECAST_PYTHON=" + worker, "CELLAR_OCR_PYTHON=" + worker,
		"LILE_ORDERING_WORKERS_DIR=" + workersDir}
	for _, name := range []string{"SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "ProgramFiles", "PATH"} {
		cmd.Env = append(cmd.Env, name+"="+os.Getenv(name))
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	o.input, err = cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		return nil, err
	}
	o.process = cmd.Process
	ready := make(chan int, 1)
	done := make(chan struct{})
	o.done = done
	go func() {
		defer close(done)
		reader := bufio.NewScanner(out)
		for reader.Scan() {
			if s, ok := strings.CutPrefix(reader.Text(), "READY "); ok {
				port, _ := strconv.Atoi(s)
				select {
				case ready <- port:
				default:
				}
			}
		}
		_ = cmd.Wait()
	}()
	var port int
	select {
	case port = <-ready:
	case <-done:
		return nil, errors.New("ordering service failed to start")
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-time.After(30 * time.Second):
		_ = cmd.Process.Kill()
		return nil, errors.New("ordering service timed out")
	}
	if port < 1 || port > 65535 {
		return nil, errors.New("invalid ordering port")
	}
	target := &url.URL{Scheme: "http", Host: "127.0.0.1:" + strconv.Itoa(port)}
	o.proxy = &httputil.ReverseProxy{Rewrite: func(p *httputil.ProxyRequest) {
		p.SetURL(target)
		p.Out.URL.Path = "/api/" + strings.TrimPrefix(p.In.URL.Path, "/api/ordering/")
		p.Out.URL.RawPath = ""
		p.Out.Header.Del("Cookie")
		p.Out.Header.Set("Authorization", "Bearer "+token)
	}}
	success = true
	return o.proxy, nil
}

// The ordering service supplies only structured messages from permission-checked
// snapshots. Neither URLs nor provider keys are ever taken from its payload.
func orderingGateway(dir, token string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.Header.Get("Authorization") != "Bearer "+token || r.Header.Get("Origin") != "" {
			http.Error(w, "forbidden", 403)
			return
		}
		key, err := vault.Load(dir)
		if err != nil {
			http.Error(w, "Import your encrypted key first", 401)
			return
		}
		if r.URL.Path == "/verify" {
			if check(key) != nil {
				http.Error(w, "Preset check failed", 502)
				return
			}
			w.WriteHeader(204)
			return
		}
		if r.URL.Path != "/chat" {
			http.NotFound(w, r)
			return
		}
		var input map[string]json.RawMessage
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<20)).Decode(&input) != nil || input["messages"] == nil {
			http.Error(w, "invalid analysis", 400)
			return
		}
		body := object{"model": Model, "max_tokens": 8192}
		for _, k := range []string{"messages", "tools", "tool_choice", "response_format", "temperature", "parallel_tool_calls"} {
			if v, ok := input[k]; ok {
				body[k] = v
			}
		}
		data, _ := json.Marshal(body)
		req, _ := http.NewRequestWithContext(r.Context(), "POST", "https://openrouter.ai/api/v1/chat/completions", bytes.NewReader(data))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+key)
		req.Header.Set("X-Title", "Lite Cowork")
		client := &http.Client{Timeout: 120 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		resp, err := client.Do(req)
		if err != nil {
			http.Error(w, "provider unavailable", 502)
			return
		}
		defer resp.Body.Close()
		if resp.StatusCode != 200 {
			http.Error(w, "analysis failed", resp.StatusCode)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.Copy(w, io.LimitReader(resp.Body, 2000001))
	})
}

const nodeHash = "ba4e6d110e8c1592a1ecd390f6b05f3da124b13871a5be62b341a07a853c6c32"
const nodeLicenseHash = "ed34dd8e3f0a78dbaf00d0444ce8e285b015b765379c2e17880455f70370f8e9"

type orderingRuntime struct {
	legacyDir, nodeSHA, licenseSHA string
}

// A package with a runtime directory must stand on its own. Never fall
// through from a damaged package to another executable or the user's PATH.
func (rt orderingRuntime) resolve(root string) (string, error) {
	dir := filepath.Join(root, "runtime")
	if _, err := os.Lstat(dir); errors.Is(err, os.ErrNotExist) {
		dir = rt.legacyDir
	}
	info, err := os.Lstat(dir)
	node := filepath.Join(dir, "node.exe")
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 ||
		!verifiedRuntime(filepath.Join(dir, "NODE-LICENSE.txt"), rt.licenseSHA) ||
		!verifiedRuntime(node, rt.nodeSHA) {
		return "", errors.New("Ordering runtime is missing or invalid. Install the full signed Ordering.lileapp package")
	}
	return node, nil
}

func verifiedRuntime(path, expectedHash string) bool {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	h := sha256.New()
	_, copyErr := io.Copy(h, f)
	closeErr := f.Close()
	return copyErr == nil && closeErr == nil && hex.EncodeToString(h.Sum(nil)) == expectedHash
}
