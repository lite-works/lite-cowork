package sandbox

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"lile/internal/gateway"
	runtimeassets "lile/runtime"
)

func TestClaudeRuntimeUsesTwentyTurnLimit(t *testing.T) {
	relay := string(runtimeassets.Relay)
	if !strings.Contains(relay, "'--max-turns','20'") || strings.Contains(relay, "'--max-turns','14'") {
		t.Fatal("embedded Claude relay does not use the bounded 20-turn limit")
	}
}

// This opt-in test exercises the prebuilt runtime image and its real relay
// without starting either supported agent CLI or making model requests.
func TestDockerRuntimeIntegration(t *testing.T) {
	if os.Getenv("LILE_DOCKER_TEST") != "1" {
		t.Skip("set LILE_DOCKER_TEST=1 to run the Docker runtime integration test")
	}
	if !Available() {
		t.Skip("Docker Linux engine is unavailable")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Second)
	defer cancel()
	if err := docker(ctx, "image", "inspect", image).Run(); err != nil {
		t.Skipf("required prebuilt image %s is unavailable", image)
	}

	root := t.TempDir()
	bin := filepath.Join(root, "bin")
	if err := os.Mkdir(bin, 0700); err != nil {
		t.Fatal(err)
	}
	shim := "#!/bin/sh\nset -eu\nnpm install --no-save --package-lock=false is-number@7.0.0\npython3 -m pip install --user --no-cache-dir six==1.16.0\nprintf 'npm and pip passed through the Lile gateway\\n' > /work/artifact.txt\n"
	if err := os.WriteFile(filepath.Join(bin, "codex"), []byte(shim), 0700); err != nil {
		t.Fatal(err)
	}
	task := Task{Base: root, Stage: filepath.Join(root, "retrieved")}

	const sentinel = "lile-host-secret-sentinel-7cbf49e1"
	if err := os.Setenv("LILE_DOCKER_TEST_HOST_SENTINEL", sentinel); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Unsetenv("LILE_DOCKER_TEST_HOST_SENTINEL") })
	args := []string{"create", "-i", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "160", "--cpus", "2", "--memory", "2g", "--memory-swap", "2g", "--log-driver", "none", "--label", "app=lile", "--entrypoint", "/bin/sh", image, "-c", "PATH=/work/bin:$PATH exec node /tmp/lile.cjs"}
	b, err := docker(ctx, args...).Output()
	if err != nil {
		t.Fatalf("create test container: %v", err)
	}
	id := strings.TrimSpace(string(b))
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 15*time.Second)
		defer stop()
		_ = docker(cleanup, "rm", "-f", id).Run()
	})
	var containers []struct {
		Config struct {
			User string
			Env  []string
		} `json:"Config"`
		HostConfig struct {
			NetworkMode string
			CapAdd      []string
			CapDrop     []string
			SecurityOpt []string
			Binds       []string
		} `json:"HostConfig"`
		Mounts []any `json:"Mounts"`
	}
	b, err = docker(ctx, "inspect", id).Output()
	if err != nil || json.Unmarshal(b, &containers) != nil || len(containers) != 1 {
		t.Fatalf("inspect test container: %v (%s)", err, b)
	}
	c := containers[0]
	if c.HostConfig.NetworkMode != "none" || len(c.HostConfig.CapAdd) != 0 || len(c.HostConfig.CapDrop) == 0 || c.HostConfig.CapDrop[0] != "ALL" {
		t.Fatalf("unsafe container network/capabilities: %+v", c.HostConfig)
	}
	noNewPrivileges := false
	for _, opt := range c.HostConfig.SecurityOpt {
		if strings.HasPrefix(opt, "no-new-privileges") {
			noNewPrivileges = true
		}
	}
	if !noNewPrivileges {
		t.Fatalf("no-new-privileges is missing: %v", c.HostConfig.SecurityOpt)
	}
	if c.Config.User == "" || c.Config.User == "root" || c.Config.User == "0" {
		t.Fatalf("container runs as root: %q", c.Config.User)
	}
	if len(c.Mounts) != 0 || len(c.HostConfig.Binds) != 0 {
		t.Fatalf("host mounts unexpectedly present: mounts=%v binds=%v", c.Mounts, c.HostConfig.Binds)
	}
	for _, env := range c.Config.Env {
		if strings.Contains(env, sentinel) || strings.HasPrefix(env, "LILE_DOCKER_TEST_HOST_SENTINEL=") {
			t.Fatalf("host environment leaked into container: %q", env)
		}
	}
	if err := task.input(ctx, id); err != nil {
		t.Fatalf("stage fixture: %v", err)
	}

	proc := docker(ctx, "start", "-ai", id)
	proc.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	in, err := proc.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	out, err := proc.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	var stderr strings.Builder
	proc.Stderr = &stderr
	if err = proc.Start(); err != nil {
		t.Fatal(err)
	}
	enc := json.NewEncoder(in)
	if err := enc.Encode(map[string]string{"engine": "codex", "model": "unused", "prompt": "integration fixture"}); err != nil {
		t.Fatal(err)
	}
	var writeMu sync.Mutex
	write := func(r gateway.Response) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		return enc.Encode(r)
	}
	proxy := &gateway.Proxy{Engine: "codex"}
	scan := bufio.NewScanner(out)
	scan.Buffer(make([]byte, 64*1024), 14<<20)
	for scan.Scan() {
		var frame struct {
			gateway.Request
			Out string
			Err string
		}
		if json.Unmarshal(scan.Bytes(), &frame) != nil {
			continue
		}
		if frame.ID > 0 {
			go proxy.Serve(ctx, frame.Request, write)
		}
		if frame.Err != "" {
			t.Errorf("relay fixture: %s", frame.Err)
		}
	}
	_ = in.Close()
	if err := errorsJoin(scan.Err(), proc.Wait()); err != nil {
		t.Fatalf("container run: %v; docker stderr: %s", err, stderr.String())
	}
	if proxy.Requests.Load() < 2 {
		t.Fatalf("expected npm and pip gateway requests, got %d", proxy.Requests.Load())
	}
	if err := task.output(ctx, id); err != nil {
		t.Fatalf("retrieve task artifact: %v", err)
	}
	b, err = os.ReadFile(filepath.Join(task.Stage, "artifact.txt"))
	if err != nil || !strings.Contains(string(b), "npm and pip passed") {
		t.Fatalf("task artifact missing or invalid: %q, %v", b, err)
	}
}

func errorsJoin(a, b error) error {
	if a == nil {
		return b
	}
	if b == nil {
		return a
	}
	return fmt.Errorf("%v; %w", a, b)
}
