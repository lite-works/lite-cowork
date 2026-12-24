// Command lile hosts the private Windows workspace and provides a scriptable client.
package main

import (
	"bytes"
	"context"
	"database/sql"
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

	"lile/internal/appmcp"
	"lile/internal/pairing"
	"lile/internal/provider"
	"lile/internal/sandbox"
	"lile/internal/server"
	"lile/web"
)

var version = "0.4.0"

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

// flagSet reports whether the caller supplied a flag explicitly. Only an
// explicit choice overrides a value derived from the saved provider settings.
func flagSet(flags *flag.FlagSet, name string) bool {
	given := false
	flags.Visit(func(f *flag.Flag) {
		if f.Name == name {
			given = true
		}
	})
	return given
}

// preferredEngine returns the agent engine that the saved provider settings
// support. A custom destination that serves one agent only restricts the CLI
// default to that engine; an unset or open router setup keeps Claude Code.
// The protocol of the destination does not change this: an OpenAI service
// that speaks the chat protocol still serves Codex.
func preferredEngine(dir string) string {
	config, _ := provider.NewStore(dir).Snapshot()
	if config.Provider == "" || config.Provider == provider.ProviderOpenRouter {
		return ""
	}
	claude, codex := config.Supports(provider.EngineClaude), config.Supports(provider.EngineCodex)
	switch {
	case codex && !claude:
		return provider.EngineCodex
	case claude && !codex:
		return provider.EngineClaude
	}
	return ""
}

// liveState asks a running local host for its current session state. It is
// best effort: a host that is not running leaves the persisted view intact.
// The local bearer is only offered to the local host, so an answer that is not
// the state is refused instead of followed.
func liveState(dir string, port int) (map[string]any, bool) {
	token, err := os.ReadFile(filepath.Join(dir, "local.token"))
	if err != nil {
		return nil, false
	}
	request, err := http.NewRequest("GET", "http://127.0.0.1:"+strconv.Itoa(port)+"/api/state", nil)
	if err != nil {
		return nil, false
	}
	request.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(token)))
	client := &http.Client{
		Timeout: 2 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, false
	}
	defer response.Body.Close()
	if response.StatusCode != 200 {
		return nil, false
	}
	var payload map[string]any
	if err := json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&payload); err != nil {
		return nil, false
	}
	return payload, true
}

