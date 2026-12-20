//go:build windows

// lile-launcher is the GUI-subsystem entry point used by Windows shortcuts.
// It starts the normal console CLI without flashing a console window.
package main

import (
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
	"time"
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
