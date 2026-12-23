#!/usr/bin/env python3
"""Native WebView2 Ask-flow check against a credential-free loopback fixture.

The runner uses only typed app-MCP actions for the product flow. It creates a
fresh disposable profile under the dedicated dev-ai-test cache, never calls an
external AI service, and closes only the host and WebView2 process it started.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
from pathlib import Path
import queue
import select
import socket
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import urllib.request
import uuid


PROMPT = "周末预计用 30 盒燕麦奶，店里现有 12 盒。只算缺口，不下单。"
ANSWER = "还缺 18 盒燕麦奶。没有下单。"
ROOT = Path(__file__).resolve().parents[1]


class FixtureState:
    def __init__(self) -> None:
        self.plan: queue.Queue[tuple[float, bool]] = queue.Queue()
        self.count = 0
        self.lock = threading.Lock()
        self.requests: list[dict[str, object]] = []


class FakeProviderHandler(BaseHTTPRequestHandler):
    state: FixtureState

    def log_message(self, fmt: str, *args: object) -> None:
        return

    def do_POST(self) -> None:
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        record: dict[str, object] = {
            "path": self.path,
            "remote": self.client_address[0],
            "has_authorization": "Authorization" in self.headers,
            "body": json.loads(body.decode("utf-8")),
        }
        with self.state.lock:
            self.state.count += 1
            self.state.requests.append(record)
            index = self.state.count
        delay, hold = self.state.plan.get(timeout=2)
        if hold:
            deadline = time.monotonic() + delay
            while time.monotonic() < deadline:
                readable, _, _ = select.select([self.connection], [], [], 0.1)
                if readable:
                    try:
                        if self.connection.recv(1, socket.MSG_PEEK) == b"":
                            return
                    except OSError:
                        return
        elif delay:
            time.sleep(delay)
        payload = json.dumps({
            "id": f"fixture-{index}",
            "object": "chat.completion",
            "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": ANSWER}}],
            "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
        }).encode("utf-8")
        try:
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
        except OSError:
            return


def api(port: int, token: str, route: str, payload: object | None = None) -> object:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/api/{route}", data=data,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST" if payload is not None else "GET",
    )
    with urllib.request.urlopen(req, timeout=8) as response:
        raw = response.read()
    if not raw:
        return None
    return json.loads(raw.decode("utf-8"))


def wait_host(proc: subprocess.Popen[bytes], port: int, profile: Path) -> str:
    token_file = profile / "local.token"
    end = time.monotonic() + 30
    while time.monotonic() < end:
        if proc.poll() is not None:
            raise RuntimeError(f"isolated host exited early ({proc.returncode})")
        if token_file.exists():
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=0.5):
                    return token_file.read_text(encoding="utf-8").strip()
            except OSError:
                pass
        time.sleep(0.1)
    raise TimeoutError("isolated native host did not start")


def rpc_client(exe: Path, port: int, workspace_id: str, env: dict[str, str], log_path: Path) -> tuple[subprocess.Popen[str], queue.Queue[dict[str, object]]]:
    errlog = log_path.open("w", encoding="utf-8")
    proc = subprocess.Popen(
        [str(exe), "app-mcp", "--port", str(port), "--workspace-id", workspace_id, "--dev-loopback-ai-test"],
        cwd=ROOT, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=errlog,
        text=True, encoding="utf-8", bufsize=1, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    messages: queue.Queue[dict[str, object]] = queue.Queue()

    def read() -> None:
        assert proc.stdout
        for line in proc.stdout:
            try:
                messages.put(json.loads(line))
            except json.JSONDecodeError:
                messages.put({"bad_line": line})

    threading.Thread(target=read, daemon=True).start()
    return proc, messages


def save_frame(client: subprocess.Popen[str], messages: queue.Queue[dict[str, object]], output: Path, action_id: str, rpc_next: list[int]) -> dict[str, object]:
    response = rpc(client, messages, rpc_next, "tools/call", {"name": "screenshot", "arguments": {"actionId": action_id}})
    result = response.get("result", {})
    content = result.get("content", [])
    if len(content) != 2 or content[1].get("mimeType") != "image/png":
        raise AssertionError(f"native screenshot did not return PNG image content: {result}")
    meta = json.loads(content[0]["text"])
    (output / f"{action_id}.png").write_bytes(base64.b64decode(content[1]["data"]))
    return meta


def rpc(client: subprocess.Popen[str], messages: queue.Queue[dict[str, object]], next_id: list[int], method: str, params: dict[str, object] | None = None, timeout: float = 15) -> dict[str, object]:
    assert client.stdin
    next_id[0] += 1
    ident = next_id[0]
    client.stdin.write(json.dumps({"jsonrpc": "2.0", "id": ident, "method": method, "params": params or {}}, ensure_ascii=False) + "\n")
    client.stdin.flush()
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        try:
            item = messages.get(timeout=0.2)
        except queue.Empty:
            if client.poll() is not None:
                raise RuntimeError("app-MCP stdio client exited")
            continue
        if item.get("id") == ident:
            return item
    raise TimeoutError(f"app-MCP {method} timed out")


def call(client: subprocess.Popen[str], messages: queue.Queue[dict[str, object]], next_id: list[int], name: str, args: dict[str, object] | None = None) -> dict[str, object]:
    response = rpc(client, messages, next_id, "tools/call", {"name": name, "arguments": args or {}})
    result = response.get("result", {})
    if result.get("isError"):
        content = result.get("content", [])
        raise RuntimeError(content[0].get("text", f"{name} failed") if content else f"{name} failed")
    return json.loads(result["content"][0]["text"])


def task_state(port: int, token: str, task_id: str) -> dict[str, object]:
    return api(port, token, f"tasks/{task_id}")


def event_text(port: int, token: str, task_id: str) -> str:
    req = urllib.request.Request(f"http://127.0.0.1:{port}/api/tasks/{task_id}/events", headers={"Authorization": f"Bearer {token}"})
    with urllib.request.urlopen(req, timeout=8) as response:
        raw = response.read().decode("utf-8")
    parts: list[str] = []
    for line in raw.splitlines():
        if line.startswith("data: "):
            event = json.loads(line[6:])
            if event.get("type") == "text":
                parts.append(str(event.get("text", "")))
    return "".join(parts)


def exact_process_rows(path: Path) -> list[dict[str, object]]:
    if os.name != "nt":
        return []
    escaped = str(path.resolve()).replace("'", "''")
    script = "$p='" + escaped + "'; $x=Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $p } | Select-Object ProcessId,ParentProcessId,ExecutablePath,CreationDate,CommandLine; if ($null -eq $x) { '[]' } else { ConvertTo-Json -Compress -InputObject @($x) }"
    result = subprocess.run(["powershell", "-NoProfile", "-Command", script], capture_output=True, text=True, timeout=8, check=True)
    return json.loads(result.stdout.strip() or "[]")


def close_owned_browser_windows(browser: Path, host_pid: int, port: int, profile: Path, output: Path) -> list[dict[str, object]]:
    rows = owned_browser_rows(browser, host_pid, port)
    pids = [int(row["ProcessId"]) for row in rows]
    before_windows = window_snapshot(pids)
    record: dict[str, object] = {"hostPid": host_pid, "port": port, "profile": str(profile), "verifiedBrowserPids": pids, "windowsBeforeClose": before_windows, "closePosted": []}
    if not pids:
        record["status"] = "skipped: no browser child matched host PID, exact executable, port and desktop URL"
        (output / "normal-window-close.json").write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
        return []
    pid_text = ",".join(str(pid) for pid in pids)
    script = r'''
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Collections.Generic;
using System.Linq;
public static class OwnedClose {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  public static object[] CloseForPids(int[] targets) {
    var rows = new List<object>();
    EnumWindows((h,l) => { uint pid=0; GetWindowThreadProcessId(h,out pid); if(targets.Contains((int)pid) && IsWindowVisible(h)) { bool sent=PostMessage(h,0x0010,IntPtr.Zero,IntPtr.Zero); rows.Add(new { pid=(int)pid, hwnd=h.ToInt64(), closePosted=sent }); } return true; },IntPtr.Zero);
    return rows.ToArray();
  }
}
"@
$targets=[int[]]@(__PIDS__)
ConvertTo-Json -Compress -InputObject @([OwnedClose]::CloseForPids($targets))
'''.replace("__PIDS__", pid_text)
    result = subprocess.run(["powershell", "-NoProfile", "-Command", script], capture_output=True, text=True, timeout=8, check=True)
    record["closePosted"] = json.loads(result.stdout.strip() or "[]")
    deadline = time.monotonic() + 5
    after_windows = window_snapshot(pids)
    while after_windows and time.monotonic() < deadline:
        time.sleep(0.1)
        after_windows = window_snapshot(pids)
    record["windowsAfterClose"] = after_windows
    record["status"] = "WM_CLOSE sent only to verified WebView2 child windows"
    (output / "normal-window-close.json").write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return rows


def owned_browser_rows(browser: Path, host_pid: int, port: int) -> list[dict[str, object]]:
    marker = f"127.0.0.1:{port}/api/desktop"
    return [row for row in exact_process_rows(browser)
            if int(row.get("ParentProcessId", -1)) == host_pid
            and marker in str(row.get("CommandLine", ""))]


def window_snapshot(pids: list[int]) -> list[dict[str, object]]:
    if not pids:
        return []
    script = r'''
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Collections.Generic;
using System.Linq;
public static class QAWindowSnapshot {
 public delegate bool EnumProc(IntPtr h, IntPtr l);
 [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 public static object[] ForPids(int[] targets) { var rows=new List<object>(); EnumWindows((h,l)=>{uint pid=0;GetWindowThreadProcessId(h,out pid);if(targets.Contains((int)pid)&&IsWindowVisible(h))rows.Add(new{pid=(int)pid,hwnd=h.ToInt64()});return true;},IntPtr.Zero);return rows.ToArray(); }
}
"@
ConvertTo-Json -Compress -InputObject @([QAWindowSnapshot]::ForPids([int[]]@(__PIDS__)))
'''.replace("__PIDS__", ",".join(str(pid) for pid in pids))
    result = subprocess.run(["powershell", "-NoProfile", "-Command", script], capture_output=True, text=True, timeout=8, check=True)
    return json.loads(result.stdout.strip() or "[]")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args()
    exe = args.exe.resolve()
    browser = exe.parent / "browser" / "lile-browser.exe"
    if not exe.is_file() or not browser.is_file():
        raise FileNotFoundError(f"native app/browser pair missing: {exe} / {browser}")
    if os.name != "nt":
        raise RuntimeError("this native WebView2 fixture requires Windows")
    output = args.output_dir.resolve()
    output.mkdir(parents=True, exist_ok=True)
    (output / "fixture.json").write_text(json.dumps({"prompt": PROMPT, "expected": ANSWER, "simulation": True}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    browser_before = exact_process_rows(browser)
    exe_before = exact_process_rows(exe)
    if browser_before or exe_before:
        raise RuntimeError("an instance of this exact isolated candidate is already running; refusing to reuse it")
    (output / "window-baseline.json").write_text(json.dumps({"candidate_processes": 0, "candidate_windows": 0, "browser_processes": 0, "browser_windows": 0}, indent=2) + "\n", encoding="utf-8")
    workspace = output / "workspace"
    workspace.mkdir()
    (workspace / "synthetic-note.txt").write_text("Isolated AI flow test workspace. No personal files.\n", encoding="utf-8")
    local_app = Path(os.environ["LOCALAPPDATA"])
    profile = local_app / "lile" / "dev-ai-test" / f"case-{uuid.uuid4().hex}"
    if profile.exists():
        raise RuntimeError("the unique profile path unexpectedly exists")
    port = 0
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    fixture = FixtureState()
    handler = type("FixtureHandler", (FakeProviderHandler,), {"state": fixture})
    provider = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    provider.daemon_threads = True
    provider_port = provider.server_address[1]
    provider_thread = threading.Thread(target=provider.serve_forever, daemon=True)
    provider_thread.start()
    env = dict(os.environ)
    for name in ("OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "BADLANDS_API_KEY"):
        env.pop(name, None)
    env.update({"LILE_DATA_DIR": str(profile), "LILE_BROWSER_DATA_DIR": str(output / "webview-profile"), "LILE_PORT": str(port)})
    (output / "run-meta.json").write_text(json.dumps({"profile": str(profile), "workspace": str(workspace), "hostPort": port, "providerPort": provider_port, "candidateExe": str(exe), "browserExe": str(browser)}, indent=2) + "\n", encoding="utf-8")
    host_log = (output / "host.log").open("w", encoding="utf-8")
    host: subprocess.Popen[bytes] | None = None
    client: subprocess.Popen[str] | None = None
    token = ""
    workspace_id = ""
    result: dict[str, object] = {"simulated": True, "port": port, "profile": str(profile), "provider": f"http://127.0.0.1:{provider_port}/v1", "windowBaseline": 0}
    try:
        host = subprocess.Popen(
            [str(exe), "serve", "--port", str(port), "--dev-loopback-ai-test", "--workspace", str(workspace), "--open"],
            cwd=ROOT, env=env, stdin=subprocess.DEVNULL, stdout=host_log, stderr=subprocess.STDOUT,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        token = wait_host(host, port, profile)
        window_deadline = time.monotonic() + 8
        launch_rows = owned_browser_rows(browser, host.pid, port)
        while not launch_rows and time.monotonic() < window_deadline:
            time.sleep(0.1)
            launch_rows = owned_browser_rows(browser, host.pid, port)
        launch_record = [{"pid": row["ProcessId"], "parentPid": row["ParentProcessId"], "path": row["ExecutablePath"], "created": row.get("CreationDate"), "desktopUrlMatched": True} for row in launch_rows]
        (output / "owned-window-start.json").write_text(json.dumps({"hostPid": host.pid, "port": port, "profile": str(profile), "browserChildren": launch_record}, indent=2) + "\n", encoding="utf-8")
        if not launch_rows:
            raise AssertionError("no WebView2 process matched this host PID, isolated executable and local desktop URL")
        app_state = api(port, token, "state")
        projects = app_state.get("workspaces", [])
        registered = [item for item in projects if Path(item.get("path", "")).resolve() == workspace.resolve()]
        if len(registered) != 1:
            raise AssertionError(f"explicit synthetic workspace registration failed: {projects}")
        workspace_id = registered[0]["id"]
        client, messages = rpc_client(exe, port, workspace_id, env, output / "app-mcp.stderr.log")
        rpc(client, messages, [0], "initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "isolated-loopback-ai", "version": "1"}})
        next_id = [1]
        tools = rpc(client, messages, next_id, "tools/list")["result"]["tools"]
        names = {tool["name"] for tool in tools}
        if not {"new_task", "set_ask_mode", "submit_ask", "stop_ask", "screen_state", "screenshot", "set_draft"}.issubset(names):
            raise AssertionError(f"loopback MCP tool set incomplete: {sorted(names)}")
        initial = call(client, messages, next_id, "screen_state")
        if initial.get("loopbackAITest") is not True or initial.get("taskRunning") is True:
            raise AssertionError(f"test profile state is not isolated and idle: {initial}")
        call(client, messages, next_id, "set_ask_mode")
        ask_state = call(client, messages, next_id, "screen_state")
        if ask_state.get("intentMode") != "ask" or ask_state.get("askModePressed") is not True:
            raise AssertionError(f"normal Ask mode control did not report selected via aria-pressed: {ask_state}")
        call(client, messages, next_id, "set_draft", {"text": PROMPT})
        not_ready = call(client, messages, next_id, "screen_state")
        if not_ready.get("providerReady") is not False or not_ready.get("selectedModelLabel") != "Set up AI":
            raise AssertionError(f"unconfigured UI did not expose its setup state: {not_ready}")
        tasks_before_setup = api(port, token, "state").get("tasks", [])
        negative = rpc(client, messages, next_id, "tools/call", {"name": "submit_ask", "arguments": {}})
        if negative.get("result", {}).get("isError") is not True:
            raise AssertionError(f"unconfigured Ask unexpectedly submitted: {negative}")
        setup_state = call(client, messages, next_id, "screen_state")
        if (setup_state.get("providerReady") is not False or setup_state.get("dialog") != "settings"
                or setup_state.get("draftPresent") is not True or setup_state.get("draftLength") != len(PROMPT)):
            raise AssertionError(f"not-ready submission failed to show setup and preserve the draft: {setup_state}")
        if api(port, token, "state").get("tasks", []) != tasks_before_setup:
            raise AssertionError("not-ready submission created a task")
        not_ready_frame = save_frame(client, messages, output, "00-not-ready-setup", next_id)
        api(port, token, "settings", {"provider": "openai", "baseUrl": f"http://127.0.0.1:{provider_port}/v1", "protocol": "chat", "model": "synthetic-local", "auth": "bearer", "noAuth": True, "key": ""})
        call(client, messages, next_id, "set_panel", {"panel": "model", "state": "closed"})
        call(client, messages, next_id, "set_panel", {"panel": "model", "state": "open"})
        deadline = time.monotonic() + 10
        ready_state = call(client, messages, next_id, "screen_state")
        while time.monotonic() < deadline:
            if (ready_state.get("providerReady") is True and ready_state.get("selectedModelLabel") == "synthetic-local"
                    and ready_state.get("dialog") == "settings"):
                break
            time.sleep(0.05)
            ready_state = call(client, messages, next_id, "screen_state")
        if (ready_state.get("providerReady") is not True or ready_state.get("selectedModelLabel") != "synthetic-local"
                or ready_state.get("dialog") != "settings"):
            raise AssertionError(f"configured provider/model did not become ready in the rendered UI: {ready_state}")
        call(client, messages, next_id, "set_panel", {"panel": "model", "state": "closed"})
        ready_state = call(client, messages, next_id, "screen_state")
        if ready_state.get("dialogOpen") is not False:
            raise AssertionError(f"model setup panel did not close normally after readiness: {ready_state}")
        if ready_state.get("draftPresent") is not True or ready_state.get("draftLength") != len(PROMPT):
            raise AssertionError(f"setup recovery lost the original draft: {ready_state}")
        result["notReadyNegative"] = {"rejected": True, "taskCountUnchanged": True, "draftRetained": True, "setupVisible": True, "frame": not_ready_frame}
        result["configured"] = {"provider": "openai", "model": ready_state.get("selectedModelLabel"), "providerReady": ready_state.get("providerReady"), "protocol": "chat", "noAuth": True, "workspaceBound": True}
        fixture.plan.put((1.4, False))
        before = call(client, messages, next_id, "screen_state")
        if before.get("draftPresent") is not True or before.get("draftLength") != len(PROMPT):
            raise AssertionError(f"prompt was not retained before send: {before}")
        before_frame = save_frame(client, messages, output, "01-before-send", next_id)
        old_ids = {item["id"] for item in api(port, token, "state").get("tasks", [])}
        call(client, messages, next_id, "submit_ask")
        task = None
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            current = api(port, token, "state").get("tasks", [])
            new = [item for item in current if item.get("id") not in old_ids and item.get("intent") == "ask" and item.get("workspace") == workspace_id]
            if new:
                task = new[0]
                break
            time.sleep(0.08)
        if task is None:
            raise AssertionError("normal Ask submission created no new bound task")
        task_id = task["id"]
        running = task_state(port, token, task_id)
        if running.get("status") not in {"queued", "running"}:
            raise AssertionError(f"delayed fixture did not expose a running task: {running}")
        running_state = call(client, messages, next_id, "screen_state")
        if running_state.get("taskRunning") is not True:
            raise AssertionError(f"screen state did not report the actual running task: {running_state}")
        running_frame = save_frame(client, messages, output, "02-running", next_id)
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            completed = task_state(port, token, task_id)
            if completed.get("status") not in {"queued", "running"}:
                break
            time.sleep(0.1)
        if completed.get("status") != "done":
            raise AssertionError(f"synthetic Ask did not complete normally: {completed}")
        actual_answer = event_text(port, token, task_id)
        if actual_answer != ANSWER:
            raise AssertionError(f"fixture answer mismatch: {actual_answer!r}")
        complete_state = call(client, messages, next_id, "screen_state")
        complete_frame = save_frame(client, messages, output, "03-completed", next_id)
        (output / "step-completed.json").write_text(json.dumps({"taskId": task_id, "status": completed.get("status"), "answer": actual_answer, "screenState": complete_state, "frame": complete_frame}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        call(client, messages, next_id, "new_task")
        independent = call(client, messages, next_id, "screen_state")
        if independent.get("page") != "workspace" or independent.get("selectionPresent") is True or independent.get("documentOpen") is True:
            raise AssertionError(f"normal New task did not create an independent Ask draft: {independent}")
        call(client, messages, next_id, "set_ask_mode")
        fixture.plan.put((60.0, True))
        call(client, messages, next_id, "set_draft", {"text": PROMPT})
        before_stop_ids = {item["id"] for item in api(port, token, "state").get("tasks", [])}
        call(client, messages, next_id, "submit_ask")
        deadline = time.monotonic() + 8
        stop_task = None
        while time.monotonic() < deadline:
            current = api(port, token, "state").get("tasks", [])
            new = [item for item in current if item.get("id") not in before_stop_ids and item.get("intent") == "ask" and item.get("workspace") == workspace_id]
            if new:
                stop_task = new[0]
                if stop_task.get("status") in {"queued", "running"}:
                    break
            time.sleep(0.08)
        if stop_task is None or stop_task.get("status") not in {"queued", "running"}:
            raise AssertionError(f"second normal Ask did not enter running state: {stop_task}")
        stop_running_frame = save_frame(client, messages, output, "04-stop-running", next_id)
        duplicate = rpc(client, messages, next_id, "tools/call", {"name": "submit_ask", "arguments": {}})
        if duplicate.get("result", {}).get("isError") is not True:
            raise AssertionError(f"duplicate submission during a running test turn was not rejected: {duplicate}")
        call(client, messages, next_id, "stop_ask")
        deadline = time.monotonic() + 8
        stopped = task_state(port, token, stop_task["id"])
        while time.monotonic() < deadline and stopped.get("status") in {"queued", "running"}:
            time.sleep(0.1)
            stopped = task_state(port, token, stop_task["id"])
        if stopped.get("status") not in {"cancelled", "error"}:
            raise AssertionError(f"Stop did not end the in-flight fixture task: {stopped}")
        stopped_state = call(client, messages, next_id, "screen_state")
        stopped_frame = save_frame(client, messages, output, "05-stopped", next_id)
        (output / "step-stopped.json").write_text(json.dumps({"taskId": stop_task["id"], "status": stopped.get("status"), "screenState": stopped_state, "frame": stopped_frame}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        call(client, messages, next_id, "new_task")
        independent_after_stop = call(client, messages, next_id, "screen_state")
        if independent_after_stop.get("page") != "workspace" or independent_after_stop.get("selectionPresent") is True or independent_after_stop.get("documentOpen") is True:
            raise AssertionError(f"normal New task after Stop did not create an independent draft: {independent_after_stop}")
        call(client, messages, next_id, "set_ask_mode")
        fixture.plan.put((0.3, False))
        call(client, messages, next_id, "set_draft", {"text": PROMPT})
        after_stop_ids = {item["id"] for item in api(port, token, "state").get("tasks", [])}
        call(client, messages, next_id, "submit_ask")
        deadline = time.monotonic() + 8
        retry_task = None
        while time.monotonic() < deadline:
            current = api(port, token, "state").get("tasks", [])
            new = [item for item in current if item.get("id") not in after_stop_ids and item.get("intent") == "ask" and item.get("workspace") == workspace_id]
            if new:
                retry_task = new[0]
                break
            time.sleep(0.08)
        if retry_task is None:
            raise AssertionError("a fresh normal Ask after Stop did not create its own task")
        deadline = time.monotonic() + 12
        retried = task_state(port, token, retry_task["id"])
        while time.monotonic() < deadline and retried.get("status") in {"queued", "running"}:
            time.sleep(0.1)
            retried = task_state(port, token, retry_task["id"])
        if retried.get("status") != "done" or event_text(port, token, retry_task["id"]) != ANSWER:
            raise AssertionError(f"normal Ask recovery after Stop failed: {retried}")
        retry_frame = save_frame(client, messages, output, "06-reasked-after-stop", next_id)
        with fixture.lock:
            requests = list(fixture.requests)
            request_count = fixture.count
        if request_count != 3 or any(item["remote"] != "127.0.0.1" or item["has_authorization"] for item in requests):
            raise AssertionError(f"provider boundary/count mismatch: {requests}")
        request_prompts = []
        for item in requests:
            user_messages = [message for message in item["body"]["messages"] if message.get("role") == "user"]
            if len(user_messages) != 1 or not isinstance(user_messages[0].get("content"), str):
                raise AssertionError(f"fixture request did not contain exactly one user message: {item['body']}")
            try:
                user_payload = json.loads(user_messages[0]["content"])
            except json.JSONDecodeError as exc:
                raise AssertionError(f"fixture user message was not the expected structured Ask payload: {user_messages[0]['content']!r}") from exc
            request_prompts.append(user_payload.get("question"))
        if request_prompts != [PROMPT, PROMPT, PROMPT]:
            raise AssertionError(f"fixture request sequence mismatch: {request_prompts}")
        result.update({
            "workspaceId": workspace_id,
            "askSelection": {"intentMode": ask_state.get("intentMode"), "askModePressed": ask_state.get("askModePressed")},
            "tasks": {"completed": task_id, "stopped": stop_task["id"], "reasked": retry_task["id"]},
            "statuses": {"completed": completed.get("status"), "stopped": stopped.get("status"), "reasked": retried.get("status")},
            "answerVerifiedInFixture": actual_answer,
            "duplicateRejected": True,
            "providerRequestCount": request_count,
            "frames": [before_frame, running_frame, complete_frame, stop_running_frame, stopped_frame, retry_frame],
        })
        (output / "result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(result, ensure_ascii=True, indent=2))
        return 0
    finally:
        if client and client.poll() is None:
            if client.stdin:
                client.stdin.close()
            try:
                client.wait(timeout=4)
            except subprocess.TimeoutExpired:
                client.terminate()
                try:
                    client.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    client.kill()
        if host and host.poll() is None and token:
            try:
                close_owned_browser_windows(browser, host.pid, port, profile, output)
            except Exception as exc:
                (output / "cleanup-errors.log").write_text(f"normal WebView close error: {exc}\n", encoding="utf-8")
            try:
                req = urllib.request.Request(f"http://127.0.0.1:{port}/api/stop", data=b"{}", headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"}, method="POST")
                with urllib.request.urlopen(req, timeout=8) as response:
                    response.read()
            except OSError:
                pass
            try:
                host.wait(timeout=8)
            except subprocess.TimeoutExpired:
                host.terminate()
                try:
                    host.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    host.kill()
        provider.shutdown()
        provider.server_close()
        host_log.close()
        close_deadline = time.monotonic() + 8
        remaining_browser = exact_process_rows(browser)
        while remaining_browser and time.monotonic() < close_deadline:
            time.sleep(0.1)
            remaining_browser = exact_process_rows(browser)
        final = {"hostPid": host.pid if host else None, "hostExited": host is None or host.poll() is not None,
                 "browserProcessesRemaining": remaining_browser, "appProcessesRemaining": exact_process_rows(exe)}
        (output / "cleanup.json").write_text(json.dumps(final, indent=2) + "\n", encoding="utf-8")
        if not final["hostExited"] or final["browserProcessesRemaining"] or final["appProcessesRemaining"]:
            raise RuntimeError(f"isolated host cleanup incomplete: {final}")


if __name__ == "__main__":
    raise SystemExit(main())