// doctorReport describes the provider state of this PC. The persisted view
// reports the credential that is stored on this computer; the session view
// reports the destination as it can be used right now. A key that is only
// held in memory belongs to the session alone, and a destination without a
// credential is usable but holds no key.
func doctorReport(dir string, port int) map[string]any {
	store := provider.NewStore(dir)
	// The store of this process reads the saved settings from disk, so it
	// shows what this computer keeps and not what a running host holds. The
	// snapshot never carries the credential, so the stored key is only asked
	// for separately and never reported.
	config, _ := store.Snapshot()
	_, settingsErr := os.Stat(filepath.Join(dir, "provider.json"))
	settingsSaved := settingsErr == nil
	noAuth := config.NoAuth
	storedKey := false
	if active, err := store.Active(); err == nil {
		storedKey = strings.TrimSpace(active.Key) != ""
	}
	report := map[string]any{
		"docker":     sandbox.Available(),
		"key":        false,
		"model":      server.Model,
		"version":    version,
		"data":       dir,
		"provider":   config.Provider,
		"baseUrl":    config.BaseURL,
		"protocol":   config.Protocol,
		"auth":       config.Auth,
		"remember":   config.Remember,
		"noAuth":     noAuth,
		"configured": settingsSaved,
		"persisted":  storedKey,
		"session":    noAuth || storedKey,
		"legacyKey":  store.Legacy(),
	}
	if config.Model != "" {
		report["model"] = config.Model
	}
	live, hasLive := liveState(dir, port)
	if hasLive {
		settings, _ := live["settings"].(map[string]any)
		// The settings of the host are authoritative. The older top level
		// fields are only used when the host does not report them.
		ready, found := live["ready"].(bool)
		if settings != nil {
			if value, ok := settings["ready"].(bool); ok {
				ready, found = value, true
			}
		}
		if found {
			report["session"] = ready
		}
		legacy, found := live["legacyKey"].(bool)
		if settings != nil {
			if value, ok := settings["legacyKey"].(bool); ok {
				legacy, found = value, true
			}
		}
		if found {
			report["legacyKey"] = legacy
		}
		if settings != nil {
			if liveConfig, ok := settings["config"].(map[string]any); ok {
				for _, field := range []string{"provider", "baseUrl", "protocol", "model", "auth", "remember", "noAuth"} {
					if value, ok := liveConfig[field]; ok {
						report[field] = value
					}
				}
			}
		}
		// The host answers for the credential it holds now. A destination
		// without a credential holds no key, not even in the session.
		liveNoAuth, _ := report["noAuth"].(bool)
		liveSession, _ := report["session"].(bool)
		report["key"] = !liveNoAuth && liveSession
	} else {
		// Without a running host the saved settings decide what the next
		// start can use.
		report["key"] = storedKey
	}
	report["configured"] = settingsSaved
	if report["docker"] == false {
		report["dockerFix"] = "Start Docker Desktop in Linux containers mode and retry."
	}
	if report["session"] == false {
		if report["configured"] == false {
			report["keyFix"] = "Save an AI provider and key in Settings on this PC."
		} else {
			report["keyFix"] = "Save the API key for this AI service in Settings on this PC."
		}
	}
	return report
}
func openWindow(c client, requireNative bool) error {
	var bootstrap struct{ Token string }
	if err := c.call("bootstrap", map[string]string{}, &bootstrap); err != nil {
		return err
	}
	// The 0.2.0 offline shell intercepts root navigations, but excludes /api/.
	// Enter through a local, uncached document even on the first upgraded launch.
	target := c.url + "/api/desktop#local=" + bootstrap.Token
	nativeExe := ""
	if self, err := os.Executable(); err == nil {
		nativeExe = filepath.Join(filepath.Dir(self), "browser", "lile-browser.exe")
	}
	return launchDesktopWindow(nativeExe, target, requireNative)
}

func openManagerWindow(c client, ticket string) error {
	var bootstrap struct{ Token string }
	if err := c.call("bootstrap", map[string]string{}, &bootstrap); err != nil {
		return err
	}
	query := url.Values{"liteapps": {""}, "launch": {ticket}}
	target := c.url + "/api/desktop?" + query.Encode() + "#local=" + bootstrap.Token
	nativeExe := ""
	if self, err := os.Executable(); err == nil {
		nativeExe = filepath.Join(filepath.Dir(self), "browser", "lile-browser.exe")
	}
	return launchDesktopWindow(nativeExe, target, false)
}

