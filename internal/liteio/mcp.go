package liteio

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"
)

// mcpClient speaks the model context protocol over one stdio child. The child
// is a local program the host started, so no request ever leaves the PC.
type mcpClient struct {
	cmd *exec.Cmd
	in  io.WriteCloser
	out *bufio.Reader
	mu  sync.Mutex
	seq int
}

// startMCP starts one local MCP server and completes the handshake.
func startMCP(ctx context.Context, program string, args []string, env []string) (*mcpClient, error) {
	cmd := exec.CommandContext(ctx, program, args...)
	cmd.Env = env
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	cmd.Stderr = io.Discard
	if err = cmd.Start(); err != nil {
		return nil, err
	}
	c := &mcpClient{cmd: cmd, in: stdin, out: bufio.NewReaderSize(stdout, 1<<20)}
	if _, err = c.request(ctx, "initialize", map[string]any{
		"protocolVersion": "2025-06-18",
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]any{"name": "lite-cowork", "version": "1"},
	}); err != nil {
		c.close()
		return nil, err
	}
	c.notify("notifications/initialized", map[string]any{})
	return c, nil
}

// notify sends a message without an answer.
func (c *mcpClient) notify(method string, params map[string]any) {
	c.mu.Lock()
	defer c.mu.Unlock()
	payload := map[string]any{"jsonrpc": "2.0", "method": method}
	if params != nil {
		payload["params"] = params
	}
	b, _ := json.Marshal(payload)
	_, _ = c.in.Write(append(b, '\n'))
}

// request sends one call and waits for its answer.
func (c *mcpClient) request(ctx context.Context, method string, params map[string]any) (map[string]any, error) {
	c.mu.Lock()
	c.seq++
	id := c.seq
	payload := map[string]any{"jsonrpc": "2.0", "id": id, "method": method}
	if params != nil {
		payload["params"] = params
	}
	b, err := json.Marshal(payload)
	if err != nil {
		c.mu.Unlock()
		return nil, err
	}
	if _, err = c.in.Write(append(b, '\n')); err != nil {
		c.mu.Unlock()
		return nil, errors.New("the local helper stopped")
	}
	c.mu.Unlock()
	for {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		line, err := c.out.ReadString('\n')
		if err != nil {
			if len(line) == 0 {
				return nil, errors.New("the local helper stopped")
			}
		}
		line = trimLine(line)
		if line == "" {
			continue
		}
		var reply struct {
			ID     int             `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  *struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal([]byte(line), &reply) != nil {
			continue
		}
		if reply.ID != id {
			continue
		}
		if reply.Error != nil {
			return nil, errors.New(reply.Error.Message)
		}
		var result map[string]any
		if len(reply.Result) > 0 {
			_ = json.Unmarshal(reply.Result, &result)
		}
		return result, nil
	}
}

// call runs one MCP tool and returns the decoded content of its answer.
func (c *mcpClient) call(ctx context.Context, tool string, args map[string]any) (map[string]any, error) {
	result, err := c.request(ctx, "tools/call", map[string]any{
		"name": tool, "arguments": args,
	})
	if err != nil {
		return nil, err
	}
	if result["isError"] == true {
		return nil, errors.New(toolError(result))
	}
	return result, nil
}

// toolError reads the short error of a refused tool call.
func toolError(result map[string]any) string {
	content, _ := result["content"].([]any)
	for _, item := range content {
		entry, _ := item.(map[string]any)
		text, _ := entry["text"].(string)
		if text == "" {
			continue
		}
		var parsed struct {
			Error string `json:"error"`
		}
		if json.Unmarshal([]byte(text), &parsed) == nil && parsed.Error != "" {
			return parsed.Error
		}
		return text
	}
	return "the local helper refused the request"
}

// contentText reads the text of one tool answer.
func contentText(result map[string]any) string {
	content, _ := result["content"].([]any)
	for _, item := range content {
		entry, _ := item.(map[string]any)
		if text, ok := entry["text"].(string); ok {
			return text
		}
	}
	return ""
}

// ContentText returns the text block from an MCP tool result.
func ContentText(result map[string]any) string { return contentText(result) }

// contentJSON reads the decoded answer of one tool call.
func contentJSON(result map[string]any) map[string]any {
	text := contentText(result)
	out := map[string]any{}
	_ = json.Unmarshal([]byte(text), &out)
	return out
}

// close stops the child and every process it started.
func (c *mcpClient) close() {
	if c == nil {
		return
	}
	_ = c.in.Close()
	if c.cmd.Process != nil {
		_ = c.cmd.Process.Kill()
	}
	go func() {
		_ = c.cmd.Wait()
	}()
}

// trimLine removes the line ending of one answer.
func trimLine(s string) string {
	for len(s) > 0 && (s[len(s)-1] == '\n' || s[len(s)-1] == '\r') {
		s = s[:len(s)-1]
	}
	return s
}

// now returns the current time in the recorded format.
func now() string { return time.Now().UTC().Format(time.RFC3339) }

// osEnv builds the environment of a local child. The host keeps its own
// variables and adds the ones the task needs.
func osEnv(extra map[string]string) []string {
	env := []string{}
	for _, name := range []string{"PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "ComSpec", "PATHEXT", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "ProgramFiles", "ProgramFiles(x86)", "ProgramData", "HOMEDRIVE", "HOMEPATH", "LITE_IO_CUA", "LITE_IO_CURSOR"} {
		if v, ok := os.LookupEnv(name); ok {
			env = append(env, name+"="+v)
		}
	}
	for name, value := range extra {
		env = append(env, name+"="+value)
	}
	return env
}
