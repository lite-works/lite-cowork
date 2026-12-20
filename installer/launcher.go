//go:build windows

// lile-launcher is the GUI-subsystem entry point used by Windows shortcuts.
// It starts the normal console CLI without flashing a console window.
package main

import (
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
	"time"

	"golang.org/x/sys/windows"
	"lile/internal/provider"
)

func main() {
	base, err := os.Executable()
	if err != nil {
		return
	}
	cli := filepath.Join(filepath.Dir(base), "lile.exe")
	port := os.Getenv("LILE_PORT")
	if port == "" {
		port = "17841"
	}
	if len(os.Args) == 2 {
		switch os.Args[1] {
		case "--check-loopback":
			os.Exit(loopback(port))
		case "--diagnose":
			showDiagnostic(loopbackMessage(loopback(port), port)+"\n\n"+serviceCheck(dataDirectory())+"\n\nLocal editing does not require an AI service.", windows.MB_ICONINFORMATION)
			return
		}
	}
	args := []string{"serve", "--open", "--port", port}
	if len(os.Args) == 3 && os.Args[1] == "--liteapp" {
		args = append(args, "--liteapp", os.Args[2])
	}
	stopping := len(os.Args) > 1 && os.Args[1] == "--stop"
	if stopping {
		args = []string{"stop", "--port", port}
	}
	cmd := exec.Command(cli, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000 /* CREATE_NO_WINDOW */}
	if os.Getenv("LILE_DATA_DIR") == "" {
		if root := os.Getenv("LOCALAPPDATA"); root != "" {
			cmd.Env = append(os.Environ(), "LILE_DATA_DIR="+filepath.Join(root, "lile", "data"))
		} else {
			cmd.Env = os.Environ()
		}
	} else {
		cmd.Env = os.Environ()
	}
	if err := cmd.Run(); err != nil {
		if !stopping {
			msg := "Could not start Lite Cowork. Check that you can write to the data folder and that Microsoft Edge WebView2 Runtime is installed. Repair the installation if the problem persists."
			if cmd.ProcessState == nil {
				msg = "Windows could not launch lile.exe. Check the installation folder and Windows Security protection history, then repair Lite Cowork."
			} else if code := loopback(port); code != 0 {
				msg = loopbackMessage(code, port)
			} else if len(os.Args) == 3 && os.Args[1] == "--liteapp" {
				msg = "Could not open this Lite App. Open Lite Cowork and try adding the original signed package from Lite Apps."
			}
			showDiagnostic(msg, windows.MB_ICONERROR)
		}
		if cmd.ProcessState != nil {
			os.Exit(cmd.ProcessState.ExitCode())
		}
		os.Exit(1)
	}
	if stopping {
		portNumber, err := strconv.Atoi(port)
		if err != nil || portNumber < 1 || portNumber > 65535 {
			os.Exit(1)
		}
		address := net.JoinHostPort("127.0.0.1", port)
		deadline := time.Now().Add(15 * time.Second)
		for time.Now().Before(deadline) {
			conn, err := net.DialTimeout("tcp4", address, 200*time.Millisecond)
			if err != nil {
				return
			}
			_ = conn.Close()
			time.Sleep(200 * time.Millisecond)
		}
		os.Exit(1)
	}
}

// Exit codes are shared with PrepareToInstall in lile.iss.
const (
	invalidPort   = 10
	occupiedPort  = 11
	bindFailed    = 12
	connectFailed = 13
)

func loopback(port string) int {
	n, err := strconv.Atoi(port)
	if err != nil || n < 1 || n > 65535 || strconv.Itoa(n) != port {
		return invalidPort
	}
	l, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: n})
	if errors.Is(err, windows.WSAEADDRINUSE) {
		return occupiedPort
	}
	if err != nil {
		return bindFailed
	}
	defer l.Close()
	deadline := time.Now().Add(3 * time.Second)
	if l.SetDeadline(deadline) != nil {
		return connectFailed
	}
	c, err := net.DialTimeout("tcp4", l.Addr().String(), time.Until(deadline))
	if err != nil {
		return connectFailed
	}
	defer c.Close()
	peer, err := l.AcceptTCP()
	if err != nil {
		return connectFailed
	}
	defer peer.Close()
	if peer.RemoteAddr().String() != c.LocalAddr().String() {
		return connectFailed
	}
	return 0
}

