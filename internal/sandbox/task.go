package sandbox

import (
	"archive/tar"
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"lile/internal/agent"
	"lile/internal/gateway"
	"lile/internal/provider"
	"lile/internal/workspace"
	assets "lile/runtime"
)

const (
	image              = "lile-runner:r5"
	MaxAttachments     = 20
	MaxAttachmentBytes = 16 << 20
)

type Attachment struct {
	Name  string
	Bytes []byte
}

func ValidateAttachment(name string, data []byte) error {
	if !workspace.Allowed(name) || strings.ContainsAny(name, "/\\") {
		return errors.New("invalid attachment filename")
	}
	if len(data) > MaxAttachmentBytes {
		return errors.New("attachment exceeds 16 MiB")
	}
	return nil
}

func ValidateAttachments(files []Attachment) error {
	if len(files) > MaxAttachments {
		return errors.New("a task accepts at most 20 attachments")
	}
	total := 0
	for i, f := range files {
		if err := ValidateAttachment(f.Name, f.Bytes); err != nil {
			return err
		}
		total += len(f.Bytes)
		if total > MaxAttachmentBytes {
			return errors.New("attachments exceed 16 MiB in total")
		}
		for _, prev := range files[:i] {
			if strings.EqualFold(prev.Name, f.Name) {
				return errors.New("duplicate attachment filename")
			}
		}
	}
	return nil
}

var buildMu sync.Mutex

func docker(ctx context.Context, args ...string) *exec.Cmd {
	c := exec.CommandContext(ctx, "docker", append([]string{"--context", "desktop-linux"}, args...)...)
	for _, entry := range os.Environ() {
		name, _, _ := strings.Cut(entry, "=")
		switch strings.ToUpper(name) {
		case "OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH":
			continue
		}
		c.Env = append(c.Env, entry)
	}

	c.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return c
}
func ImageReady(parent context.Context) bool {
	ctx, cancel := context.WithTimeout(parent, 6*time.Second)
	defer cancel()
	return docker(ctx, "image", "inspect", image).Run() == nil
}

func Available() bool {
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	b, err := docker(ctx, "info", "--format", "{{.OSType}}").Output()
	return err == nil && strings.TrimSpace(string(b)) == "linux"
}
func Prepare(ctx context.Context, emit func(string, string)) error {
	buildMu.Lock()
	defer buildMu.Unlock()
	if docker(ctx, "image", "inspect", image).Run() == nil {
		return nil
	}
	emit("tool", "Preparing the isolated runtime · first download may take a few minutes")
	c := docker(ctx, "build", "-t", image, "-")
	c.Stdin = strings.NewReader(assets.Dockerfile)
	b, err := c.CombinedOutput()
	if err != nil {
		return fmt.Errorf("start Docker Desktop with Linux containers, then retry: %w %s", err, tail(b))
	}
	return nil
}
func tail(b []byte) string {
	if len(b) > 700 {
		b = b[len(b)-700:]
	}
	return strings.TrimSpace(string(b))
}

// LiteIOBroker is the host side of the optional local capability. It answers
// the three narrow requests of the task and holds every permit.
type LiteIOBroker interface {
	Handle(path string, body []byte) (int, []byte)
}

type Task struct {
	Conversation, Request                          string
	Base, Stage, Skill, Engine, Model, Prompt, Key string
	Provider                                       provider.Config
	Emit                                           func(string, string)
	Attachments                                    []Attachment

	// LiteIO is the broker of the optional local capability. It is nil when
	// the task may not read a window or a tab.
	LiteIO LiteIOBroker
}

// settings resolves the destination, the credential and the model of a task.
// The provider settings win over the legacy key and model fields.
func (t Task) settings() (provider.Config, error) {
	return gateway.Effective(t.Provider, t.Key, t.Model)
}

