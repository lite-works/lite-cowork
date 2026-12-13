// Command lile hosts the private Windows workspace and provides a scriptable client.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"lile/internal/pairing"
	"lile/internal/sandbox"
	"lile/internal/server"
	"lile/internal/vault"
	"lile/web"
)

var version = "0.2.1"

type client struct{ url, token string }

func (c client) call(path string, input, result any) error {
	method := "GET"
	if input != nil {
		method = "POST"
	}
	body, err := json.Marshal(input)
	if err != nil {
		return err
	}
	req, err := http.NewRequest(method, c.url+"/api/"+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Content-Type", "application/json")
	h := http.Client{Timeout: 90 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	r, err := h.Do(req)
	if err != nil {
		return err
	}
	defer r.Body.Close()
	if r.StatusCode != 200 {
		var problem struct{ Error string }
		_ = json.NewDecoder(r.Body).Decode(&problem)
		if problem.Error != "" {
			return errors.New(problem.Error)
		}
		return fmt.Errorf("local host: %s", r.Status)
	}
	if result == nil {
		return nil
	}
	if dest, ok := result.(io.Writer); ok {
		_, err = io.Copy(dest, r.Body)
		return err
	}
	return json.NewDecoder(r.Body).Decode(result)
}
func dataDir() (string, error) {
	root := os.Getenv("LILE_DATA_DIR")
	if root == "" {
		p, err := os.UserCacheDir()
		if err != nil {
			return "", err
		}
		root = filepath.Join(p, "lile", "data")
	}
	return filepath.Abs(root)
}
func openWindow(c client) error {
	var bootstrap struct{ Token string }
	if err := c.call("bootstrap", map[string]string{}, &bootstrap); err != nil {
		return err
	}
	// The 0.2.0 offline shell intercepts root navigations, but excludes /api/.
	// Enter through a local, uncached document even on the first upgraded launch.
	target := c.url + "/api/desktop#local=" + bootstrap.Token
	if self, err := os.Executable(); err == nil {
		exe := filepath.Join(filepath.Dir(self), "browser", "lile-browser.exe")
		if _, err = os.Stat(exe); err == nil {
			cmd := exec.Command(exe, "--app", target)
			if cmd.Start() == nil {
				return nil
			}
		}
	}
	for _, dir := range []string{os.Getenv("ProgramFiles(x86)"), os.Getenv("PROGRAMFILES"), os.Getenv("LOCALAPPDATA")} {
		if dir == "" {
			continue
		}
		exe := filepath.Join(dir, "Microsoft", "Edge", "Application", "msedge.exe")
		if _, err := os.Stat(exe); err == nil {
			return exec.Command(exe, "--app="+target, "--no-first-run").Start()
		}
	}
	return exec.Command("rundll32.exe", "url.dll,FileProtocolHandler", target).Start()
}
func main() {
	// A CLI installed on this machine may have its own unrelated keys.
	for _, name := range []string{"OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"} {
		_ = os.Unsetenv(name)
	}
	if err := command(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
func command() error {
	args := os.Args[1:]
	if len(args) == 0 {
		args = []string{"serve", "--open"}
	}
	command := args[0]
	flags := flag.NewFlagSet(command, flag.ContinueOnError)
	defaultPort := 17841
	if portValue := os.Getenv("LILE_PORT"); portValue != "" {
		n, e := strconv.Atoi(portValue)
		if e != nil || n < 1 || n > 65535 {
			return errors.New("invalid LILE_PORT")
		}
		defaultPort = n
	}
	port := flags.Int("port", defaultPort, "local host port")
	launch := flags.Bool("open", false, "open the desktop window")
	folder := flags.String("workspace", ".", "workspace folder")
	engine := flags.String("engine", "claude", "claude or codex")
	skill := flags.String("skill", "", "skill name")
	prompt := flags.String("prompt", "", "request")
	id := flags.String("id", "", "task UUID")
	path := flags.String("path", "", "relative file for preview")
	parent := flags.String("parent", "", "prior task UUID")
	flags.Bool("json", true, "structured output")
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	dir, err := dataDir()
	if err != nil {
		return err
	}
	printJSON := func(v any) error { return json.NewEncoder(os.Stdout).Encode(v) }
	switch command {
	case "doctor":
		_, e := vault.Load(dir)
		report := map[string]any{"docker": sandbox.Available(), "key": e == nil, "model": server.Model, "version": version, "data": dir}
		if report["docker"] == false {
			report["dockerFix"] = "Start Docker Desktop in Linux containers mode and retry."
		}
		if e != nil {
			report["keyFix"] = "Import an encrypted key from your administrator on this PC."
		}
		return printJSON(report)
	case "serve", "run", "stop", "status", "apply", "cancel", "preview", "check", "list":
	default:
		return errors.New("usage: lile serve --open | doctor | check | run --workspace DIR --engine claude|codex --skill NAME --prompt TEXT | list | status|apply|cancel --id UUID | preview --id UUID --path FILE | stop")
	}
	if *port < 1 || *port > 65535 {
		return errors.New("invalid port")
	}
	address := "127.0.0.1:" + strconv.Itoa(*port)
	c := client{url: "http://" + address}
	listener, listenErr := net.Listen("tcp4", address)
	if listenErr != nil {
		token, err := os.ReadFile(filepath.Join(dir, "local.token"))
		if err != nil {
			return fmt.Errorf("port %d unavailable: %w", *port, listenErr)
		}
		c.token = strings.TrimSpace(string(token))
		if command == "serve" {
			if err := c.call("state", nil, nil); err != nil {
				return err
			}
			if *launch {
				return openWindow(c)
			}
			return nil
		}
	} else {
		defer listener.Close()
		if command == "stop" {
			return nil
		}
		auth, err := pairing.New(dir, *port)
		if err != nil {
			return err
		}
		c.token = auth.Token()
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
		defer stop()
		app, err := server.Open(dir, stop)
		if err != nil {
			return err
		}
		defer app.Close()
		static, err := fs.Sub(web.FS, "dist")
		if err != nil {
			return err
		}
		wrapped := auth.Wrap(app.Handler(static))
		local := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !pairing.IsLocal(r) || r.Host != address {
				http.Error(w, "local only", 403)
				return
			}
			// The 0.2.0 service worker can still control the first upgraded
			// window. Its navigation fallback excludes /api/ but would otherwise
			// replace the first mini app iframe with a cached desktop shell.
			if (r.Method == http.MethodGet || r.Method == http.MethodHead) && strings.HasPrefix(r.URL.Path, "/api/desktop/miniapps/") {
				r.URL.Path = strings.TrimPrefix(r.URL.Path, "/api/desktop")
				r.URL.RawPath = ""
			}
			w.Header().Set("X-Frame-Options", "DENY")
			if strings.HasPrefix(r.URL.Path, "/ordering/") || strings.HasPrefix(r.URL.Path, "/miniapps/") {
				w.Header().Set("X-Frame-Options", "SAMEORIGIN")
				w.Header().Set("Content-Security-Policy", "default-src 'self'; frame-ancestors 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'self'")
			}
			w.Header().Set("Referrer-Policy", "no-referrer")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			if r.Method == http.MethodGet && r.URL.Path == "/api/desktop" {
				// Serve only the same public shell as GET /. All data APIs still
				// pass through the session middleware, including token exchange.
				w.Header().Set("Cache-Control", "no-store")
				r.URL.Path = "/"
			}
			wrapped.ServeHTTP(w, r)
		})
		host := http.Server{Handler: local, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 45 * time.Second}
		defer host.Close()
		go func() {
			if e := host.Serve(listener); e != nil && !errors.Is(e, http.ErrServerClosed) {
				fmt.Fprintln(os.Stderr, e)
				stop()
			}
		}()
		if command == "serve" {
			if *launch {
				if err := openWindow(c); err != nil {
					return err
				}
			}
			<-ctx.Done()
			shutdown, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			return host.Shutdown(shutdown)
		}
	}
	switch command {
	case "stop":
		var ack struct {
			OK  bool `json:"ok"`
			PID int  `json:"pid"`
		}
		if err := c.call("stop", struct{}{}, &ack); err != nil {
			return err
		}
		if !ack.OK {
			return errors.New("host did not confirm shutdown")
		}
		// The listener closes before the worker and SQLite handles. Wait for
		// the actual host to exit before an upgrade may replace its binaries.
		if ack.PID > 0 {
			if err := waitForExit(ack.PID); err != nil {
				return err
			}
		}
		return json.NewEncoder(os.Stdout).Encode(ack)
	case "check":
		return c.call(command, map[string]string{}, os.Stdout)
	case "list":
		return c.call("state", nil, os.Stdout)
	case "run":
		if strings.TrimSpace(*prompt) == "" {
			return errors.New("--prompt is required")
		}
		root, err := filepath.Abs(*folder)
		if err != nil {
			return err
		}
		var proj server.Project
		if err = c.call("workspaces", map[string]string{"path": root}, &proj); err != nil {
			return err
		}
		t := server.Task{ID: *id, Workspace: proj.ID, Engine: *engine, Prompt: *prompt, Skill: *skill, Parent: *parent}
		if err = c.call("tasks", t, &t); err != nil {
			return err
		}
		for t.Status == "queued" || t.Status == "running" {
			time.Sleep(200 * time.Millisecond)
			if err = c.call("tasks/"+t.ID, nil, &t); err != nil {
				return err
			}
		}
		if err = printJSON(t); err != nil {
			return err
		}
		if t.Status != "done" && t.Status != "applied" {
			return errors.New("task " + t.Status)
		}
		return nil
	}
	if *id == "" || strings.ContainsAny(*id, "/?#") {
		return errors.New("provide a valid --id")
	}
	target := "tasks/" + *id
	if command == "status" {
		return c.call(target, nil, os.Stdout)
	}
	if command == "preview" {
		var t server.Task
		if err = c.call(target, nil, &t); err != nil {
			return err
		}
		return c.call("file?workspace="+t.Workspace+"&task="+t.ID+"&path="+url.QueryEscape(*path), nil, os.Stdout)
	}
	return c.call(target+"/"+command, map[string]string{}, os.Stdout)
}
