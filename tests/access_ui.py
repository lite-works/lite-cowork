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
import traceback

from playwright.sync_api import Browser, Page, sync_playwright

from desktop import ROOT, api_json, assert_visible, reserve_port, wait_server


UPDATED_TEXT = "# Save check\n\nUpdated by the authenticated Full mode UI save.\n\nRestart marker: durable-note-42.\n"
NOTE_NAME = "notes.md"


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


def open_workspace_settings(page: Page) -> None:
    page.get_by_test_id("open-settings").click()
    page.get_by_role("heading", name="Workspace settings").wait_for(timeout=15_000)
    select = page.locator(".access-mode-select")
    if not select.first.is_visible():
        # Access mode lives on the Workspace settings section of the modal.
        page.get_by_test_id("settings-section-workspace").click()
        select.first.wait_for(state="visible", timeout=10_000)


def set_full_mode(page: Page) -> None:
    open_workspace_settings(page)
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


def read_access_mode(page: Page) -> str:
    open_workspace_settings(page)
    select = page.locator(".access-mode-select")
    select.wait_for(state="visible", timeout=10_000)
    mode = select.input_value()
    page.locator(".modal-card .modal-head button[aria-label='Close']").click()
    return mode


def browse_files(page: Page) -> None:
    browse = page.get_by_test_id("open-documents")
    if not browse.is_visible():
        page.get_by_test_id("menu").click()
        browse.wait_for(state="visible", timeout=5_000)
    browse.click()


def open_notes(page: Page, output: Path | None = None) -> None:
    browse_files(page)
    explorer = page.locator(".workspace-explorer")
    explorer.wait_for(state="visible", timeout=10_000)
    leaf = explorer.get_by_label(NOTE_NAME, exact=True)
    leaf.wait_for(state="visible", timeout=10_000)
    leaf.click()
    page.locator(".file-viewer-header .file-name span").filter(has_text=NOTE_NAME).wait_for(timeout=10_000)
    edit = page.get_by_test_id("edit-document")
    editor = page.locator(".writing-editor")
    error = page.locator(".file-viewer .viewer-error")
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if editor.first.is_visible():
            # Text documents open straight into the live editor.
            return
        if edit.first.is_visible():
            edit.first.click()
            continue
        if error.count() and error.first.is_visible():
            raise AssertionError(f"file viewer reported an error: {error.first.inner_text()}")
        time.sleep(0.2)
    if output is not None:
        page.screenshot(path=str(output / "failure.png"), full_page=True)
    raise AssertionError(
        "the edit-document button never appeared for the opened note; viewer state: "
        + page.locator(".file-viewer").inner_text()[:400]
    )


def select_workspace(page: Page, name: str) -> None:
    # The workspace list lives in the docked sidebar. The mobile "menu" toggle
    # only exists while the sidebar is not docked, so prefer the sidebar row and
    # fall back to the toggle for narrow layouts.
    row = page.locator(".project-row").filter(has_text=name)
    if not row.first.is_visible():
        page.get_by_test_id("menu").click()
    row.first.wait_for(state="visible", timeout=10_000)
    row.first.click()
    # The explorer must name the workspace that is now open.
    explorer_name = page.locator(".workspace-explorer .drawer-head b")
    explorer_name.wait_for(state="visible", timeout=10_000)
    shown = explorer_name.inner_text().strip()
    assert shown == name, f"the explorer shows {shown!r} instead of {name!r}"
    # Close the explorer so the navigation is on screen again, then require a
    # real, visible selected row for that workspace.
    page.locator(".workspace-explorer .drawer-collapse").click()
    selected = page.locator(".project-row.selected").filter(has_text=name)
    selected.wait_for(state="visible", timeout=10_000)
    assert selected.count() == 1, f"expected one selected row for {name!r}, found {selected.count()}"
    assert selected.first.inner_text().strip() == name, "the selected row does not show the workspace name"


def assert_editor_document(page: Page, expected: str, label: str) -> None:
    """Check this short fixture's logical lines and styling before and after reopening."""
    lines = page.locator(".writing-editor-codemirror .cm-line").evaluate_all(
        """rows => rows.map(row => ({
            text: row.textContent,
            heading: Array.from(row.classList).some(name => name.startsWith('cm-markdown-heading-'))
        }))"""
    )
    # Joining text alone hides the bug where literal LFs sit inside a single heading.
    if [line["text"] for line in lines] != expected.split("\n"):
        raise AssertionError(f"{label}: unexpected Markdown lines: {lines!r}")
    if [i for i, line in enumerate(lines) if line["heading"]] != [0]:
        raise AssertionError(f"{label}: expected only the first line to be a heading: {lines!r}")