func (t Task) Run(ctx context.Context) error {
	// The destination, the credential and the model come from the provider
	// settings. The legacy key and model fields stay supported.
	cfg, err := t.settings()
	if err != nil {
		return fmt.Errorf("the configured AI service cannot be used: %w", err)
	}
	if cfg.Key == "" && !cfg.NoAuth {
		return errors.New("configure the AI service in Settings")
	}
	if err := Prepare(ctx, t.Emit); err != nil {
		return err
	}
	b, err := docker(ctx, "create", "-i", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "160", "--cpus", "2", "--memory", "2g", "--memory-swap", "2g", "--log-driver", "none", "--label", "app=lile", image).Output()
	if err != nil {
		return fmt.Errorf("cannot create isolated runtime: %w", err)
	}
	id := strings.TrimSpace(string(b))
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_ = docker(cleanup, "rm", "-f", id).Run()
	}()
	if err = t.input(ctx, id); err != nil {
		return err
	}
	t.Emit("tool", "Starting "+t.Engine)
	p := &gateway.Proxy{Engine: t.Engine, Model: cfg.Model, Key: cfg.Key, Provider: cfg}
	billing := &billingLog{}
	p.OnBilling = billing.add
	err = t.stream(ctx, id, p)
	// The billing metadata of every call is reported as its own event. The
	// event holds the reported cost and the generation identifier only.
	EmitBilling(t.Emit, billing.snapshot())
	t.Emit("tool", p.Summary())
	if err != nil {
		return err
	}
	return t.output(ctx, id)
}

func (t Task) input(ctx context.Context, id string) error {
	c := docker(ctx, "cp", "-a", "-", id+":/")
	in, err := c.StdinPipe()
	if err != nil {
		return err
	}
	var stderr bytes.Buffer
	c.Stderr = &stderr
	if err = c.Start(); err != nil {
		return err
	}
	err = errors.Join(t.writeInputArchive(in), in.Close(), c.Wait())
	if err != nil {
		return fmt.Errorf("staging files: %w %s", err, tail(stderr.Bytes()))
	}
	return nil
}

func (t Task) writeInputArchive(dst io.Writer) (result error) {
	if err := ValidateAttachments(t.Attachments); err != nil {
		return err
	}
	tw := tar.NewWriter(dst)
	defer func() { result = errors.Join(result, tw.Close()) }()
	put := func(name string, data []byte, mode int64) error {
		uid := 1000
		if strings.HasPrefix(name, "opt/skill/") || strings.HasPrefix(name, "opt/lite-attachment/") || name == "tmp/lile.cjs" {
			uid = 0
		}
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: mode, Size: int64(len(data)), Uid: uid, Gid: uid}); err != nil {
			return err
		}
		_, err := tw.Write(data)
		return err
	}
	err := put("tmp/lile.cjs", assets.Relay, 0644)
	for root, dst := range map[string]string{t.Base: "work", t.Skill: "opt/skill"} {
		if root == "" || err != nil {
			continue
		}
		err = filepath.WalkDir(root, func(name string, d fs.DirEntry, e error) error {
			if e != nil {
				return e
			}
			rel, _ := filepath.Rel(root, name)
			target := path.Join(dst, filepath.ToSlash(rel))
			if d.IsDir() {
				uid := 1000
				if dst == "opt/skill" {
					uid = 0
				}
				return tw.WriteHeader(&tar.Header{Name: target + "/", Mode: 0755, Uid: uid, Gid: uid, Typeflag: tar.TypeDir})
			}
			if !d.Type().IsRegular() {
				return errors.New("unsupported input")
			}
			b, e := os.ReadFile(name)
			if e != nil {
				return e
			}
			return put(target, b, 0755)
		})
	}
	if err == nil && t.LiteIO != nil {
		// The shim and its registration travel with the task. Without them the
		// engines never see the optional local tools.
		err = errors.Join(put("tmp/lite-mcp.cjs", assets.Shim, 0644), put("tmp/lite-mcp.json", assets.MCPConfig, 0644))
	}
	if err == nil && len(t.Attachments) > 0 {
		err = tw.WriteHeader(&tar.Header{Name: "opt/lite-attachment/", Mode: 0555, Uid: 0, Gid: 0, Typeflag: tar.TypeDir})
		for _, file := range t.Attachments {
			if err != nil {
				break
			}
			err = put(path.Join("opt/lite-attachment", file.Name), file.Bytes, 0444)
		}
	}
	if err != nil {
		return fmt.Errorf("staging files: %w", err)
	}
	return nil
}

