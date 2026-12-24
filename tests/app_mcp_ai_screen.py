#!/usr/bin/env python3
"""Native WebView2 AI-screen and local provider-settings regression fixtures."""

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

from app_mcp_deliveries import request_json, stop_test_host, wait_host


ROOT = Path(__file__).resolve().parents[1]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args()
    exe, output = args.exe.resolve(), args.output_dir.resolve()
    if not exe.is_file():
        raise FileNotFoundError(exe)
    if not (exe.parent / "browser" / "lile-browser.exe").is_file():
        raise FileNotFoundError("native WebView2 host is missing")
    output.mkdir(parents=True, exist_ok=True)
    workspace = output / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    (workspace / "synthetic-note.txt").write_text("Synthetic QA fixture; no user data.\n", encoding="utf-8")
    data, browser_data = output / "profile", output / "webview-profile"
    import socket
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = dict(os.environ, LILE_DATA_DIR=str(data), LILE_BROWSER_DATA_DIR=str(browser_data), LILE_PORT=str(port))
    for name in ("OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "BADLANDS_API_KEY"):
        env.pop(name, None)
    log = (output / "host.log").open("ab")
    host = client = None
    try:
        host = subprocess.Popen([str(exe), "serve", "--port", str(port)], cwd=ROOT, env=env,
                                stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        token = wait_host(host, port, data)
        initial_state = request_json(port, token, "state")
        provider_config = initial_state.get("settings", {}).get("config", {})
        if (provider_config.get("provider") != "badlandslabs" or
                provider_config.get("baseUrl") != "https://api.badlandslabs.com/v1" or
                provider_config.get("model") != "badlands/auto" or initial_state.get("ready") is not False):
            raise AssertionError(f"fresh isolated host has unexpected Badlands settings: {provider_config}")
        project = request_json(port, token, "workspaces", {"path": str(workspace)})
        workspace_id = project["id"]
        stop_test_host(host, exe)
        log.close()
        log = (output / "host.log").open("ab")
        host = subprocess.Popen([str(exe), "serve", "--port", str(port), "--dev-mcp-workspace", workspace_id, "--open"],
                                cwd=ROOT, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        wait_host(host, port, data)
        client = subprocess.Popen([str(exe), "app-mcp", "--port", str(port), "--workspace-id", workspace_id],
                                  cwd=ROOT, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  text=True, encoding="utf-8", bufsize=1,
                                  creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        messages: queue.Queue[dict] = queue.Queue()

        def reader() -> None:
            assert client and client.stdout
            for line in client.stdout:
                try:
                    messages.put(json.loads(line))
                except json.JSONDecodeError:
                    messages.put({"bad_line": line})

        threading.Thread(target=reader, daemon=True).start()
        next_id = 0

        def rpc(method: str, params: dict | None = None, timeout: float = 60) -> dict:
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

        def shot(action_id: str, filename: str) -> None:
            result = rpc("tools/call", {"name": "screenshot", "arguments": {"actionId": action_id}})["result"]
            blocks = result.get("content", [])
            image = next((block for block in blocks if block.get("type") == "image"), None)
            if not image:
                raise AssertionError(f"native screenshot missing for {action_id}")
            (output / filename).write_bytes(base64.b64decode(image["data"]))

        rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "ai-screen-regression", "version": "1"}})
        tools = rpc("tools/list")["result"]["tools"]
        names = {tool["name"] for tool in tools}
        if not {"screen_state", "navigate", "back", "search", "set_draft", "clear_draft", "set_panel", "screenshot"} <= names:
            raise AssertionError(f"required AI screen tools missing: {names}")

        deadline = time.monotonic() + 20
        initial = call("screen_state")
        while "providerReady" not in initial and time.monotonic() < deadline:
            time.sleep(0.2)
            initial = call("screen_state")
        if initial.get("providerReady") is not False or initial.get("taskRunning") is not False or initial.get("accessMode") != "ask":
            raise AssertionError(f"fresh isolated host has unexpected provider or permissions state: {initial}")
        shot("home-unconfigured", "00-home-unconfigured.png")
        draft_text = "合成草稿\n第二行；不得提交"
        call("set_draft", {"text": draft_text})
        draft = call("screen_state")
        if draft.get("draftPresent") is not True or draft.get("draftLength") != len(draft_text):
            raise AssertionError(f"draft state did not update: {draft}")
        shot("draft-retained", "00-draft-retained.png")
        call("clear_draft")
        cleared_draft = call("screen_state")
        if cleared_draft.get("draftPresent") is not False or cleared_draft.get("draftLength") != 0 or cleared_draft.get("savedDraftCount") != 0:
            raise AssertionError(f"clear_draft did not clear only the active draft: {cleared_draft}")
        shot("draft-cleared", "00-draft-cleared.png")
        call("set_draft", {"text": draft_text})
        call("set_panel", {"panel": "model", "state": "open"})
        model = call("screen_state")
        if model.get("dialog") != "settings" or model.get("settingsPanel") != "model":
            raise AssertionError(f"model setup panel did not open: {model}")
        shot("model-panel", "01-model-panel.png")
        model_closed_action = call("set_panel", {"panel": "model", "state": "closed"})
        shot("model-panel-close", "01-model-panel-close.png")
        model_closed = call("screen_state")
        if model_closed.get("dialogOpen") is not False or model_closed.get("draftLength") != len(draft_text):
            raise AssertionError(f"visible close control did not close settings or retain the draft: {model_closed}")
        call("set_panel", {"panel": "model", "state": "open"})
        call("navigate", {"destination": "settings", "section": "general"})
        general = call("screen_state")
        if general.get("dialog") != "settings" or general.get("section") != "general":
            raise AssertionError(f"settings section change closed or lost the settings dialog: {general}")
        call("navigate", {"destination": "settings", "section": "submit"})
        submit = call("screen_state")
        if submit.get("dialog") != "settings" or submit.get("section") != "submit":
            raise AssertionError(f"second settings section change failed: {submit}")
        call("set_panel", {"panel": "tools", "state": "open"})
        shot("workspace-tools-visible", "01-tools-visible.png")
        tools_panel = call("screen_state")
        if tools_panel.get("dialog") != "settings" or tools_panel.get("settingsArea") != "agent" or tools_panel.get("settingsPanel") != "agent" or tools_panel.get("settingsTarget") not in {"tools", "both"}:
            raise AssertionError(f"workspace tools did not become visible under the Agent & access section: {tools_panel}")
        call("set_panel", {"panel": "permissions", "state": "open"})
        permissions = call("screen_state")
        if permissions.get("accessMode") != "ask" or permissions.get("dialog") != "settings" or permissions.get("settingsArea") != "agent" or permissions.get("settingsPanel") != "agent" or permissions.get("settingsTarget") not in {"permissions", "both"}:
            raise AssertionError(f"opening permissions changed the default or lost the panel: {permissions}")
        call("back")
        closed_settings = call("screen_state")
        if closed_settings.get("dialogOpen") is not False or closed_settings.get("draftLength") != len(draft_text):
            raise AssertionError(f"Back did not close settings while preserving draft: {closed_settings}")

        opened_file = call("navigate", {"path": "synthetic-note.txt"})
        if opened_file.get("documentOpen") is not True or opened_file.get("documentKind") != "txt":
            raise AssertionError(f"synthetic file preview did not open: {opened_file}")
        call("navigate", {"destination": "settings", "section": "general"})
        skills_from_settings = call("navigate", {"destination": "skills"})
        if skills_from_settings.get("dialog") != "skills":
            raise AssertionError(f"Skills did not open from Settings: {skills_from_settings}")
        skills_back = call("back")
        if skills_back.get("dialog") != "settings" or skills_back.get("dialogOpen") is not True:
            raise AssertionError(f"Back from Skills did not return to Settings: {skills_back}")
        preview_back = call("back")
        if preview_back.get("dialogOpen") is not False or preview_back.get("documentOpen") is not True or preview_back.get("documentKind") != "txt":
            raise AssertionError(f"closing Settings did not restore the file preview: {preview_back}")
        shot("preview-restored", "01-preview-restored.png")

        overlay_roundtrips = {}
        for destination in ("search", "schedules", "deliveries"):
            opened_overlay = call("navigate", {"destination": destination})
            if not opened_overlay.get("dialogOpen"):
                raise AssertionError(f"{destination} overlay did not open over the current preview: {opened_overlay}")
            returned_overlay = call("back")
            if returned_overlay.get("dialogOpen") or returned_overlay.get("documentOpen") is not True or returned_overlay.get("documentKind") != "txt":
                raise AssertionError(f"Back from {destination} did not restore the current file preview: {returned_overlay}")
            overlay_roundtrips[destination] = {"open": opened_overlay, "back": returned_overlay}

        call("navigate", {"destination": "home"})
        new_task_saved = call("screen_state")
        if new_task_saved.get("draftPresent") is not False or new_task_saved.get("draftLength") != 0 or new_task_saved.get("savedDraftCount") != 1:
            raise AssertionError(f"New task did not retain the active project draft separately: {new_task_saved}")
        shot("draft-saved-on-new-task", "00-draft-saved-on-new-task.png")
        call("navigate", {"destination": "search"})
        search_open = call("screen_state")
        if search_open.get("dialog") != "search" or search_open.get("dialogOpen") is not True:
            raise AssertionError(f"app search did not open: {search_open}")
        call("search", {"query": "__synthetic_no_match_8f45c9__"})
        shot("search-no-match", "02-search-no-match.png")
        search_back = call("back")
        if search_back.get("dialogOpen") is not False or search_back.get("dialog") is not None:
            raise AssertionError(f"Back left the no-match search dialog open: {search_back}")
        shot("search-back", "03-search-back.png")

        results = {"initial": initial, "initialProvider": {
                       "provider": provider_config.get("provider"),
                       "baseUrl": provider_config.get("baseUrl"),
                       "model": provider_config.get("model"),
                       "ready": initial_state.get("ready")},
                   "draft": draft, "cleared_draft": cleared_draft, "new_task_saved": new_task_saved,
                   "model": model, "model_closed_action": model_closed_action, "model_closed": model_closed,
                   "general": general, "submit": submit, "tools_panel": tools_panel, "permissions": permissions,
                   "closed_settings": closed_settings, "opened_file": opened_file, "skills_from_settings": skills_from_settings,
                   "skills_back": skills_back, "preview_back": preview_back,
                   "overlay_roundtrips": overlay_roundtrips,
                   "search_open": search_open, "search_back": search_back, "tool_count": len(tools)}
        for destination in ("skills", "schedules"):
            opened = call("navigate", {"destination": destination})
            if not opened.get("dialogOpen"):
                raise AssertionError(f"{destination} did not open: {opened}")
            returned = call("back")
            if returned.get("dialogOpen") is not False:
                raise AssertionError(f"Back did not close {destination}: {returned}")
            results[f"{destination}_open"] = opened
            results[f"{destination}_direct_back"] = returned

        # Exercise settings persistence only through this test host's loopback
        # API. These synthetic keys are never written to disk, and no provider
        # check or AI request is made.
        badlands_key = "synthetic-badlands-fixture-key"
        request_json(port, token, "settings", {
            "provider": "badlandslabs", "baseUrl": "https://api.badlandslabs.com/v1",
            "model": "badlands/auto", "auth": "bearer", "remember": False,
            "key": badlands_key,
        })
        saved_badlands = request_json(port, token, "state")
        saved_badlands_config = saved_badlands.get("settings", {}).get("config", {})
        if (saved_badlands_config.get("provider") != "badlandslabs" or
                saved_badlands_config.get("baseUrl") != "https://api.badlandslabs.com/v1" or
                saved_badlands_config.get("model") != "badlands/auto" or
                saved_badlands.get("ready") is not True or badlands_key in json.dumps(saved_badlands)):
            raise AssertionError(f"synthetic Badlands save was not sanitized: {saved_badlands}")

        if client and client.poll() is None:
            if client.stdin:
                client.stdin.close()
            try:
                client.wait(timeout=5)
            except subprocess.TimeoutExpired:
                client.kill()
                client.wait(timeout=5)
        client = None
        stop_test_host(host, exe)
        host = None
        log.close()
        log = (output / "host.log").open("ab")
        host = subprocess.Popen([str(exe), "serve", "--port", str(port)], cwd=ROOT, env=env,
                                stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        token = wait_host(host, port, data)
        reopened_badlands = request_json(port, token, "state")
        reopened_badlands_config = reopened_badlands.get("settings", {}).get("config", {})
        if (reopened_badlands_config.get("provider") != "badlandslabs" or
                reopened_badlands_config.get("model") != "badlands/auto" or
                reopened_badlands.get("ready") is not False or badlands_key in json.dumps(reopened_badlands)):
            raise AssertionError(f"Badlands provider selection did not persist safely: {reopened_badlands}")

        openrouter_key = "synthetic-openrouter-fixture-key"
        request_json(port, token, "settings", {
            "provider": "openrouter", "model": "openrouter/auto", "auth": "bearer",
            "remember": False, "key": openrouter_key,
        })
        saved_openrouter = request_json(port, token, "state")
        saved_openrouter_config = saved_openrouter.get("settings", {}).get("config", {})
        if (saved_openrouter_config.get("provider") != "openrouter" or
                saved_openrouter.get("ready") is not True or openrouter_key in json.dumps(saved_openrouter)):
            raise AssertionError(f"synthetic OpenRouter save was not sanitized: {saved_openrouter}")
        stop_test_host(host, exe)
        host = None
        log.close()
        log = (output / "host.log").open("ab")
        host = subprocess.Popen([str(exe), "serve", "--port", str(port)], cwd=ROOT, env=env,
                                stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        token = wait_host(host, port, data)
        reopened_openrouter = request_json(port, token, "state")
        reopened_openrouter_config = reopened_openrouter.get("settings", {}).get("config", {})
        if (reopened_openrouter_config.get("provider") != "openrouter" or
                reopened_openrouter.get("ready") is not False or openrouter_key in json.dumps(reopened_openrouter)):
            raise AssertionError(f"saved OpenRouter selection changed after restart: {reopened_openrouter}")
        saved_file = (data / "provider.json").read_text(encoding="utf-8")
        if badlands_key in saved_file or openrouter_key in saved_file or '"key"' in saved_file:
            raise AssertionError("synthetic provider credential was persisted despite remember=false")
        saved_settings = {
            "badlands": {"savedReady": saved_badlands.get("ready"),
                         "reopenedReady": reopened_badlands.get("ready"),
                         "reopenedProvider": reopened_badlands_config.get("provider"),
                         "syntheticKeyPersisted": False},
            "openrouter": {"savedReady": saved_openrouter.get("ready"),
                           "reopenedReady": reopened_openrouter.get("ready"),
                           "reopenedProvider": reopened_openrouter_config.get("provider"),
                           "syntheticKeyPersisted": False},
            "network": "loopback settings/state only; no provider check or AI request",
            "credentialOnDisk": False,
        }
        results["provider_settings"] = saved_settings
        (output / "result.json").write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
        print(json.dumps({key: {"dialog": value.get("dialog"), "dialogOpen": value.get("dialogOpen"),
                               "settingsArea": value.get("settingsArea"), "settingsPanel": value.get("settingsPanel"),
                               "settingsTarget": value.get("settingsTarget"),
                               "draftLength": value.get("draftLength"), "documentKind": value.get("documentKind"),
                               "accessMode": value.get("accessMode"), "providerReady": value.get("providerReady"),
                               "taskRunning": value.get("taskRunning")}
                          for key, value in results.items() if isinstance(value, dict)}, indent=2))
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
        if not log.closed:
            log.close()


if __name__ == "__main__":
    raise SystemExit(main())
