// Command lile-worker adapts the Python worker process contract to a small,
// disposable Docker Desktop container. No host paths are mounted in the task.
package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
)

const image = "lile-ordering-workers:r1"

var buildMu sync.Mutex

type tailBuffer struct {
	mu   sync.Mutex
	data []byte
	max  int
}

func (b *tailBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	n := len(p)
	if len(p) >= b.max {
		b.data = append(b.data[:0], p[len(p)-b.max:]...)
	} else if len(b.data)+len(p) > b.max {
		b.data = append(b.data[:0], b.data[len(b.data)+len(p)-b.max:]...)
		b.data = append(b.data, p...)
	} else {
		b.data = append(b.data, p...)
	}
	return n, nil
}

func docker(args ...string) *exec.Cmd {
	return exec.Command("docker", append([]string{"--context", "desktop-linux"}, args...)...)
}

func ensureImage(dir string) error {
	buildMu.Lock()
	defer buildMu.Unlock()
	if docker("image", "inspect", image).Run() == nil {
		return nil
	}
	log := &tailBuffer{max: 8 * 1024}
	cmd := docker("build", "--quiet", "--file", filepath.Join(dir, "Dockerfile"), "--tag", image, dir)
	cmd.Stdout, cmd.Stderr = log, log
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("cannot prepare local worker runtime: %w %s", err, strings.TrimSpace(string(log.data)))
	}
	return nil
}

// workerAssetsDir is set by the authenticated desktop host to the signed
// Ordering package's workers directory. The executable itself lives in the
// host runtime directory, so it must never be used to infer package assets.
func workerAssetsDir(value string) (string, error) {
	if value == "" || !filepath.IsAbs(value) {
		return "", errors.New("local worker assets directory is unavailable")
	}
	info, err := os.Stat(filepath.Join(value, "Dockerfile"))
	if err != nil || !info.Mode().IsRegular() {
		return "", errors.New("local worker assets are missing")
	}
	return value, nil
}

func parsePythonArgs(args []string) (string, []string, error) {
	var script string
	var rest []string
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "-I":
			continue
		case "-X":
			if i+1 >= len(args) || args[i+1] != "utf8" {
				return "", nil, errors.New("unsupported Python runtime option")
			}
			i++
		case "ocr.py", "forecast.py":
			if script != "" {
				return "", nil, errors.New("multiple worker scripts are not allowed")
			}
			script = args[i]
			rest = append(rest, args[i+1:]...)
			return script, rest, nil
		default:
			if script == "" && strings.HasSuffix(strings.ToLower(args[i]), ".py") && filepath.Base(args[i]) == args[i] {
				return "", nil, errors.New("unknown worker script")
			}
			if script == "" && filepath.Base(args[i]) != args[i] && strings.HasSuffix(strings.ToLower(args[i]), ".py") {
				base := filepath.Base(args[i])
				if base != "ocr.py" && base != "forecast.py" {
					return "", nil, errors.New("unknown worker script")
				}
				script = base
				rest = append(rest, args[i+1:]...)
				return script, rest, nil
			}
			return "", nil, errors.New("expected ocr.py or forecast.py")
		}
	}
	return "", nil, errors.New("expected worker script")
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			os.Exit(exit.ExitCode())
		}
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) == 1 && args[0] == "--ensure" {
		dir, err := workerAssetsDir(os.Getenv("LILE_ORDERING_WORKERS_DIR"))
		if err != nil {
			return err
		}
		return ensureImage(dir)
	}
	script, rest, err := parsePythonArgs(args)
	if err != nil {
		return err
	}
	if script == "ocr.py" && (len(rest) != 1 || (rest[0] != "pdf" && rest[0] != "png" && rest[0] != "jpeg")) {
		return errors.New("OCR worker requires exactly one input type: pdf, png, or jpeg")
	}
	if script == "forecast.py" && len(rest) != 0 {
		return errors.New("forecast worker accepts input only on stdin")
	}
	dir, err := workerAssetsDir(os.Getenv("LILE_ORDERING_WORKERS_DIR"))
	if err != nil {
		return err
	}
	if err := ensureImage(dir); err != nil {
		return err
	}
	containerArgs := []string{
		"run", "--rm", "-i", "--network", "none", "--cap-drop", "ALL",
		"--security-opt", "no-new-privileges", "--pids-limit", "160", "--cpus", "2",
		"--memory", "2g", "--memory-swap", "2g", "--log-driver", "none",
		"--label", "app=lile-ordering-worker", "--user", "10001:10001", "--workdir", "/work",
		image, "python", "/opt/lile/" + script,
	}
	containerArgs = append(containerArgs, rest...)
	cmd := docker(containerArgs...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := cmd.Run(); err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return exit
		}
		return fmt.Errorf("local worker could not start: %w", err)
	}
	return nil
}