func (t Task) stream(ctx context.Context, id string, p *gateway.Proxy) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	c := docker(ctx, "start", "-ai", id)
	in, err := c.StdinPipe()
	if err != nil {
		return err
	}
	out, err := c.StdoutPipe()
	if err != nil {
		return err
	}
	var stderr bytes.Buffer
	c.Stderr = &stderr
	if err = c.Start(); err != nil {
		return err
	}
	enc := json.NewEncoder(in)
	var mu sync.Mutex
	closed := false
	send := func(v gateway.Response) error {
		mu.Lock()
		defer mu.Unlock()
		if closed {
			return errors.New("the task output is closed")
		}
		return enc.Encode(v)
	}
	if err = enc.Encode(map[string]string{"engine": t.Engine, "model": p.Model, "prompt": t.Prompt}); err != nil {
		cancel()
	}
	reader := bufio.NewScanner(out)
	reader.Buffer(make([]byte, 65536), 14<<20)
	s := agent.Stream{Emit: t.Emit}
	var agentErr string
	var total int
	requests := newModelRequests(12)
	for reader.Scan() {
		total += len(reader.Bytes())
		if total > 128<<20 {
			agentErr = "agent output limit exceeded"
			cancel()
			break
		}
		var frame struct {
			gateway.Request
			Out, Err string
		}
		if json.Unmarshal(reader.Bytes(), &frame) != nil {
			continue
		}
		switch {
		case frame.ID > 0:
			if t.liteIOFrame(frame, send) {
				continue
			}
			r := frame.Request
			if !requests.serve(ctx, p, r, send) {
				_ = send(gateway.Response{ID: frame.ID, Code: 429, End: true})
			}
		case frame.Out != "":
			s.Line(frame.Out)
		case frame.Err != "":
			agentErr = frame.Err
		}
	}
	if reader.Err() != nil {
		cancel()
	}
	// The task stopped, so no further response reaches it. A pending request
	// stops instead of waiting for a pipe that nobody reads.
	mu.Lock()
	closed = true
	mu.Unlock()
	// The accepted requests are drained before the billing snapshot is taken,
	// so the record of a concurrent call is never lost.
	requests.drain()
	_ = in.Close()
	err = errors.Join(err, reader.Err(), c.Wait())
	if s.Failed != "" {
		return errors.New(s.Failed)
	}
	if agentErr != "" {
		return errors.New(agentErr)
	}
	if err != nil {
		return fmt.Errorf("agent runtime: %w %s", err, tail(stderr.Bytes()))
	}
	if !s.Complete || p.Calls.Load() == 0 {
		return errors.New("agent stopped before returning a model result")
	}
	return nil
}

// liteIOFrame routes one frame of the local capability. It reports whether
// the frame belonged to the capability. Only the three narrow requests of the
// task are reachable, so a task can never approve an action.
func (t Task) liteIOFrame(frame struct {
	gateway.Request
	Out, Err string
}, send func(gateway.Response) error) bool {
	if t.LiteIO == nil || !strings.HasPrefix(frame.Path, "/lite-io/") {
		return false
	}
	go func() {
		code, body := t.LiteIO.Handle(frame.Path, frame.Data)
		_ = send(gateway.Response{ID: frame.ID, Code: code, Content: "application/json", Chunk: body, End: true})
	}()
	return true
}

func (t Task) output(ctx context.Context, id string) error {
	if err := os.MkdirAll(t.Stage, 0700); err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	c := docker(ctx, "cp", id+":/work/.", "-")
	pipe, err := c.StdoutPipe()
	if err != nil {
		return err
	}
	if err = c.Start(); err != nil {
		return err
	}
	defer func() {
		if c.ProcessState == nil {
			cancel()
			_ = c.Wait()
		}
	}()
	if err := extract(pipe, t.Stage); err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, pipe)
	return c.Wait()
}
func extract(pipe io.Reader, stage string) error {
	bounded := &io.LimitedReader{R: pipe, N: 320 << 20}
	ar := tar.NewReader(bounded)
	var size int64
	for count := 0; ; count++ {
		h, e := ar.Next()
		if e == io.EOF {
			if bounded.N == 0 {
				return errors.New("output stream exceeds limit")
			}
			break
		}
		if e != nil {
			return e
		}
		if count > 50000 {
			return errors.New("too many output entries")
		}
		name := strings.TrimPrefix(h.Name, "./")
		if size+h.Size > 256<<20 || h.Size > 64<<20 {
			return errors.New("output exceeds workspace limit")
		}
		if h.Typeflag == tar.TypeDir {
			continue
		}
		size += h.Size

		if !workspace.Allowed(name) {
			continue
		}
		if h.Typeflag != tar.TypeReg {
			return fmt.Errorf("unsupported output link or device: %s", name)
		}
		dest := filepath.Join(stage, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(dest), 0700); err != nil {
			return err
		}
		f, e := os.OpenFile(dest, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if e != nil {
			return e
		}
		_, e = io.Copy(f, ar)
		if err := errors.Join(e, f.Close()); err != nil {
			return err
		}
	}
	return nil
}
