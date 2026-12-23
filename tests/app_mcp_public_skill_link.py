#!/usr/bin/env python3
"""Exercise a pinned public Skill in an isolated desktop profile. Cancel the two-step preview, then confirm a direct request and verify the installed files without invoking the Skill."""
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

from app_mcp_deliveries import request_json, wait_host
from app_mcp_install_entry import browser_children, close_browser_children, stop_test_server

ROOT = Path(__file__).resolve().parents[1]
SAMPLE = "https://github.com/nicoloboschi/my-skills/tree/7ccb98a9db752e3dfad7656f734cfcc4a4b43248/skills/nocrap"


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
    data.mkdir(parents=True, exist_ok=True)
    profile.mkdir(parents=True, exist_ok=True)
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
    cleanup: dict = {"status": "started", "output": str(output)}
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
        token = wait_host(host, port, data)
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline and not browser_children(host.pid, browser):
            time.sleep(0.1)
        owned_rows = browser_children(host.pid, browser)
        if not owned_rows:
            raise TimeoutError("isolated native WebView2 window did not start")
        owned_pids = {int(row["ProcessId"]) for row in owned_rows}
        cleanup["window_ownership"] = {"host_pid": host.pid, "browser_path": str(browser),
                                       "owned_browser_processes_at_start": owned_rows,
                                       "owned_pids_at_start": sorted(owned_pids)}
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
            deadline = time.monotonic() + 35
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

        def wait_state(predicate, label: str) -> dict:
            deadline = time.monotonic() + 45
            last: dict = {}
            while time.monotonic() < deadline:
                last = call("screen_state")
                if predicate(last):
                    return last
                time.sleep(0.1)
            raise TimeoutError(f"{label} state did not arrive: {last}")

        rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                            "clientInfo": {"name": "public-skill-link-test", "version": "1"}})
        tools = {item["name"] for item in rpc("tools/list")["result"]["tools"]}
        if not {"screen_state", "navigate", "screenshot"} <= tools:
            raise AssertionError(f"required app MCP tools missing: {tools}")
        call("navigate", {"destination": "home"})
        state = call("screen_state")
        if state.get("dialog") not in (None, ""):
            raise AssertionError(f"New task composer did not open cleanly: {state}")

        def capture(label: str) -> Path:
            frame_result = rpc("tools/call", {"name": "screenshot", "arguments": {"actionId": label}})["result"]
            frame_image = next((item for item in frame_result.get("content", []) if item.get("type") == "image"), None)
            if not frame_image:
                raise AssertionError("native WebView2 screenshot did not return image content")
            path = output / f"{label}.png"
            path.write_bytes(base64.b64decode(frame_image["data"]))
            return path

        waiting_shot = None
        preview_shots: list[str] = []
        try:
            call("submit_public_skill_link_chat_sample", {"choice": "request"})
            waiting = call("screen_state")
            if waiting.get("skillLinkAwaiting") is not True or waiting.get("dialogOpen"):
                raise AssertionError(f"explicit chat request did not enter local URL wait: {waiting}")
            waiting_shot = capture("chat-link-waiting")
            call("submit_public_skill_link_chat_sample", {"choice": "url"})
            result = wait_state(lambda value: value.get("skillInstallPreviewPresent") is True,
                                "public GitHub Skill chat preview")
            preview_shots.append(str(capture("chat-link-preview-two-step")))
            details = result.get("skillInstallPreviewDetails") or {}
            expected = {"name": "nocrap", "repository": "nicoloboschi/my-skills", "skillPath": "skills/nocrap",
                        "commit": "7ccb98a9db752e3dfad7656f734cfcc4a4b43248", "fileCount": 2, "totalBytes": 1685}
            if any(details.get(key) != value for key, value in expected.items()):
                raise AssertionError(f"real chat preview metadata differs from the fixed public sample: {details}")
            call("cancel_public_skill_link_sample")
            cancelled_two_step = wait_state(lambda value: value.get("skillInstallPreviewPresent") is False and value.get("skillInstallInline") is False,
                                             "cancelled two-step chat preview")
            preview_shots.append(str(capture("chat-link-cancelled")))
            cancelled_skill_dir = data / "skills" / "nocrap"
            if cancelled_skill_dir.exists():
                raise AssertionError(f"cancelled preview unexpectedly wrote Skill files: {cancelled_skill_dir}")

            call("submit_public_skill_link_chat_sample", {"choice": "direct"})
            direct = wait_state(lambda value: value.get("skillInstallPreviewPresent") is True,
                                "direct chat Skill preview")
            preview_shots.append(str(capture("chat-link-preview-direct")))
            if direct.get("dialogOpen"):
                raise AssertionError("direct chat install request opened a modal instead of an inline review")
            call("confirm_public_skill_link_chat_sample")
            installed = wait_state(lambda value: value.get("skillInstallPreviewPresent") is False and value.get("skillInstallNoticePresent") is True,
                                   "confirmed direct chat install")
            preview_shots.append(str(capture("chat-link-installed")))
            installed_skill = data / "skills" / "nocrap" / "SKILL.md"
            installed_readme = installed_skill.parent / "README.md"
            expected_sha256 = {
                "SKILL.md": "541D55BEE390368CAB13B0D1B62A4CAE10441300CCAEEF6DDEDFBEE917BCBDD1",
                "README.md": "806E691CF90C7586C9E3D43EB2F38D429D5AB8FB5AC7ABB4DC37E97974632EA8",
            }
            for path in (installed_skill, installed_readme):
                if not path.is_file():
                    raise AssertionError(f"confirmed Skill file was not written in the isolated profile: {path}")
            installed_sha256 = {path.name: hashlib.sha256(path.read_bytes()).hexdigest().upper()
                                for path in (installed_skill, installed_readme)}
            if installed_sha256 != expected_sha256:
                raise AssertionError(f"installed fixed Skill file hashes differed: {installed_sha256}")
            cancelled = wait_state(lambda value: value.get("skillInstallPreviewPresent") is False,
                                   "completed direct chat preview")
        except Exception as exc:
            try:
                failure_shot = capture("chat-link-failure")
            except Exception:
                failure_shot = None
            (output / "failure.json").write_text(json.dumps({"error": str(exc), "screenshot": str(failure_shot) if failure_shot else None}, indent=2), encoding="utf-8")
            raise
        body = {"sample_url": SAMPLE, "state": direct, "preview": direct.get("skillInstallPreviewDetails"),
                "waiting_screenshot": str(waiting_shot), "preview_screenshots": preview_shots,
                "cancelled_two_step_state": cancelled_two_step, "installed_state": installed, "isolated_install_path": str(installed_skill),
                "cancelled_state": cancelled, "cancelled_target_absent": True,
                "installed_files_sha256": installed_sha256, "confirmed": True, "executed": False,
                "provider_ready": direct.get("providerReady"), "model_calls": "not measured"}
        (output / "preview-result.json").write_text(json.dumps(body, indent=2), encoding="utf-8")
        cleanup["cancelled"] = True
        cleanup["cancelled_state"] = cancelled
        print(json.dumps(body, ensure_ascii=False))
        return 0
    finally:
        if client and client.poll() is None:
            client.stdin and client.stdin.close()
            try:
                client.wait(timeout=5)
            except subprocess.TimeoutExpired:
                cleanup["app_mcp_client_exit"] = "timed out; left process untouched"
        if host and host.poll() is None:
            current = browser_children(host.pid, browser)
            pids = {int(row["ProcessId"]) for row in current}
            cleanup.setdefault("window_ownership", {}).update({"owned_browser_processes_at_end": current,
                                                                 "owned_pids_at_end": sorted(pids)})
            if pids:
                cleanup["browser_close"] = close_browser_children(host.pid, browser, pids)
            try:
                stop_test_server(host, exe, port, env)
                cleanup["server_stopped"] = True
            except Exception as exc:  # noqa: BLE001 - preserve cleanup evidence
                cleanup["server_stop_error"] = str(exc)
        log.close()
        (output / "cleanup.json").write_text(json.dumps(cleanup, indent=2), encoding="utf-8")


if __name__ == "__main__":
    raise SystemExit(main())