func loopbackMessage(code int, port string) string {
	if code == invalidPort {
		return "Set LILE_PORT to a number from 1 to 65535 or remove it to use 17841."
	}
	addr := "127.0.0.1:" + port
	switch code {
	case 0:
		return "Local connection OK at " + addr + "."
	case occupiedPort:
		return addr + " is in use. If Lite Cowork is already open, save your work and close it before retrying. Otherwise check which program owns that port or set LILE_PORT to a free port."
	case bindFailed:
		return "Windows could not reserve " + addr + ". Check port reservations and local security policy. Try a free LILE_PORT."
	default:
		return "Local connection failed at " + addr + ". Ask your administrator to check loopback access for Lite Cowork. No inbound network rule is needed."
	}
}

func showDiagnostic(text string, icon uint32) {
	message, _ := windows.UTF16PtrFromString(text)
	title, _ := windows.UTF16PtrFromString("Lite Cowork")
	windows.MessageBox(0, message, title, windows.MB_OK|icon)
}

func dataDirectory() string {
	if dir := os.Getenv("LILE_DATA_DIR"); dir != "" {
		return dir
	}
	if root := os.Getenv("LOCALAPPDATA"); root != "" {
		return filepath.Join(root, "lile", "data")
	}
	return ""
}

// An explicit connectivity check uses the saved origin only. It never loads
// the key field into the provider config or sends a model request.
func serviceCheck(dir string) string {
	const setup = "No AI service configured. Choose a provider in Settings to use AI features."
	const invalid = "Could not read the AI destination. Review the saved service and base URL in Settings."
	if dir == "" {
		return invalid
	}
	data, err := os.ReadFile(filepath.Join(dir, "provider.json"))
	if os.IsNotExist(err) {
		return setup
	}
	var saved struct{ Config provider.Config }
	if err != nil || json.Unmarshal(data, &saved) != nil || saved.Config.Provider == "" {
		return invalid
	}
	cfg, err := provider.Normalize(saved.Config)
	if err != nil {
		return invalid
	}
	endpoint, err := url.Parse(cfg.BaseURL)
	if err != nil || endpoint.Host == "" || endpoint.User != nil {
		return invalid
	}
	origin := url.URL{Scheme: endpoint.Scheme, Host: endpoint.Host, Path: "/"}
	req, err := http.NewRequest(http.MethodHead, origin.String(), nil)
	if err != nil {
		return invalid
	}
	transport := &http.Transport{Proxy: func(r *http.Request) (*url.URL, error) {
		proxy, err := http.ProxyFromEnvironment(r)
		if proxy == nil || err != nil {
			return nil, err
		}
		return &url.URL{Scheme: proxy.Scheme, Host: proxy.Host}, nil
	}, DisableKeepAlives: true}
	client := &http.Client{Timeout: 6 * time.Second, Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		var dns *net.DNSError
		var cert *tls.CertificateVerificationError
		var ne net.Error
		switch {
		case errors.As(err, &cert):
			return "AI server certificate verification failed. Check the PC clock and your organization's trusted certificates."
		case errors.As(err, &dns):
			return "AI server name lookup failed. Check DNS, VPN and the service address in Settings."
		case errors.As(err, &ne) && ne.Timeout():
			return "AI connection timed out. Check proxy settings, VPN and outbound access to the configured service."
		default:
			return "Could not connect to the AI server. Check the service address, proxy and outbound firewall policy. For local AI, start the model server first."
		}
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusProxyAuthRequired {
		return "The proxy requires authentication. Check proxy access with your administrator."
	}
	return fmt.Sprintf("AI destination responded to an anonymous check (HTTP %d). To verify the key and model, use Test connection in Settings.", resp.StatusCode)
}