func launchDesktopWindow(nativeExe, target string, requireNative bool) error {
	if nativeExe != "" {
		if _, err := os.Stat(nativeExe); err == nil {
			cmd := exec.Command(nativeExe, "--app", target)
			if startErr := cmd.Start(); startErr == nil {
				if requireNative {
					finished := make(chan error, 1)
					go func() { finished <- cmd.Wait() }()
					select {
					case err := <-finished:
						return fmt.Errorf("native WebView2 host exited during startup: %w", err)
					case <-time.After(500 * time.Millisecond):
						return nil
					}
				}
				return nil
			} else if requireNative {
				return fmt.Errorf("native WebView2 host could not start: %w", startErr)
			}
		} else if requireNative {
			return fmt.Errorf("native WebView2 host is required for development MCP but is missing: %s", nativeExe)
		}
	}
	if requireNative {
		return errors.New("native WebView2 host is required for development MCP; browser fallback is disabled")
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

// launchManagerWindow opens only the packaged native host on this local core
// instance. It intentionally removes debug and provider secret variables.
func launchManagerWindow(nativeExe, target, profileDir string) error {
	if !strings.HasPrefix(target, "http://127.0.0.1:") {
		return errors.New("Lite App Manager must use the local Lite Cowork host")
	}
	if nativeExe == "" {
		return errors.New("Lite App Manager requires the packaged WebView2 host")
	}
	if _, err := os.Stat(nativeExe); err != nil {
		return fmt.Errorf("Lite App Manager requires the packaged WebView2 host: %w", err)
	}
	if !filepath.IsAbs(profileDir) || filepath.Clean(profileDir) == filepath.VolumeName(profileDir)+string(filepath.Separator) {
		return errors.New("Lite App Manager requires an isolated WebView2 profile")
	}
	if err := os.MkdirAll(profileDir, 0700); err != nil {
		return fmt.Errorf("Lite App Manager profile could not be prepared: %w", err)
	}
	cmd := exec.Command(nativeExe, "--app", target)
	cmd.Dir = filepath.Dir(nativeExe)
	cmd.Env = managerHostEnvironment(os.Environ(), profileDir)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("Lite App Manager could not start: %w", err)
	}
	finished := make(chan error, 1)
	go func() { finished <- cmd.Wait() }()
	select {
	case err := <-finished:
		return fmt.Errorf("Lite App Manager host exited during startup: %w", err)
	case <-time.After(500 * time.Millisecond):
		return nil
	}
}

func managerHostEnvironment(environ []string, profileDir string) []string {
	filtered := make([]string, 0, len(environ))
	for _, variable := range environ {
		name, _, _ := strings.Cut(variable, "=")
		upper := strings.ToUpper(name)
		if strings.HasPrefix(upper, "LILE_") || upper == "OPENROUTER_API_KEY" || upper == "OPENAI_API_KEY" || upper == "ANTHROPIC_API_KEY" || upper == "ANTHROPIC_AUTH_TOKEN" {
			continue
		}
		filtered = append(filtered, variable)
	}
	filtered = append(filtered, "LILE_BROWSER_DATA_DIR="+profileDir)
	return filtered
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

// desktopTarget obtains a one-use browser bootstrap token before opening the
// desktop surface. A ticket may direct the window to an installed app.
func desktopTarget(c client, ticket string) (string, error) {
	var bootstrap struct{ Token string }
	if err := c.call("bootstrap", map[string]string{}, &bootstrap); err != nil {
		return "", err
	}
	target := c.url + "/api/desktop"
	if ticket != "" {
		target += "?liteapps=1&launch=" + url.QueryEscape(ticket)
	}
	target += "#local=" + bootstrap.Token
	return target, nil
}

const shutdownGrace = 7 * time.Second

func command() (resultErr error) {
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
	packageFile := flags.String("liteapp", "", "signed application package")
	installedMCP := flags.String("liteapp-mcp", "", "serve a verified installed LiteApp over stdio")
	liteAppsMCP := flags.Bool("liteapps", false, "explicitly expose authorized LiteApp MCP tools and windows")
	liteAppWindowsMCP := flags.Bool("liteapp-windows", false, "explicitly expose workspace-bound LiteApp window tools")
	openApp := flags.String("open-app", "", "open one installed LiteApp in a standalone window")
	launch := flags.Bool("open", false, "open the desktop window")
	devMCPWorkspace := flags.String("dev-mcp-workspace", "", "explicitly enable the development app MCP for one registered workspace")
	devLoopbackAITest := flags.Bool("dev-loopback-ai-test", false, "enable the credential-free loopback AI test path in one isolated case profile")
	devMCPTestInstallFixture := flags.Bool("dev-mcp-test-install-fixture", false, "enable one fixed synthetic Skill fixture only in this isolated development data profile")
	workspaceID := flags.String("workspace-id", "", "registered workspace ID for app-mcp")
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
	if *devMCPWorkspace != "" && command != "serve" {
		return errors.New("--dev-mcp-workspace is only valid with serve")
	}
	if *devLoopbackAITest {
		if command == "serve" && (!flagSet(flags, "workspace") || *devMCPWorkspace != "") {
			return errors.New("--dev-loopback-ai-test on serve requires an explicit synthetic --workspace and must not reuse --dev-mcp-workspace")
		}
		if command != "serve" && command != "app-mcp" {
			return errors.New("--dev-loopback-ai-test is only valid with serve or app-mcp")
		}
		if command == "app-mcp" && *workspaceID == "" {
			return errors.New("--dev-loopback-ai-test requires --workspace-id on app-mcp")
		}
	}
	if *devMCPTestInstallFixture && (*devMCPWorkspace == "" || command != "serve") {
		return errors.New("--dev-mcp-test-install-fixture requires an isolated serve with --dev-mcp-workspace")
	}
	if *openApp != "" && command != "serve" {
		return errors.New("--open-app is only valid with serve")
	}
	if *liteAppsMCP && command != "app-mcp" {
		return errors.New("--liteapps is only valid with app-mcp")
	}
	if *liteAppWindowsMCP && command != "app-mcp" {
		return errors.New("--liteapp-windows is only valid with app-mcp")
	}
	var liteAppCallerTokens map[string]string
	if *liteAppsMCP {
		tokens, parseErr := appmcp.ParseLiteAppCallerTokens(os.Getenv("LILE_MCP_APPS"), os.LookupEnv)
		if parseErr != nil {
			return parseErr
		}
		liteAppCallerTokens = tokens
	}
	dir, err := dataDir()
	if err != nil {
		return err
	}
	if command == "revoke-mcp-all" {
		return revokeMCPAll(dir, *port)
	}
	if *installedMCP != "" {
		if command != "serve" {
			return errors.New("--liteapp-mcp is only valid with serve")
		}
		return server.ServeInstalledAppMCP(dir, *installedMCP, os.Getenv("LILE_MCP_CALLER"), os.Stdin, os.Stdout)
	}
	// A custom destination may serve a single protocol, so the saved provider
	// settings decide the default engine unless the caller chose one.
	if !flagSet(flags, "engine") {
		if preferred := preferredEngine(dir); preferred != "" {
			*engine = preferred
		}
	}
	printJSON := func(v any) error { return json.NewEncoder(os.Stdout).Encode(v) }
	switch command {
	case "doctor":
		return printJSON(doctorReport(dir, *port))
	case "serve", "app-mcp", "run", "stop", "status", "apply", "cancel", "preview", "check", "list", "apps", "revoke-mcp-all":
	default:
		return fmt.Errorf("Lite Cowork usage: %s serve --open | doctor | check | apps | run --workspace DIR --engine claude|codex --skill NAME --prompt TEXT | list | status|apply|cancel --id UUID | preview --id UUID --path FILE | stop", filepath.Base(os.Args[0]))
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
			if *devMCPWorkspace != "" {
				return errors.New("development MCP cannot be enabled on an already running host; start an isolated host")
			}
			if err := c.call("state", nil, nil); err != nil {
				return err
			}
			if *packageFile != "" {
				return c.call("apps/package", map[string]string{"path": *packageFile}, nil)
			}
			if *openApp != "" {
				return c.call("apps/manager", map[string]any{"appId": *openApp, "standalone": true}, nil)
			}
			if *launch {
				return openWindow(c, false)
			}
			return nil
		}
		if command == "app-mcp" {
			if *workspaceID == "" {
				return errors.New("app-mcp requires --workspace-id")
			}
			var hostState struct {
				LoopbackAITest bool `json:"loopbackAITest"`
			}
			if err := c.call("state", nil, &hostState); err != nil {
				return errors.New("app MCP host is unavailable")
			}
			if *devLoopbackAITest && !hostState.LoopbackAITest {
				return errors.New("--dev-loopback-ai-test requires a host started with the same isolated test mode")
			}
			hostController := appmcp.HTTPController{BaseURL: c.url, Token: c.token}
			mcp := appmcp.Server{Workspace: *workspaceID, Controller: hostController, LoopbackAITest: *devLoopbackAITest, In: os.Stdin, Out: os.Stdout}
			if *liteAppsMCP {
				executable, err := os.Executable()
				if err != nil {
					return errors.New("cannot locate current Lite Cowork executable")
				}
				mcp.LiteApps = appmcp.InstalledLiteApps{WorkspaceController: hostController, Executable: executable, DataDir: dir, LocalAppData: os.Getenv("LOCALAPPDATA"), CallerTokens: liteAppCallerTokens}
			}
			if *liteAppWindowsMCP {
				mcp.LiteAppWindows = hostController
			}
			return mcp.Run(context.Background())
		}
	} else {
		defer listener.Close()
		if command == "app-mcp" {
			return errors.New("app MCP requires an already running development host")
		}
		if command == "stop" {
			return nil
		}
		if *devLoopbackAITest && command == "serve" {
			if os.Getenv("LILE_DATA_DIR") == "" {
				return errors.New("--dev-loopback-ai-test requires an explicit isolated LILE_DATA_DIR")
			}
			if err := server.PrepareDevAITestProfile(dir); err != nil {
				return err
			}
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
		if self, selfErr := os.Executable(); selfErr == nil {
			nativeHost := filepath.Join(filepath.Dir(self), "browser", "lile-browser.exe")
			if info, statErr := os.Stat(nativeHost); statErr == nil && info.Mode().IsRegular() {
				app.OpenManager = func(ticket string) error {
					target, targetErr := desktopTarget(c, ticket)
					if targetErr != nil {
						return targetErr
					}
					return launchManagerWindow(nativeHost, target, filepath.Join(dir, "liteapp-manager-webview"))
				}
			}
		}
		if *devLoopbackAITest && command == "serve" {
			project, addErr := app.AddDevAITestWorkspace(*folder)
			if addErr != nil {
				return addErr
			}
			if err := app.EnableDebugMCP(project.ID, *devMCPTestInstallFixture); err != nil {
				return err
			}
			if err := app.EnableLoopbackAITest(project.ID); err != nil {
				return err
			}
		} else if *devMCPWorkspace != "" {
			if err := app.EnableDebugMCP(*devMCPWorkspace, *devMCPTestInstallFixture); err != nil {
				return err
			}
		}
		defer func() { resultErr = errors.Join(resultErr, app.Close()) }()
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
			w.Header().Set("X-Frame-Options", "DENY")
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
			if *packageFile != "" {
				if err := c.call("apps/package", map[string]string{"path": *packageFile}, nil); err != nil {
					return err
				}
			} else if *openApp != "" {
				if err := c.call("apps/manager", map[string]any{"appId": *openApp, "standalone": true}, nil); err != nil {
					return err
				}
			} else if *launch {
				if err := openWindow(c, *devMCPWorkspace != "" || *devLoopbackAITest); err != nil {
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

// revokeMCPAll is deliberately conservative: an active host can still have
// open windows or pending edits, so callers must close it before uninstalling.
func revokeMCPAll(dir string, port int) error {
	listener, err := net.Listen("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	if err != nil {
		return fmt.Errorf("Lite Cowork is still running on 127.0.0.1:%d; save your work, close its windows, and retry the uninstall", port)
	}
	_ = listener.Close()

	dbPath := filepath.Join(dir, "lile.sqlite")
	if _, err := os.Stat(dbPath); errors.Is(err, os.ErrNotExist) {
		return nil
	} else if err != nil {
		return err
	}
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return err
	}
	defer db.Close()
	var tableExists int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='liteapp_mcp_authorizations'`).Scan(&tableExists); err != nil {
		return fmt.Errorf("check MCP authorization table: %w", err)
	}
	if tableExists == 0 { // pre-MCP installations have no authorization to revoke.
		return nil
	}
	if _, err := db.Exec(`DELETE FROM liteapp_mcp_authorizations`); err != nil {
		return fmt.Errorf("revoke LiteApp MCP authorizations: %w", err)
	}
	var remaining int
	if err := db.QueryRow(`SELECT COUNT(*) FROM liteapp_mcp_authorizations`).Scan(&remaining); err != nil {
		return fmt.Errorf("verify LiteApp MCP authorization revocation: %w", err)
	}
	if remaining != 0 {
		return fmt.Errorf("MCP authorization revocation incomplete: %d authorization(s) remain", remaining)
	}
	return nil
}
