#!/usr/bin/env python3
"""Native WebView2 regression for the app MCP Deliveries/back round trip.

Run on Windows with a candidate that includes its browser host, for example:
  python tests/app_mcp_deliveries.py --exe build/qa-app-mcp-v15/Lite-Cowork.exe
All server data, browser state, logs, and PNG evidence stay under --output-dir.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
from pathlib import Path
import queue
import subprocess
import threading
import time
import urllib.request


ROOT = Path(__file__).resolve().parents[1]


def request_json(port: int, token: str, path: str, payload: object | None = None) -> object:
    data = json.dumps(payload).encode() if payload is not None else None
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/api/{path}",
        data=data,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST" if payload is not None else "GET",
    )
    with urllib.request.urlopen(request, timeout=8) as response:
        return json.loads(response.read().decode())


def wait_host(process: subprocess.Popen[bytes], port: int, data: Path) -> str:
    deadline = time.monotonic() + 25
    token_path = data / "local.token"
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"test host exited with code {process.returncode}")
        if token_path.exists():
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=1) as response:
                    if response.status < 500:
                        return token_path.read_text(encoding="utf-8").strip()
            except OSError:
                pass
        time.sleep(0.1)
    raise TimeoutError("test host did not start")


def stop_test_host(process: subprocess.Popen[bytes], exe: Path, timeout: int = 8) -> None:
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=timeout)
    if os.name != "nt":
        return
    # Close only a browser child launched by this exact test host. Never match
    # another app instance by process name or window title.
    expected_browser = exe.parent / "browser" / "lile-browser.exe"
    try:
        import subprocess as sp

        listing = sp.run(
            ["powershell", "-NoProfile", "-Command",
             f"Get-CimInstance Win32_Process -Filter 'ParentProcessId = {process.pid}' | "
             "Select-Object ProcessId,ExecutablePath | ConvertTo-Json -Compress"],
            check=True, capture_output=True, text=True, timeout=8,
        ).stdout.strip()
        children = json.loads(listing) if listing else []
        if isinstance(children, dict):
            children = [children]
        for child in children:
            if Path(child.get("ExecutablePath") or "").resolve() == expected_browser.resolve():
                sp.run(["taskkill", "/PID", str(child["ProcessId"]), "/T", "/F"],
                       check=False, capture_output=True, timeout=8)
    except Exception:
        # Failure to identify the child is reported by the caller's process
        # inventory; do not fall back to a global process-name kill.
        pass


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--port", type=int, default=0)
    args = parser.parse_args()
    exe = args.exe.resolve()
    if not exe.is_file():
        raise FileNotFoundError(exe)
    browser = exe.parent / "browser" / "lile-browser.exe"
    if not browser.is_file():
        raise FileNotFoundError(f"native WebView2 host is missing: {browser}")
    output = args.output_dir.resolve()
    output.mkdir(parents=True, exist_ok=True)
    data = output / "profile"
    browser_data = output / "webview-profile"
    workspace = output / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    (workspace / "readme.txt").write_text("synthetic workspace only\n", encoding="utf-8")
    port = args.port or 0
    env = dict(os.environ, LILE_DATA_DIR=str(data), LILE_BROWSER_DATA_DIR=str(browser_data))
    for name in ("OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "BADLANDS_API_KEY"):
        env.pop(name, None)
    host_log = (output / "host.log").open("ab")
    host: subprocess.Popen[bytes] | None = None
    client: subprocess.Popen[str] | None = None
    try:
        # Use a free ephemeral port if the caller did not pin one.
        import socket

        if not port:
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
        env["LILE_PORT"] = str(port)
        host = subprocess.Popen([str(exe), "serve", "--port", str(port)], cwd=ROOT, env=env,
                                stdin=subprocess.DEVNULL, stdout=host_log, stderr=subprocess.STDOUT,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        token = wait_host(host, port, data)
        project = request_json(port, token, "workspaces", {"path": str(workspace)})
        workspace_id = project["id"]
        stop_test_host(host, exe)
        host_log.close()
        host_log = (output / "host.log").open("ab")
        host = subprocess.Popen(
            [str(exe), "serve", "--port", str(port), "--dev-mcp-workspace", workspace_id, "--open"],
            cwd=ROOT, env=env, stdin=subprocess.DEVNULL, stdout=host_log, stderr=subprocess.STDOUT,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        token = wait_host(host, port, data)
        client = subprocess.Popen(
            [str(exe), "app-mcp", "--port", str(port), "--workspace-id", workspace_id],
            cwd=ROOT, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", bufsize=1,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        messages: queue.Queue[dict] = queue.Queue()

        def read_messages() -> None:
            assert client and client.stdout
            for line in client.stdout:
                try:
                    messages.put(json.loads(line))
                except json.JSONDecodeError:
                    messages.put({"bad_line": line})

        threading.Thread(target=read_messages, daemon=True).start()
        next_id = 0

        def rpc(method: str, params: dict | None = None, timeout: float = 70) -> dict:
            nonlocal next_id
            assert client and client.stdin
            next_id += 1
            ident = next_id
            client.stdin.write(json.dumps({"jsonrpc": "2.0", "id": ident, "method": method, "params": params or {}}) + "\n")
            client.stdin.flush()
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                try:
                    message = messages.get(timeout=0.25)
                except queue.Empty:
                    if client.poll() is not None:
                        raise RuntimeError("app MCP client exited")
                    continue
                if message.get("id") == ident:
                    return message
            raise TimeoutError(f"app MCP {method} timed out")

        def call(name: str, arguments: dict | None = None) -> dict:
            result = rpc("tools/call", {"name": name, "arguments": arguments or {}})["result"]
            if result.get("isError"):
                raise RuntimeError(result.get("content", [{}])[0].get("text", "tool failed"))
            return json.loads(result["content"][0]["text"])

        rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                            "clientInfo": {"name": "deliveries-regression", "version": "1"}})
        listed = rpc("tools/list")["result"]["tools"]
        if not any(tool.get("name") == "navigate" for tool in listed):
            raise AssertionError("app MCP navigate tool missing")
        opened = call("navigate", {"destination": "deliveries"})
        if opened.get("dialog") != "deliveries" or opened.get("dialogOpen") is not True:
            raise AssertionError(f"Deliveries did not open: {opened}")
        frame = rpc("tools/call", {"name": "screenshot", "arguments": {"actionId": "deliveries-open"}})["result"]
        (output / "deliveries-open.png").write_bytes(base64.b64decode(frame["content"][1]["data"]))
        observed = call("screen_state")
        if observed.get("dialogOpen") is not True or observed.get("page") != "dialog:deliveries":
            raise AssertionError(f"screen_state did not report open Deliveries: {observed}")
        returned = call("back")
        if returned.get("dialogOpen") is not False or returned.get("dialog") is not None:
            raise AssertionError(f"Back left Deliveries open: {returned}")
        after_back = call("screen_state")
        if after_back.get("dialogOpen") is not False or after_back.get("page") == "dialog:deliveries":
            raise AssertionError(f"screen_state retained stale Deliveries state: {after_back}")
        if after_back.get("focus", {}).get("testId") != "nav-deliveries":
            raise AssertionError(f"closing Deliveries did not restore focus to its opener: {after_back}")
        frame = rpc("tools/call", {"name": "screenshot", "arguments": {"actionId": "deliveries-back"}})["result"]
        (output / "deliveries-back.png").write_bytes(base64.b64decode(frame["content"][1]["data"]))
        result = {"tool_count": len(listed), "open": opened, "screen_after_open": observed,
                  "back": returned, "screen_after_back": after_back}
        (output / "result.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(result, indent=2))
        return 0
    finally:
        if client and client.poll() is None:
            if client.stdin:
                client.stdin.close()
            try:
                client.wait(timeout=5)
            except subprocess.TimeoutExpired:
                client.kill()
        if host:
            stop_test_host(host, exe)
        if not host_log.closed:
            host_log.close()


if __name__ == "__main__":
    raise SystemExit(main())
