#!/usr/bin/env python3
"""Exercise Full-mode text saves and persistence across a host restart.

This is a standalone UI regression for an already-built local Lile binary. It
uses only a disposable workspace and app-data directory.

Example: python tests/access_ui.py --exe dist/lile.exe --output-dir %TEMP%/lile-access-ui
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

from playwright.sync_api import Browser, Page, sync_playwright

from desktop import ROOT, api_json, assert_visible, reserve_port, wait_server


UPDATED_TEXT = "# Save check\n\nUpdated by the authenticated Full mode UI save.\n\nRestart marker: durable-note-42.\n"


def start_host(binary: Path, data_dir: Path, port: int, log_path: Path) -> subprocess.Popen[bytes]:
    env = os.environ.copy()
    env["LILE_DATA_DIR"] = str(data_dir)
    log = log_path.open("ab")
    try:
        return subprocess.Popen(
            [str(binary), "serve", "--port", str(port)],
            cwd=ROOT,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    finally:
        log.close()


def stop_host(process: subprocess.Popen[bytes]) -> None:
    if process.poll() is not None:
        return
    process.terminate()
    try:
        process.wait(timeout=8)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=5)


def local_token(data_dir: Path) -> str:
    path = data_dir / "local.token"
    deadline = time.monotonic() + 5
    while not path.is_file() and time.monotonic() < deadline:
        time.sleep(0.05)
    token = path.read_text(encoding="utf-8").strip() if path.is_file() else ""
    if not token:
        raise RuntimeError("local host bearer token was not created")
    return token


def browser_token(base_url: str, token: str) -> str:
    result = api_json(base_url, "/api/bootstrap", token, {})
    ephemeral = result.get("token")
    if not ephemeral:
        raise RuntimeError("POST /api/bootstrap did not return a browser token")
    return str(ephemeral)


def new_page(browser: Browser, base_url: str, token: str) -> tuple[object, Page]:
    context = browser.new_context(viewport={"width": 1440, "height": 1000}, device_scale_factor=1)
    context.add_init_script(
        "if (window.top === window) { localStorage.setItem('lile-lang', 'en'); localStorage.setItem('lile-theme', 'light'); }"
    )
    page = context.new_page()
    page.goto(f"{base_url}/#local={token}", wait_until="networkidle", timeout=45_000)
    assert_visible(page, ".app-shell", "authenticated local workspace")
    return context, page


def set_full_mode(page: Page) -> None:
    page.get_by_test_id("open-settings").click()
    page.get_by_role("heading", name="Workspace settings").wait_for()
    select = page.locator(".access-mode-select")
    select.wait_for(state="visible")
    select.select_option("full")
    page.wait_for_function("document.querySelector('.access-mode-select')?.value === 'full'")
    page.locator(".access-mode-description.full").wait_for(state="visible")
    # Confirm the UI's POST reached persisted host state before closing it.
    page.wait_for_function(
        "async () => (await (await fetch('/api/access', {credentials:'same-origin'})).json()).mode === 'full'",
        timeout=10_000,
    )
    page.locator(".modal-card .modal-head button[aria-label='Close']").click()


def open_notes(page: Page) -> None:
    browse = page.get_by_test_id("open-documents")
    if not browse.is_visible():
        menu = page.get_by_test_id("menu")
        if menu.count() and menu.is_visible():
            menu.click()
        browse.wait_for(state="visible", timeout=5_000)
    browse.click()
    file_row = page.locator("button.file-row").filter(has_text="notes.md")
    file_row.wait_for(state="visible")
    file_row.click()
    page.get_by_test_id("edit-document").wait_for(state="visible")


def select_workspace(page: Page, name: str) -> None:
    menu = page.get_by_test_id("menu")
    if menu.count() and menu.is_visible():
        menu.click()
    row = page.locator(".project-row").filter(has_text=name)
    row.wait_for(state="visible")
    row.click()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", required=True, type=Path, help="already-built lile host binary")
    parser.add_argument("--output-dir", required=True, type=Path, help="directory for the test report and server log")
    args = parser.parse_args()
    binary = args.exe.resolve()
    output = args.output_dir.resolve()
    output.mkdir(parents=True, exist_ok=True)
    if not binary.is_file():
        parser.error(f"binary does not exist: {binary}")

    report: dict[str, object] = {
        "result": "failed",
        "scope": "disposable local workspace and app data; no provider key or cloud request",
    }
    process: subprocess.Popen[bytes] | None = None
    try:
        with tempfile.TemporaryDirectory(prefix="lile-access-ui-") as temporary:
            temp = Path(temporary)
            data_dir = temp / "app-data"
            workspace = temp / "workspace"
            workspace.mkdir()
            notes = workspace / "notes.md"
            notes.write_text("# Save check\n\nOriginal disposable note.\n", encoding="utf-8")
            port = reserve_port()
            base_url = f"http://127.0.0.1:{port}"
            log_path = output / "lile-access-ui.log"
            try:
                process = start_host(binary, data_dir, port, log_path)

                with sync_playwright() as playwright:
                    candidates = [
                        shutil.which("msedge"),
                        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                        shutil.which("chrome"),
                        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
                    ]
                    executable = next((Path(p) for p in candidates if p and Path(p).is_file()), None)
                    try:
                        browser = playwright.chromium.launch(headless=True)
                    except Exception:
                        if executable is None:
                            raise RuntimeError("Playwright Chromium is unavailable and no local Edge/Chrome executable was found")
                        browser = playwright.chromium.launch(headless=True, executable_path=str(executable))
                    try:
                        wait_server(base_url, process, log_path)
                        bearer = local_token(data_dir)
                        added = api_json(base_url, "/api/workspaces", bearer, {"path": str(workspace)})
                        workspace_id = added.get("id")
                        if not workspace_id:
                            raise RuntimeError("authenticated workspace API did not return a workspace id")

                        context, page = new_page(browser, base_url, browser_token(base_url, bearer))
                        unexpected_dialogs: list[str] = []
                        page.on("dialog", lambda dialog: (unexpected_dialogs.append(dialog.message), dialog.dismiss()))
                        select_workspace(page, workspace.name)
                        set_full_mode(page)
                        context.close()

                        # Reopen the editor in a clean browser context after the
                        # mode save, proving the setting is read from the host.
                        context, page = new_page(browser, base_url, browser_token(base_url, bearer))
                        page.on("dialog", lambda dialog: (unexpected_dialogs.append(dialog.message), dialog.dismiss()))
                        select_workspace(page, workspace.name)
                        page.get_by_test_id("open-settings").click()
                        page.locator(".access-mode-select").wait_for(state="visible")
                        if page.locator(".access-mode-select").input_value() != "full":
                            raise AssertionError("Full mode was not active in a fresh browser session")
                        page.locator(".modal-card .modal-head button[aria-label='Close']").click()
                        open_notes(page)
                        page.get_by_test_id("edit-document").click()
                        editor = page.locator(".writing-editor-input")
                        editor.wait_for(state="visible")
                        editor.fill(UPDATED_TEXT)
                        page.get_by_test_id("dirty-indicator").wait_for(state="visible")
                        editor.press("Control+s")
                        page.get_by_test_id("edit-document").wait_for(state="visible", timeout=10_000)
                        if unexpected_dialogs:
                            raise AssertionError(f"Full-mode Ctrl+S prompted for confirmation: {unexpected_dialogs}")
                        if notes.read_text(encoding="utf-8") != UPDATED_TEXT:
                            raise AssertionError("Ctrl+S did not persist the edited note bytes")
                        report["save"] = "Full-mode Ctrl+S saved the disposable note without a confirmation dialog"
                        context.close()

                        stop_host(process)
                        process = start_host(binary, data_dir, port, log_path)
                        wait_server(base_url, process, log_path)
                        bearer = local_token(data_dir)
                        state = api_json(base_url, "/api/state", bearer)
                        if not any(item.get("id") == workspace_id for item in state.get("workspaces", [])):
                            raise AssertionError("workspace registration did not persist across host restart")

                        context, page = new_page(browser, base_url, browser_token(base_url, bearer))
                        select_workspace(page, workspace.name)
                        page.get_by_test_id("open-settings").click()
                        page.locator(".access-mode-select").wait_for(state="visible")
                        persisted_mode = page.locator(".access-mode-select").input_value()
                        if persisted_mode != "full":
                            raise AssertionError(f"access mode after restart was {persisted_mode!r}, expected 'full'")
                        page.locator(".modal-card .modal-head button[aria-label='Close']").click()
                        open_notes(page)
                        preview_text = page.locator(".md-preview").inner_text()
                        if "Updated by the authenticated Full mode UI save." not in preview_text or "durable-note-42" not in preview_text:
                            raise AssertionError(f"reopened note preview did not show saved text: {preview_text!r}")
                        if notes.read_text(encoding="utf-8") != UPDATED_TEXT:
                            raise AssertionError("saved note bytes changed across the host restart")
                        report["restart"] = {"mode": persisted_mode, "file_text_verified": True}
                        context.close()
                        report["result"] = "passed"
                    finally:
                        browser.close()
            finally:
                if process is not None:
                    stop_host(process)
                    process = None
    except Exception as error:
        report["error"] = f"{type(error).__name__}: {error}"
    finally:
        if process is not None:
            stop_host(process)

    result_path = output / "access-ui-result.json"
    result_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps({"result": report["result"], "report": str(result_path)}, indent=2))
    return 0 if report["result"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
