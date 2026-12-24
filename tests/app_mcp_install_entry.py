#!/usr/bin/env python3
"""Native WebView2 check for the isolated Skill install and Lite App entry.

The opted-in test profile contains one fixed synthetic Skill fixture. The MCP
opens the normal review UI, tests cancellation, and confirms installation
through its real button. It then opens the Lite App Manager and verifies a new
WebView2 child under the test host. The manager does not yet publish an
app-MCP screenshot/state surface, so the captured frame is labelled as the
main window after manager launch. Shutdown uses WM_CLOSE for exact owned
WebView2 child PIDs and the host's graceful stop command, with no force-kill.
"""
from __future__ import annotations

import argparse
import base64
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import queue
import socket
import subprocess
import threading
import time

from app_mcp_deliveries import request_json, wait_host

ROOT = Path(__file__).resolve().parents[1]


def browser_children(parent_pid: int, browser: Path) -> list[dict]:
    command = (
        f"Get-CimInstance Win32_Process -Filter 'ParentProcessId = {parent_pid}' | "
        "Select-Object ProcessId,ParentProcessId,ExecutablePath,CreationDate | ConvertTo-Json -Compress"
    )
    listing = subprocess.run(["powershell", "-NoProfile", "-Command", command], check=True,
                             capture_output=True, text=True, timeout=8).stdout.strip()
    children = json.loads(listing) if listing else []
    if isinstance(children, dict):
        children = [children]
    expected = str(browser.resolve()).casefold()
    return [row for row in children if str(Path(row.get("ExecutablePath") or "").resolve()).casefold() == expected]


def close_browser_children(parent_pid: int, browser: Path, pids: set[int]) -> dict:
    if os.name != "nt":
        raise RuntimeError("graceful native window close is Windows-only")
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    enum_windows = user32.EnumWindows
    enum_windows.argtypes = [ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM), wintypes.LPARAM]
    enum_windows.restype = wintypes.BOOL
    get_owner = user32.GetWindowThreadProcessId
    get_owner.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    get_owner.restype = wintypes.DWORD
    is_visible = user32.IsWindowVisible
    is_visible.argtypes = [wintypes.HWND]
    is_visible.restype = wintypes.BOOL
    get_ancestor = user32.GetAncestor
    get_ancestor.argtypes = [wintypes.HWND, wintypes.UINT]
    get_ancestor.restype = wintypes.HWND
    post_message = user32.PostMessageW
    post_message.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    post_message.restype = wintypes.BOOL
    hwnds: list[int] = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def collect(hwnd: int, _param: int) -> bool:
        owner = wintypes.DWORD()
        get_owner(hwnd, ctypes.byref(owner))
        if owner.value in pids and is_visible(hwnd) and get_ancestor(hwnd, 2) == hwnd:
            hwnds.append(int(hwnd))
        return True

    enum_windows(collect, 0)
    closed = []
    for hwnd in hwnds:
        owner = wintypes.DWORD()
        get_owner(hwnd, ctypes.byref(owner))
        if owner.value in pids and post_message(hwnd, 0x0010, 0, 0):
            closed.append({"hwnd": hwnd, "pid": owner.value, "message": "WM_CLOSE"})
    deadline = time.monotonic() + 8
    remaining = sorted(pids)
    while time.monotonic() < deadline:
        live = browser_children(parent_pid, browser)
        live_pids = {int(row["ProcessId"]) for row in live}
        remaining = sorted(pids & live_pids)
        if not remaining:
            break
        time.sleep(0.1)
    if remaining:
        raise RuntimeError(f"owned WebView2 hosts did not close normally: PIDs {remaining}")
    return {"requested": sorted(pids), "closedWindows": closed, "remaining": []}


def stop_test_server(process: subprocess.Popen[bytes], exe: Path, port: int, env: dict) -> None:
    response = subprocess.run([str(exe), "stop", "--port", str(port)], env=env,
                              capture_output=True, text=True, timeout=12)
    if response.returncode != 0:
        raise RuntimeError(f"isolated host did not acknowledge graceful stop: {response.stderr.strip()}")
    process.wait(timeout=12)