def type_replacement(page: Page, text: str) -> None:
    page.locator(".writing-editor").wait_for(state="visible", timeout=15_000)
    editor = page.locator(".writing-editor-codemirror .cm-content[contenteditable]")
    editor.wait_for(state="visible", timeout=15_000)
    editor.click()
    page.keyboard.press("Control+a")
    page.keyboard.insert_text(text)
    assert_editor_document(page, text, "live CodeMirror editor")


def wait_for_bytes(path: Path, expected: str, timeout: float = 10.0) -> None:
    """Wait until the file holds exactly the expected bytes."""
    wanted = expected.encode("utf-8")
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if path.read_bytes() == wanted:
            return
        time.sleep(0.1)
    raise AssertionError(f"{path.name} did not reach the expected bytes: {path.read_bytes()!r}")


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
            notes = workspace / NOTE_NAME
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
                        open_notes(page, output)
                        type_replacement(page, UPDATED_TEXT)
                        page.get_by_test_id("dirty-indicator").wait_for(state="visible", timeout=10_000)
                        page.screenshot(path=str(output / "dirty.png"), full_page=True)
                        page.keyboard.press("Control+s")
                        # The in-place save keeps the live markdown editor open
                        # and clears the unsaved marker.
                        saved = False
                        deadline = time.monotonic() + 15
                        while time.monotonic() < deadline:
                            if not page.locator("[data-testid='dirty-indicator']").first.is_visible():
                                saved = True
                                break
                            time.sleep(0.2)
                        if not saved:
                            diagnostics = page.evaluate(
                                "() => ({error: document.querySelector('.document-editor-error')?.innerText || '',"
                                "dirty: !!document.querySelector('[data-testid=\"dirty-indicator\"]'),"
                                "saveDisabled: document.querySelector('[data-testid=\"save-in-place\"]')?.disabled,"
                                "saveLabel: document.querySelector('[data-testid=\"save-in-place\"]')?.innerText || '',"
                                "buttons: Array.from(document.querySelectorAll('.document-editor-toolbar button')).map(b => b.getAttribute('data-testid') || b.innerText),"
                                "editorText: (document.querySelector('.writing-editor-codemirror .cm-content')?.innerText || '').slice(0, 200)})"
                            )
                            page.screenshot(path=str(output / "failure-save.png"), full_page=True)
                            diagnostics["file"] = notes.read_bytes().decode("utf-8", "replace")
                            raise AssertionError(
                                f"Ctrl+S did not clear the unsaved marker: {diagnostics}"
                            )
                        if unexpected_dialogs:
                            raise AssertionError(f"Full-mode Ctrl+S prompted for confirmation: {unexpected_dialogs}")
                        wait_for_bytes(notes, UPDATED_TEXT)
                        page.screenshot(path=str(output / "saved.png"), full_page=True)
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
                        persisted_mode = read_access_mode(page)
                        if persisted_mode != "full":
                            raise AssertionError(f"access mode after restart was {persisted_mode!r}, expected 'full'")
                        open_notes(page, output)
                        assert_editor_document(page, UPDATED_TEXT, "reopened note")
                        page.locator("[data-editor-action='preview']").click()
                        preview_text = page.locator(".writing-editor-preview").inner_text()
                        if "Updated by the authenticated Full mode UI save." not in preview_text or "durable-note-42" not in preview_text:
                            raise AssertionError(f"reopened note preview did not show saved text: {preview_text!r}")
                        if notes.read_bytes() != UPDATED_TEXT.encode("utf-8"):
                            raise AssertionError("saved note bytes changed across the host restart")
                        page.screenshot(path=str(output / "reopened.png"), full_page=True)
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
        report["traceback"] = traceback.format_exc()
    finally:
        if process is not None:
            stop_host(process)

    result_path = output / "access-ui-result.json"
    result_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps({"result": report["result"], "report": str(result_path)}, indent=2))
    return 0 if report["result"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
