#!/usr/bin/env python3
"""Native WebView2 regression for semantic DOCX suggestion controls.

All files, credentials and browser data are synthetic and isolated under
--output-dir. The script never sends a suggestion or calls a model provider.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import queue
import socket
import subprocess
import threading
import time
import urllib.request
from docx import Document

ROOT = Path(__file__).resolve().parents[1]


def request_json(port: int, token: str, path: str, payload: object | None = None) -> object:
    data = json.dumps(payload).encode() if payload is not None else None
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/api/{path}", data=data,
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


def stop_host(process: subprocess.Popen[bytes] | None, exe: Path) -> None:
    if not process or process.poll() is not None:
        return
    process.terminate()
    try:
        process.wait(timeout=8)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=8)
    if os.name == "nt":
        browser = exe.parent / "browser" / "lile-browser.exe"
        try:
            result = subprocess.run(
                ["powershell", "-NoProfile", "-Command",
                 f"Get-CimInstance Win32_Process -Filter 'ParentProcessId = {process.pid}' | Select-Object ProcessId,ExecutablePath | ConvertTo-Json -Compress"],
                capture_output=True, text=True, timeout=8, check=True,
            )
            children = json.loads(result.stdout) if result.stdout.strip() else []
            if isinstance(children, dict):
                children = [children]
            for child in children:
                if Path(child.get("ExecutablePath") or "").resolve() == browser.resolve():
                    subprocess.run(["taskkill", "/PID", str(child["ProcessId"]), "/T", "/F"],
                                   capture_output=True, timeout=8, check=False)
        except Exception:
            pass


def send_tab_to_isolated_host(host_pid: int, browser: Path, start_row: str) -> dict[str, object]:
    if os.name != "nt":
        raise RuntimeError("real native Tab focus verification requires Windows")
    script = r'''
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
$all = @(Get-CimInstance Win32_Process)
$target = [IO.Path]::GetFullPath($env:LILE_BROWSER_EXE)
$parents = [Collections.Generic.HashSet[int]]::new()
[void]$parents.Add([int]$env:LILE_HOST_PID)
$browserPid = 0
for ($depth = 0; $depth -lt 4 -and $browserPid -eq 0; $depth++) {
  foreach ($item in $all) {
    if ($parents.Contains([int]$item.ParentProcessId) -and $item.ExecutablePath -and
        [string]::Equals([IO.Path]::GetFullPath($item.ExecutablePath), $target, [StringComparison]::OrdinalIgnoreCase)) {
      $browserPid = [int]$item.ProcessId; break
    }
  }
  if ($browserPid -eq 0) {
    $next = @($all | Where-Object { $parents.Contains([int]$_.ParentProcessId) } | ForEach-Object { [int]$_.ProcessId })
    $parents = [Collections.Generic.HashSet[int]]::new()
    foreach ($id in $next) { [void]$parents.Add($id) }
  }
}
if ($browserPid -eq 0) { throw 'isolated browser child was not found under the test host' }
$condition = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $browserPid)
$window = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst(
  [System.Windows.Automation.TreeScope]::Children, $condition)
if (-not $window) { throw 'isolated WebView2 top-level window was not found' }
$rowCondition = New-Object System.Windows.Automation.AndCondition(
  (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)),
  (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $env:LILE_UIA_TARGET)))
$row = $window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $rowCondition)
if (-not $row) { throw "returned file row '$env:LILE_UIA_TARGET' was not present in the isolated window" }
$row.SetFocus()
[System.Windows.Forms.SendKeys]::SendWait('{TAB}')
Start-Sleep -Milliseconds 150
$focused = [System.Windows.Automation.AutomationElement]::FocusedElement
[pscustomobject]@{ browserPid=$browserPid; name=$focused.Current.Name; controlType=$focused.Current.ControlType.ProgrammaticName; hasKeyboardFocus=$focused.Current.HasKeyboardFocus } | ConvertTo-Json -Compress
'''
    env = dict(os.environ, LILE_HOST_PID=str(host_pid), LILE_BROWSER_EXE=str(browser.resolve()), LILE_UIA_TARGET=start_row)
    result = subprocess.run(["pwsh", "-NoProfile", "-STA", "-NonInteractive", "-Command", script],
                            capture_output=True, text=True, encoding="utf-8", errors="replace", env=env, timeout=20)
    if result.returncode:
        raise RuntimeError(f"isolated host Tab focus failed: {result.stderr.strip() or result.stdout.strip()}")
    return json.loads(result.stdout.strip())


def make_fixture(path: Path) -> str:
    doc = Document()
    doc.add_paragraph("Paragraph one: synthetic text for local navigation only.")
    target = "Paragraph twenty five: focus restoration must identify this exact text run."
    for index in range(2, 25):
        doc.add_paragraph(f"Paragraph {index:02d}: synthetic local text used only for scroll testing. " * 3)
    doc.add_paragraph(target)
    for index in range(26, 50):
        doc.add_paragraph(f"Paragraph {index:02d}: synthetic local text used only for scroll testing. " * 3)
    path.parent.mkdir(parents=True, exist_ok=True)
    doc.save(path)
    return target


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args()
    exe, output = args.exe.resolve(), args.output_dir.resolve()
    if not exe.is_file() or not (exe.parent / "browser" / "lile-browser.exe").is_file():
        raise FileNotFoundError("candidate executable or native WebView2 browser host is missing")
    output.mkdir(parents=True, exist_ok=True)
    workspace = output / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    target = make_fixture(workspace / "semantic.docx")
    (workspace / "not-docx.txt").write_text("synthetic non-DOCX control\n", encoding="utf-8")
    (workspace / "notes.md").write_text("# Synthetic note\n", encoding="utf-8")
    (workspace / "inventory.csv").write_text("sku,quantity\nTEST-01,3\n", encoding="utf-8")
    for index in range(1, 25):
        (workspace / f"scroll-control-{index:02d}.txt").write_text(f"Synthetic scroll row {index}\n", encoding="utf-8")
    original_hash = hashlib.sha256((workspace / "semantic.docx").read_bytes()).hexdigest()
    data, browser_data = output / "profile", output / "webview-profile"
    env = dict(os.environ, LILE_DATA_DIR=str(data), LILE_BROWSER_DATA_DIR=str(browser_data))
    for key in ("OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "BADLANDS_API_KEY"):
        env.pop(key, None)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env["LILE_PORT"] = str(port)
    log_file = (output / "host.log").open("ab")
    host: subprocess.Popen[bytes] | None = None
    client: subprocess.Popen[str] | None = None
    try:
        host = subprocess.Popen([str(exe), "serve", "--port", str(port)], cwd=ROOT, env=env,
                                stdin=subprocess.DEVNULL, stdout=log_file, stderr=subprocess.STDOUT,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        token = wait_host(host, port, data)
        project = request_json(port, token, "workspaces", {"path": str(workspace)})
        workspace_id = project["id"]
        stop_host(host, exe)
        log_file.close()
        log_file = (output / "host.log").open("ab")
        host = subprocess.Popen([str(exe), "serve", "--port", str(port), "--dev-mcp-workspace", workspace_id, "--open"],
                                cwd=ROOT, env=env, stdin=subprocess.DEVNULL, stdout=log_file, stderr=subprocess.STDOUT,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        token = wait_host(host, port, data)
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
        next_id = 0
        def rpc(method: str, params: dict | None = None, timeout: float = 70) -> dict:
            nonlocal next_id
            next_id += 1
            ident = next_id
            assert client and client.stdin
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
        def denied(name: str, arguments: dict) -> None:
            result = rpc("tools/call", {"name": name, "arguments": arguments})["result"]
            if result.get("isError") is not True:
                raise AssertionError(f"unsafe/invalid {name} request passed: {arguments!r}, {result!r}")

        def failure_text(name: str, arguments: dict) -> str:
            result = rpc("tools/call", {"name": name, "arguments": arguments})["result"]
            if result.get("isError") is not True:
                raise AssertionError(f"{name} unexpectedly succeeded without an existing product control: {result!r}")
            return result.get("content", [{}])[0].get("text", "")

        rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "docx-semantic-regression", "version": "1"}})
        tools = rpc("tools/list")["result"]["tools"]
        names = {tool["name"] for tool in tools}
        required = {"open_suggestion", "cancel_suggestion", "scroll_to", "screen_state", "screenshot"}
        if not required <= names:
            raise AssertionError(f"required semantic tools missing: {required - names}")
        for path in ("notes.md", "inventory.csv"):
            call("list_files")
            file_list = call("screen_state")
            if file_list.get("fileListCount", 0) != 28:
                raise AssertionError(f"workspace list is incomplete before opening {path}: {file_list}")
            call("navigate", {"path": path})
            call("back")
            returned_list = call("screen_state")
            if returned_list.get("drawerOpen") is not True or returned_list.get("fileListCount") != 28:
                raise AssertionError(f"Back did not restore the list after {path}: {returned_list}")
            if returned_list.get("focus", {}).get("testId") != "workspace-file-row":
                raise AssertionError(f"Back did not restore the {path} row focus: {returned_list}")

        bottom_list = call("scroll_to", {"target": "file-list-bottom"})
        if bottom_list.get("scrollRegion") != "file-list" or bottom_list.get("scrollAtBottom") is not True or bottom_list.get("fileListScrollTop", 0) <= 0:
            raise AssertionError(f"semantic file-list-bottom did not scroll the actual file list: {bottom_list}")
        frame = rpc("tools/call", {"name": "screenshot", "arguments": {"actionId": "file-list-bottom"}})["result"]
        (output / "file-list-bottom.png").write_bytes(base64.b64decode(frame["content"][1]["data"]))
        saved_scroll_top = bottom_list["fileListScrollTop"]
        call("navigate", {"path": "notes.md"})
        call("back")
        restored_scroll = call("screen_state")
        if restored_scroll.get("fileListScrollTop") != saved_scroll_top or restored_scroll.get("scrollAtBottom") is not True:
            raise AssertionError(f"Back did not restore the previous file-list scroll position: expected={saved_scroll_top}, actual={restored_scroll}")
        middle_list = call("scroll_to", {"target": "file-list-middle"})
        if middle_list.get("scrollAtTop") is not False or middle_list.get("scrollAtBottom") is not False:
            raise AssertionError(f"semantic file-list-middle did not stop between the list boundaries: {middle_list}")
        saved_middle = middle_list["fileListScrollTop"]
        frame = rpc("tools/call", {"name": "screenshot", "arguments": {"actionId": "file-list-middle"}})["result"]
        (output / "file-list-middle.png").write_bytes(base64.b64decode(frame["content"][1]["data"]))
        call("navigate", {"path": "inventory.csv"})
        call("back")
        restored_middle = call("screen_state")
        if restored_middle.get("fileListScrollTop") != saved_middle or restored_middle.get("scrollAtTop") is not False or restored_middle.get("scrollAtBottom") is not False:
            raise AssertionError(f"Back changed the middle file-list position: expected={saved_middle}, actual={restored_middle}")
        frame = rpc("tools/call", {"name": "screenshot", "arguments": {"actionId": "file-list-middle-back"}})["result"]
        (output / "file-list-middle-back.png").write_bytes(base64.b64decode(frame["content"][1]["data"]))
        assert host is not None
        tab_focus = send_tab_to_isolated_host(host.pid, exe.parent / "browser" / "lile-browser.exe", "inventory.csv")
        tab_state = call("screen_state")
        if tab_focus.get("hasKeyboardFocus") is not True or tab_state.get("focus", {}).get("testId") != "workspace-file-row":
            raise AssertionError(f"real Tab did not move from the returned file row to another file-list control: uia={tab_focus}, state={tab_state}")
        frame = rpc("tools/call", {"name": "screenshot", "arguments": {"actionId": "file-list-tab-focus-visible"}})["result"]
        (output / "file-list-tab-focus-visible.png").write_bytes(base64.b64decode(frame["content"][1]["data"]))
        top_list = call("scroll_to", {"target": "file-list-top"})
        if top_list.get("scrollRegion") != "file-list" or top_list.get("scrollAtTop") is not True or top_list.get("fileListScrollTop") != 0:
            raise AssertionError(f"semantic file-list-top did not return to the list start: {top_list}")

        listing = call("search", {"query": "semantic"})
        frame = rpc("tools/call", {"name": "screenshot", "arguments": {"actionId": "workspace-search"}})["result"]
        (output / "workspace-search.png").write_bytes(base64.b64decode(frame["content"][1]["data"]))
        if listing.get("drawerOpen") is not True or listing.get("fileListCount", 0) != 1 or listing.get("searchActive") is not True:
            raise AssertionError(f"workspace search did not narrow the file list: {listing}")
        call("navigate", {"path": "semantic.docx"})
        call("back")
        list_return = call("screen_state")
        if list_return.get("drawerOpen") is not True or list_return.get("fileListCount", 0) != 1:
            raise AssertionError(f"Back did not restore the workspace file list: {list_return}")
        if list_return.get("searchActive") is not True or list_return.get("focus", {}).get("testId") != "workspace-file-row":
            raise AssertionError(f"Back did not restore the search and file-row focus: {list_return}")
        call("navigate", {"path": "semantic.docx"})
        pre_state = call("screen_state")
        (output / "pre-open-state.json").write_text(json.dumps(pre_state, indent=2) + "\n", encoding="utf-8")
        no_control = failure_text("open_suggestion", {"paragraph": 25})
        if "control did not become available" not in no_control:
            raise AssertionError(f"open_suggestion failed for an unexpected reason: {no_control}")
        focused = call("screen_state")
        if focused.get("activeDocumentParagraph") != 25 or focused.get("dirty") is True:
            raise AssertionError(f"semantic focus did not resolve paragraph 25 without editing: {focused}")
        frame = rpc("tools/call", {"name": "screenshot", "arguments": {"actionId": "docx-paragraph-focused"}})["result"]
        (output / "paragraph-focused.png").write_bytes(base64.b64decode(frame["content"][1]["data"]))
        bottom_state = call("scroll_to", {"target": "document-bottom"})
        if bottom_state.get("scrollRegion") != "docx-editor" or bottom_state.get("scrollAtBottom") is not True:
            raise AssertionError(f"semantic document-bottom did not reach the editor bottom: {bottom_state}")
        top_state = call("scroll_to", {"target": "document-top"})
        if top_state.get("scrollAtTop") is not True:
            raise AssertionError(f"semantic document-top did not reach the editor top: {top_state}")
        denied("cancel_suggestion", {})
        denied("open_suggestion", {"paragraph": 0})
        denied("open_suggestion", {"paragraph": 10001})
        denied("scroll_to", {"target": "arbitrary"})
        call("navigate", {"path": "not-docx.txt"})
        denied("open_suggestion", {"paragraph": 1})
        if hashlib.sha256((workspace / "semantic.docx").read_bytes()).hexdigest() != original_hash:
            raise AssertionError("opening/cancelling the suggestion modified the original DOCX")
        report = {"tools": sorted(names), "list_return": list_return, "tab_focus_uia": tab_focus, "tab_focus_state": tab_state, "file_list_bottom": bottom_list, "file_list_restored_after_back": restored_scroll, "file_list_middle": middle_list, "file_list_middle_restored_after_back": restored_middle, "file_list_top": top_list, "open_suggestion_without_product_control": no_control,
                  "focused_paragraph": focused, "bottom": bottom_state, "top": top_state,
                  "negative_cases": ["paragraph 0", "paragraph above bound", "unknown scroll target", "cancel with no open panel", "non-DOCX current file"],
                  "model_request_sent": False, "dirty": False, "source_hash_unchanged": True}
        (output / "result.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(report, indent=2))
        return 0
    finally:
        if client and client.poll() is None:
            if client.stdin:
                client.stdin.close()
            try:
                client.wait(timeout=5)
            except subprocess.TimeoutExpired:
                client.kill()
        stop_host(host, exe)
        if not log_file.closed:
            log_file.close()

if __name__ == "__main__":
    raise SystemExit(main())