def visible_windows(pids: set[int]) -> list[dict]:
    if os.name != "nt":
        raise RuntimeError("native window ownership checks are Windows-only")
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    enum_windows = user32.EnumWindows
    enum_windows.argtypes = [ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM), wintypes.LPARAM]
    enum_windows.restype = wintypes.BOOL
    get_owner = user32.GetWindowThreadProcessId
    get_owner.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    get_owner.restype = wintypes.DWORD
    is_visible = user32.IsWindowVisible
    is_visible.argtypes = [wintypes.HWND]
    is_visible.restype = wintypes.BOOL
    get_text = user32.GetWindowTextW
    get_text.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    get_text.restype = ctypes.c_int
    rows: list[dict] = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def collect(hwnd: int, _param: int) -> bool:
        owner = wintypes.DWORD()
        get_owner(hwnd, ctypes.byref(owner))
        if owner.value in pids and is_visible(hwnd):
            title = ctypes.create_unicode_buffer(512)
            get_text(hwnd, title, len(title))
            rows.append({"hwnd": int(hwnd), "pid": owner.value, "title": title.value})
        return True

    enum_windows(collect, 0)
    return rows


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args()
    exe, output = args.exe.resolve(), args.output_dir.resolve()
    browser = exe.parent / "browser" / "lile-browser.exe"
    if not exe.is_file() or not browser.is_file():
        raise FileNotFoundError("candidate or packaged native WebView2 host is missing")
    output.mkdir(parents=True, exist_ok=True)
    workspace = output / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    data, profile = output / "profile", output / "webview-profile"
    fixture = data / "dev-test-fixtures" / "installable-skill"
    fixture.mkdir(parents=True, exist_ok=True)
    (fixture / "SKILL.md").write_text(
        "---\nname: installable-skill\ndescription: Synthetic local test fixture.\n---\n", encoding="utf-8", newline="\n")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = os.environ.copy()
    for name in list(env):
        if name.upper().startswith("LILE_") or name.upper() in {
            "OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "BADLANDS_API_KEY"
        }:
            env.pop(name, None)
    env.update(LILE_DATA_DIR=str(data), LILE_BROWSER_DATA_DIR=str(profile), LILE_PORT=str(port))
    log = (output / "host.log").open("ab")
    host: subprocess.Popen[bytes] | None = None
    client: subprocess.Popen[str] | None = None
    closed_window_log: list[dict] = []
    try:
        host = subprocess.Popen([str(exe), "serve", "--port", str(port)], cwd=ROOT, env=env,
                                stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        token = wait_host(host, port, data)
        project = request_json(port, token, "workspaces", {"path": str(workspace)})
        workspace_id = project["id"]
        stop_test_server(host, exe, port, env)
        host = subprocess.Popen([str(exe), "serve", "--port", str(port), "--dev-mcp-workspace", workspace_id,
                                 "--dev-mcp-test-install-fixture", "--open"],
                                cwd=ROOT, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        wait_host(host, port, data)
        startup_deadline = time.monotonic() + 20
        while time.monotonic() < startup_deadline and not browser_children(host.pid, browser):
            time.sleep(0.1)
        initial_browser_rows = browser_children(host.pid, browser)
        if not initial_browser_rows:
            raise TimeoutError("the isolated native WebView2 window did not start")
        initial_browser_pids = {int(row["ProcessId"]) for row in initial_browser_rows}
        client = subprocess.Popen([str(exe), "app-mcp", "--port", str(port), "--workspace-id", workspace_id],
                                  cwd=ROOT, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  text=True, encoding="utf-8", bufsize=1,
                                  creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        messages: queue.Queue[dict] = queue.Queue()

        def read_messages() -> None:
            assert client and client.stdout
            for line in client.stdout:
                try:
                    messages.put(json.loads(line))
                except json.JSONDecodeError:
                    messages.put({"bad_line": line})

        threading.Thread(target=read_messages, daemon=True).start()
        sequence = 0

        def rpc(method: str, params: dict | None = None) -> dict:
            nonlocal sequence
            assert client and client.stdin
            sequence += 1
            ident = sequence
            client.stdin.write(json.dumps({"jsonrpc": "2.0", "id": ident, "method": method, "params": params or {}}) + "\n")
            client.stdin.flush()
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                try:
                    response = messages.get(timeout=0.25)
                except queue.Empty:
                    if client.poll() is not None:
                        raise RuntimeError("app MCP client exited")
                    continue
                if response.get("id") == ident:
                    return response
            raise TimeoutError(f"app MCP {method} timed out")

        def call(name: str, arguments: dict | None = None) -> dict:
            result = rpc("tools/call", {"name": name, "arguments": arguments or {}})["result"]
            if result.get("isError"):
                raise RuntimeError(result.get("content", [{}])[0].get("text", "tool failed"))
            return json.loads(result["content"][0]["text"])

        def wait_for_state(predicate, label: str) -> dict:
            deadline = time.monotonic() + 20
            last: dict = {}
            while time.monotonic() < deadline:
                last = call("screen_state")
                if predicate(last):
                    return last
                time.sleep(0.1)
            raise TimeoutError(f"{label} state did not arrive: {last}")

        rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                            "clientInfo": {"name": "install-entry-native-check", "version": "1"}})
        names = {item["name"] for item in rpc("tools/list")["result"]["tools"]}
        if not {"screen_state", "navigate", "screenshot"} <= names:
            raise AssertionError(f"required app MCP tools are missing: {names}")
        before = wait_for_state(lambda state: "providerReady" in state and "taskRunning" in state,
                                "initial provider/task")
        if before.get("providerReady") is not False or before.get("taskRunning") is not False:
            raise AssertionError(f"fresh test profile is not idle and unconfigured: {before}")
        state = call("navigate", {"destination": "skills"})
        if state.get("dialog") != "skills":
            raise AssertionError(f"My skills did not open through the semantic app MCP: {state}")
        frame = rpc("tools/call", {"name": "screenshot", "arguments": {"actionId": "my-skills-install-entry"}})["result"]
        image = next((item for item in frame.get("content", []) if item.get("type") == "image"), None)
        if not image:
            raise AssertionError("native app screenshot did not return MCP image content")
        my_skills_png = output / "my-skills-install-entry.png"
        my_skills_png.write_bytes(base64.b64decode(image["data"]))
        call("back")
        call("navigate", {"destination": "settings", "section": "general"})
        manager_state = call("navigate", {"destination": "skills"})
        if manager_state.get("dialog") != "skills":
            raise AssertionError(f"Manage skills did not open through its normal Settings control: {manager_state}")
        frame = rpc("tools/call", {"name": "screenshot", "arguments": {"actionId": "installed-skills-manager"}})["result"]
        image = next((item for item in frame.get("content", []) if item.get("type") == "image"), None)
        if not image:
            raise AssertionError("native app screenshot did not return MCP image content")
        manager_png = output / "installed-skills-manager.png"
        manager_png.write_bytes(base64.b64decode(image["data"]))
        manager_state = wait_for_state(lambda current: current.get("dialog") == "skills", "Skills manager")
        call("preview_skill_fixture")
        preview = wait_for_state(lambda current: current.get("skillInstallPreviewPresent") is True, "Skill preview")
        preview_frame = rpc("tools/call", {"name": "screenshot", "arguments": {"actionId": "synthetic-skill-preview"}})["result"]
        preview_png = output / "synthetic-skill-preview.png"
        preview_png.write_bytes(base64.b64decode(next(item for item in preview_frame["content"] if item.get("type") == "image")["data"]))
        call("cancel_skill_fixture")
        cancelled = wait_for_state(lambda current: current.get("skillInstallPreviewPresent") is False, "Skill review cancellation")
        if cancelled.get("skillInstallNoticePresent") is True:
            raise AssertionError("cancelled Skill review produced an install success notice")
        cancelled_frame = rpc("tools/call", {"name": "screenshot", "arguments": {"actionId": "synthetic-skill-cancelled"}})["result"]
        cancelled_png = output / "synthetic-skill-cancelled.png"
        cancelled_png.write_bytes(base64.b64decode(next(item for item in cancelled_frame["content"] if item.get("type") == "image")["data"]))
        call("preview_skill_fixture")
        second_preview = wait_for_state(lambda current: current.get("skillInstallPreviewPresent") is True, "second Skill preview")
        second_preview_frame = rpc("tools/call", {"name": "screenshot", "arguments": {"actionId": "synthetic-skill-second-preview"}})["result"]
        second_preview_png = output / "synthetic-skill-second-preview.png"
        second_preview_png.write_bytes(base64.b64decode(next(item for item in second_preview_frame["content"] if item.get("type") == "image")["data"]))
        call("confirm_skill_fixture")
        installed = wait_for_state(lambda current: current.get("skillInstallNoticePresent") is True and current.get("skillInstallPreviewPresent") is False,
                                   "confirmed Skill install")
        install_frame = rpc("tools/call", {"name": "screenshot", "arguments": {"actionId": "synthetic-skill-installed"}})["result"]
        installed_png = output / "synthetic-skill-installed.png"
        installed_png.write_bytes(base64.b64decode(next(item for item in install_frame["content"] if item.get("type") == "image")["data"]))
        call("open_apps_manager")
        apps_state = wait_for_state(lambda current: current.get("appsManagerLaunchState") == "started" and
                                    current.get("managerTicketClaimed") is True,
                                    "Lite App Manager launch")
        manager_deadline = time.monotonic() + 15
        manager_rows: list[dict] = []
        while time.monotonic() < manager_deadline:
            manager_rows = [row for row in browser_children(host.pid, browser)
                            if int(row["ProcessId"]) not in initial_browser_pids]
            if manager_rows:
                break
            time.sleep(0.1)
        if not manager_rows:
            raise TimeoutError("Lite App Manager did not create a distinct native WebView2 child")
        manager_pids = {int(row["ProcessId"]) for row in manager_rows}
        visible_at_launch = visible_windows(initial_browser_pids | manager_pids)
        visible_pids = {int(row["pid"]) for row in visible_at_launch}
        if not initial_browser_pids <= visible_pids or not manager_pids <= visible_pids:
            raise AssertionError(f"both isolated WebView2 windows were not visible together: {visible_at_launch}")
        manager_titles = [row["title"] for row in visible_at_launch if row["pid"] in manager_pids]
        if not any("Lite App Manager" in title for title in manager_titles):
            raise AssertionError(f"manager window did not show its expected UI title after its launch ticket was claimed: {visible_at_launch}")
        manager_window_state = {"opened": True, "launchTicketClaimed": True, "ownedWebViewChildren": manager_rows,
                                "visibleWindowsAtLaunch": visible_at_launch,
                                "stateSource": "dev-profile claim counter and visible title belonging to exact child host"}
        apps_frame = rpc("tools/call", {"name": "screenshot", "arguments": {"actionId": "liteapp-manager-open"}})["result"]
        apps_png = output / "main-window-after-manager-launch.png"
        apps_png.write_bytes(base64.b64decode(next(item for item in apps_frame["content"] if item.get("type") == "image")["data"]))
        closed_window_log.append(close_browser_children(host.pid, browser, initial_browser_pids))
        result = {"tools": sorted(names), "before": before, "mySkills": state,
                  "manager": manager_state, "skillPreview": preview, "skillCancel": cancelled,
                  "skillInstalled": installed, "appsManager": apps_state, "managerWindowState": manager_window_state,
                  "secondSkillPreview": second_preview,
                  "screenshots": [str(my_skills_png), str(manager_png), str(preview_png), str(cancelled_png),
                                  str(second_preview_png), str(installed_png), str(apps_png)],
                  "modelCalls": 0, "installConfirmed": True, "fixtureOnly": True,
                  "browserChildrenAtManagerOpen": manager_rows, "closedInitialWindow": closed_window_log}
        (output / "result.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        print(json.dumps({"dialog": manager_state.get("dialog"), "appsManagerLaunchState": apps_state.get("appsManagerLaunchState"),
                          "screenshots": result["screenshots"], "providerReady": before.get("providerReady"),
                          "modelCalls": 0, "fixtureOnly": True, "managerState": manager_window_state}, indent=2))
        return 0
    finally:
        cleanup = {"corePid": host.pid if host else None, "requestedWindows": [],
                   "gracefulHostStop": False, "hostExitCode": None}
        if client and client.poll() is None:
            if client.stdin:
                client.stdin.close()
            try:
                client.wait(timeout=5)
            except subprocess.TimeoutExpired:
                raise RuntimeError("owned app MCP client did not close after stdin EOF; left running for safe inspection")
        if host:
            owned = browser_children(host.pid, browser)
            owned_pids = {int(row["ProcessId"]) for row in owned}
            if owned_pids:
                entry = close_browser_children(host.pid, browser, owned_pids)
                closed_window_log.append(entry)
                cleanup["requestedWindows"] = entry["closedWindows"]
            if host.poll() is None:
                stop_test_server(host, exe, port, env)
                cleanup["gracefulHostStop"] = True
            cleanup["hostExitCode"] = host.poll()
        (output / "cleanup.json").write_text(json.dumps(cleanup, indent=2) + "\n", encoding="utf-8", newline="\n")
        if not log.closed:
            log.close()


if __name__ == "__main__":
    raise SystemExit(main())
