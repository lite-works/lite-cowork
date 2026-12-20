#!/usr/bin/env python3
"""Exercise Lile's save-a-copy editing flows in a disposable desktop session.

The test covers DOCX, PPTX, XLSX, Markdown, and PDF annotations through the PWA,
then reopens every saved copy and checks it with an independent local parser.
Original fixture files are hashed before editing and must remain byte-identical.

Requires Playwright, the Chromium browser bundled with Playwright or local Edge,
openpyxl, and the document fixture generator's Python dependencies.

Example: python tests/editing.py --exe build/lile-ui.exe --output-dir %TEMP%/lile-edit-qa
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from urllib.parse import quote

from openpyxl import Workbook, load_workbook
from playwright.sync_api import Browser, BrowserContext, Locator, Page, sync_playwright
from pptx import Presentation
from docx import Document
from pypdf import PdfReader

from desktop import ROOT, api_json, reserve_port, wait_server


FIXTURE_GENERATOR = ROOT / "tests" / "fixtures" / "generate_previews.py"
MARKERS = {
    "docx": "QA-DOCX-EDIT-7F2A",
    "pptx": "QA-PPTX-EDIT-8B3C",
    "xlsx": "QA-XLSX-EDIT-4D91",
    "md": "QA-MD-EDIT-6A5E",
    "pdf": "QA-PDF-EDIT-2C80",
}
SOURCE_FILES = {
    "docx": "sample.docx",
    "pptx": "sample.pptx",
    "xlsx": "sample.xlsx",
    "md": "notes.md",
    "pdf": "sample.pdf",
}
COPY_FILES = {
    "docx": "sample-edited.docx",
    "pptx": "sample-edited.pptx",
    "xlsx": "sample-edited.xlsx",
    "md": "notes-edited.md",
    "pdf": "sample-edited.pdf",
}


def make_fixtures(folder: Path) -> None:
    subprocess.run([sys.executable, str(FIXTURE_GENERATOR), "--output-dir", str(folder)], cwd=ROOT, check=True)
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "Edit fixture"
    sheet["A1"] = "Original label"
    sheet["B1"] = "Value"
    sheet["A2"] = "Seed"
    sheet["B2"] = 7
    workbook.save(folder / SOURCE_FILES["xlsx"])
    (folder / SOURCE_FILES["md"]).write_text(
        "# Lile edit fixture\n\nOriginal Markdown sentence for the save-copy regression.\n",
        encoding="utf-8",
    )


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def launch_browser(playwright) -> tuple[Browser, str]:
    candidates = [
        shutil.which("msedge"),
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        shutil.which("chrome"),
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    ]
    executable = next((Path(value) for value in candidates if value and Path(value).is_file()), None)
    try:
        return playwright.chromium.launch(headless=True), "Playwright Chromium"
    except Exception:
        if executable is None:
            raise RuntimeError("Playwright Chromium is not installed and no local Edge/Chrome executable was found")
        return playwright.chromium.launch(headless=True, executable_path=str(executable)), str(executable)


def open_file(page: Page, filename: str) -> None:
    explorer = page.locator(".workspace-explorer")
    if not explorer.is_visible():
        browse_files(page)
    explorer.wait_for(state="visible", timeout=10_000)
    leaf = explorer.get_by_label(filename, exact=True)
    leaf.wait_for(state="visible", timeout=10_000)
    leaf.click()
    page.locator(".file-viewer-header .file-name span").filter(has_text=filename).wait_for(timeout=10_000)


def browse_files(page: Page) -> None:
    browse = page.get_by_test_id("open-documents")
    if not browse.is_visible():
        menu = page.get_by_test_id("menu")
        if menu.count() and menu.is_visible():
            menu.click()
        browse.wait_for(state="visible", timeout=5_000)
    browse.click()


def close_preview(page: Page) -> None:
    close_button = page.get_by_role("button", name="Close preview", exact=True)
    if close_button.count():
        close_button.first.click()


def edit_run(run: Locator, replacement: str) -> None:
    run.wait_for(state="visible", timeout=10_000)
    try:
        run.fill(replacement)
    except Exception:
        run.click()
        run.press("Control+A")
        run.press_sequentially(replacement)
    run.evaluate("el => el.blur()")


def locator_text(locator: Locator) -> str:
    tag = locator.evaluate("el => el.tagName")
    return locator.input_value() if tag in ("INPUT", "TEXTAREA") else locator.inner_text()


def canvas_data_url(canvas: Locator) -> str:
    canvas.wait_for(state="visible", timeout=15_000)
    previous = ""
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        current = canvas.evaluate("el => el.width > 0 && el.height > 0 ? el.toDataURL() : ''")
        if len(current) > 1000 and current == previous:
            return current
        previous = current
        time.sleep(0.1)
    raise AssertionError("PDF canvas did not finish rendering")


def assert_docx(path: Path, marker: str) -> None:
    document = Document(path)
    text = "\n".join(paragraph.text for paragraph in document.paragraphs)
    text += "\n" + "\n".join(cell.text for table in document.tables for row in table.rows for cell in row.cells)
    assert marker in text, f"DOCX parser did not find edit marker in {path.name}"


def assert_pptx(path: Path, marker: str) -> None:
    presentation = Presentation(path)
    text = "\n".join(
        shape.text
        for slide in presentation.slides
        for shape in slide.shapes
        if shape.has_text_frame
    )
    assert len(presentation.slides) == 2, f"expected 2 slides after editing, got {len(presentation.slides)}"
    assert marker in text, f"PPTX parser did not find edit marker in {path.name}"


def assert_xlsx(path: Path, marker: str) -> None:
    workbook = load_workbook(path, data_only=False, read_only=True)
    try:
        assert workbook["Edit fixture"]["A1"].value == marker, f"XLSX A1 did not persist edit in {path.name}"
    finally:
        workbook.close()


def pdf_page_images(path: Path, page_index: int = 0) -> int:
    reader = PdfReader(str(path))
    resources = reader.pages[page_index].get("/Resources", {})
    objects = resources.get("/XObject", {})
    return len(objects.get_object()) if objects else 0


def assert_pdf_copy(original: Path, copy: Path) -> None:
    original_reader = PdfReader(str(original))
    copy_reader = PdfReader(str(copy))
    assert len(copy_reader.pages) == len(original_reader.pages) == 2, "PDF page count changed unexpectedly"
    before = pdf_page_images(original)
    after = pdf_page_images(copy)
    assert after >= before + 1, f"PDF page 1 did not gain an annotation image XObject ({before} -> {after})"
    assert copy.read_bytes() != original.read_bytes(), "PDF saved copy is byte-identical to its original"


def wait_for_server_file(base_url: str, token: str, workspace_id: str, filename: str) -> None:
    endpoint = f"/api/files?workspace={quote(workspace_id)}"
    deadline = time.monotonic() + 12
    last: list[str] = []
    while time.monotonic() < deadline:
        response = api_json(base_url, endpoint, token)
        last = response.get("files", [])
        if filename in last:
            return
        time.sleep(0.2)
    raise AssertionError(f"saved copy {filename!r} did not appear in workspace files: {last}")


def open_copy_dialog(page: Page, filename: str) -> None:
    """Open the save-copy dialog and check the copy name it offers."""
    name_input = page.get_by_test_id("copy-name")
    if name_input.count():
        assert not name_input.is_visible(), "the copy name must stay hidden until the save-copy dialog opens"
    page.get_by_test_id("save-copy").click()
    name_input.wait_for(state="visible", timeout=10_000)
    actual = name_input.input_value()
    assert actual == filename, f"unexpected save-copy default {actual!r}; expected {filename!r}"


def cancel_copy_dialog(page: Page) -> None:
    """Escape closes the dialog and returns the focus to the save-copy button."""
    page.get_by_test_id("copy-name").wait_for(state="visible", timeout=10_000)
    page.keyboard.press("Escape")
    page.get_by_test_id("copy-name").wait_for(state="hidden", timeout=10_000)
    focused = page.evaluate("() => document.activeElement?.getAttribute('data-testid') || ''")
    assert focused == "save-copy", f"the focus did not return to the save-copy button: {focused!r}"


def confirm_copy_dialog(page: Page, filename: str) -> None:
    """Confirm the dialog and wait for the saved copy to become the open file."""
    page.get_by_test_id("confirm-copy").click()
    page.wait_for_function(
        "expected => document.querySelector('.file-viewer-header .file-name span')?.textContent?.trim() === expected",
        arg=filename,
        timeout=15_000,
    )


def save_copy(page: Page, filename: str, workspace: Path | None = None) -> None:
    page.get_by_test_id("dirty-indicator").wait_for(state="visible", timeout=10_000)
    open_copy_dialog(page, filename)
    # Escape cancels the dialog, creates no file and returns the focus.
    cancel_copy_dialog(page)
    if workspace is not None:
        assert not (workspace / filename).exists(), "cancelling the copy dialog created a file"
    open_copy_dialog(page, filename)
    confirm_copy_dialog(page, filename)


def ensure_english(page: Page) -> None:
    """Switch to English on the task-first home, which has no file-first hero."""
    page.locator(".task-home").wait_for(state="visible", timeout=10_000)
    label = page.locator(".new-task-button")
    label.wait_for(state="visible", timeout=10_000)
    if "New task" not in label.inner_text():
        page.get_by_test_id("open-settings").click()
        page.get_by_test_id("language-en").click()
        page.locator(".modal-card .modal-head button").click()
        label.wait_for(state="visible", timeout=10_000)



ORIGINAL_LAYOUT_SENTINEL = "Lile Preview"


def wait_original_layout_render(page: Page, kind: str, timeout_ms: int = 30_000) -> str:
    """Wait until the original-layout pane has rendered the fixture, not a blank iframe."""
    body = page.frame_locator(".original-layout iframe").locator("body")
    deadline = time.monotonic() + timeout_ms / 1000
    last = ""
    while time.monotonic() < deadline:
        try:
            last = body.inner_text(timeout=1_000)
        except Exception:
            last = ""
        if ORIGINAL_LAYOUT_SENTINEL in last:
            return last
        time.sleep(0.15)
    raise AssertionError(
        f"original-layout iframe never rendered the fixture for {kind}; last body was {last[:200]!r}"
    )


def check_original_layout(page: Page, output: Path, kind: str, marker: str, run: Locator) -> dict:
    """The compare pane must show the original document, and the draft must survive toggling it."""
    rendered = wait_original_layout_render(page, kind)
    page.screenshot(path=str(output / f"edit-{kind}-settled.png"), full_page=True)

    toggle = page.get_by_role("button", name="Original layout", exact=True)
    assert toggle.count() == 1, "expected exactly one Original layout toggle"
    assert toggle.get_attribute("aria-pressed") == "true", "Original layout should start pressed"
    toggle.click()
    page.wait_for_function(
        "() => document.querySelectorAll('.original-layout').length === 0", timeout=15_000
    )
    hidden_text = locator_text(run)
    assert marker in hidden_text, "draft text was lost after hiding the original layout"
    page.screenshot(path=str(output / f"edit-{kind}-original-off.png"), full_page=True)

    toggle.click()
    page.wait_for_function(
        "() => document.querySelectorAll('.original-layout').length === 1", timeout=15_000
    )
    restored = wait_original_layout_render(page, kind)
    restored_text = locator_text(run)
    assert marker in restored_text, "draft text was lost after restoring the original layout"
    page.screenshot(path=str(output / f"edit-{kind}-original-on.png"), full_page=True)
    return {
        "rendered_before_capture": True,
        "iframe_text_sample": " ".join(rendered.split())[:120],
        "hidden_kept_draft": True,
        "restored_kept_draft": True,
        "restored_iframe_text_sample": " ".join(restored.split())[:120],
    }


def run_case(
    page: Page,
    workspace: Path,
    token: str,
    base_url: str,
    workspace_id: str,
    kind: str,
    output: Path,
) -> dict[str, object]:
    source_name = SOURCE_FILES[kind]
    copy_name = COPY_FILES[kind]
    marker = MARKERS[kind]
    source_path = workspace / source_name
    original_hash = sha256(source_path)
    open_file(page, source_name)
    original_pdf_canvas_hash = None
    original_layout: dict[str, object] = {}
    if kind == "pdf":
        original_canvas = page.locator(".pdf-page canvas")
        original_pdf_canvas_hash = hashlib.sha256(canvas_data_url(original_canvas).encode("ascii")).hexdigest()
    if kind != "md":
        page.get_by_test_id("edit-document").click()

    if kind == "docx":
        page.locator('[data-testid="office-document-editor"][data-office-kind="docx"]').wait_for(state="visible")
        run = page.get_by_test_id("office-text-run").first
        edit_run(run, marker)
        page.get_by_test_id("dirty-indicator").wait_for(state="visible", timeout=10_000)
        assert marker in locator_text(run)
        page.screenshot(path=str(output / "edit-docx.png"), full_page=True)
        original_layout = check_original_layout(page, output, "docx", marker, run)
    elif kind == "pptx":
        page.locator('[data-testid="office-document-editor"][data-office-kind="pptx"]').wait_for(state="visible")
        slide = page.get_by_test_id("office-slide").first
        run = slide.get_by_test_id("office-text-run").first
        edit_run(run, marker)
        page.get_by_test_id("dirty-indicator").wait_for(state="visible", timeout=10_000)
        assert marker in locator_text(run)
        page.screenshot(path=str(output / "edit-pptx.png"), full_page=True)
        original_layout = check_original_layout(page, output, "pptx", marker, run)
    elif kind == "xlsx":
        page.locator('[data-testid="office-document-editor"][data-office-kind="xlsx"]').wait_for(state="visible")
        cell = page.get_by_test_id("office-cell-A1")
        edit_run(cell, marker)
        page.get_by_test_id("dirty-indicator").wait_for(state="visible", timeout=10_000)
        assert marker in locator_text(cell)
        page.screenshot(path=str(output / "edit-xlsx.png"), full_page=True)
    elif kind == "md":
        page.locator(".writing-editor").wait_for(state="visible")
        editor = page.locator(".writing-editor-codemirror .cm-content[contenteditable]")
        editor.wait_for(state="visible", timeout=10_000)
        editor.press("Control+End")
        page.keyboard.insert_text(f"\n\n{marker}\n")
        assert marker in editor.inner_text()
        page.screenshot(path=str(output / "edit-markdown.png"), full_page=True)
    elif kind == "pdf":
        page.get_by_test_id("pdf-editor").wait_for(state="visible")
        annotation = page.get_by_test_id("pdf-editor-text")
        annotation.fill(marker)
        page.get_by_test_id("pdf-editor-add").click()
        canvas = page.get_by_test_id("pdf-editor-page")
        canvas.wait_for(state="visible", timeout=15_000)
        canvas.click(position={"x": 110, "y": 130})
        page.locator('[data-testid="pdf-editor"] [role="status"]').filter(has_text=marker).wait_for(timeout=10_000)
        page.screenshot(path=str(output / "edit-pdf.png"), full_page=True)
    else:
        raise ValueError(f"unsupported format: {kind}")

    save_copy(page, copy_name, workspace)
    wait_for_server_file(base_url, token, workspace_id, copy_name)
    copied_path = workspace / copy_name
    if kind == "docx":
        assert_docx(copied_path, marker)
    elif kind == "pptx":
        assert_pptx(copied_path, marker)
    elif kind == "xlsx":
        assert_xlsx(copied_path, marker)
    elif kind == "md":
        persisted = copied_path.read_text(encoding="utf-8")
        assert marker in persisted, "Markdown edit did not persist in copied file"
    elif kind == "pdf":
        assert_pdf_copy(source_path, copied_path)
    assert sha256(source_path) == original_hash, f"source {source_name} changed while saving copy"

    # Explicitly close and reopen the saved copy through the artifact drawer.
    close_preview(page)
    open_file(page, copy_name)
    if kind == "docx":
        content = page.frame_locator('iframe[title="Document preview"]').locator("body")
        content.wait_for(state="visible", timeout=15_000)
        assert marker in content.inner_text(), "reopened DOCX preview omitted saved text"
    elif kind == "pptx":
        content = page.frame_locator('iframe[title="Presentation preview"]').locator("body")
        content.wait_for(state="visible", timeout=15_000)
        assert marker in content.inner_text(), "reopened PPTX preview omitted saved text"
    elif kind == "xlsx":
        page.get_by_test_id("edit-document").click()
        page.locator('[data-testid="office-document-editor"][data-office-kind="xlsx"]').wait_for(state="visible")
        cell = page.get_by_test_id("office-cell-A1")
        assert marker in locator_text(cell)
    elif kind == "md":
        editor = page.locator(".writing-editor-codemirror .cm-content[contenteditable]")
        editor.wait_for(state="visible", timeout=10_000)
        assert marker in editor.inner_text(), "reopened Markdown editor omitted saved text"
    elif kind == "pdf":
        reopened_canvas = page.locator(".pdf-page canvas")
        reopened_hash = hashlib.sha256(canvas_data_url(reopened_canvas).encode("ascii")).hexdigest()
        assert reopened_hash != original_pdf_canvas_hash, "reopened PDF page pixels did not change after annotation"
        page.screenshot(path=str(output / "reopened-pdf.png"), full_page=True)

    page.screenshot(path=str(output / f"reopened-{kind}.png"), full_page=True)
    return {
        "status": "passed",
        "source": source_name,
        "copy": copy_name,
        "marker": marker,
        "original_sha256": original_hash,
        "copy_sha256": sha256(copied_path),
        "original_unchanged": True,
        "reopened_in_ui": True,
        "original_layout": original_layout,
    }


def run_editing(exe: Path, output: Path) -> dict[str, object]:
    results: dict[str, object] = {"result": "failed", "scope": "synthetic fixtures; temporary data; no credentials"}
    with tempfile.TemporaryDirectory(prefix="lile-editing-qa-") as temporary:
        temp = Path(temporary)
        workspace = temp / "editing-fixtures"
        workspace.mkdir(parents=True)
        make_fixtures(workspace)
        original_hashes = {name: sha256(workspace / name) for name in SOURCE_FILES.values()}
        data_dir = temp / "app-data"
        port = reserve_port()
        base_url = f"http://127.0.0.1:{port}"
        log_path = output / "lile-server.log"
        with log_path.open("wb") as log:
            env = os.environ.copy()
            env["LILE_DATA_DIR"] = str(data_dir)
            process = subprocess.Popen(
                [str(exe), "serve", "--port", str(port)],
                cwd=ROOT,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=subprocess.STDOUT,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            try:
                wait_server(base_url, process, log_path)
                deadline = time.monotonic() + 5
                token_path = data_dir / "local.token"
                while not token_path.is_file() and time.monotonic() < deadline:
                    time.sleep(0.05)
                token = token_path.read_text(encoding="utf-8").strip()
                assert token, "local bearer was not created"
                workspace_info = api_json(base_url, "/api/workspaces", token, {"path": str(workspace)})
                workspace_id = workspace_info["id"]
                state = api_json(base_url, "/api/state", token)
                assert state.get("local") is True
                bootstrap = api_json(base_url, "/api/bootstrap", token, {})
                ephemeral = bootstrap.get("token")
                assert ephemeral, "browser bootstrap token missing"
                results["workspace_id"] = workspace_id
                results["browser"] = None
                results["cases"] = {}

                with sync_playwright() as playwright:
                    browser, browser_name = launch_browser(playwright)
                    results["browser"] = browser_name
                    context: BrowserContext = browser.new_context(viewport={"width": 1440, "height": 1000}, device_scale_factor=1)
                    context.add_init_script("if (window.top === window) { localStorage.setItem('lile-lang', 'en'); localStorage.setItem('lile-theme', 'light'); }")
                    page = context.new_page()
                    console_errors: list[str] = []
                    page.on("pageerror", lambda error: console_errors.append(str(error)))
                    page.on("console", lambda message: console_errors.append(message.text) if message.type == "error" else None)
                    page.goto(f"{base_url}/#local={ephemeral}", wait_until="networkidle", timeout=20_000)
                    page.locator(".app-shell").wait_for(state="visible", timeout=10_000)
                    ensure_english(page)
                    browse_files(page)
                    explorer = page.locator(".workspace-explorer")
                    explorer.wait_for(state="visible", timeout=10_000)
                    explorer.get_by_label(SOURCE_FILES["docx"], exact=True).wait_for(state="visible", timeout=10_000)

                    for kind in ("docx", "pptx", "xlsx", "md", "pdf"):
                        try:
                            results["cases"][kind] = run_case(page, workspace, token, base_url, workspace_id, kind, output)
                            # XLSX re-enters edit mode to inspect the saved cell. Leave
                            # that clean editor before choosing the next file.
                            if page.get_by_test_id("discard-edit").is_visible():
                                page.get_by_test_id("discard-edit").click()
                            close_preview(page)
                        except Exception as error:
                            results["cases"][kind] = {"status": "failed", "error": f"{type(error).__name__}: {error}"}
                            # Recover the shared session at the home screen so independent formats still run.
                            page.goto(base_url, wait_until="domcontentloaded", timeout=15_000)
                            page.wait_for_load_state("networkidle", timeout=15_000)
                            page.locator(".app-shell").wait_for(state="visible", timeout=10_000)
                            browse_files(page)
                    originals_after = {name: sha256(workspace / name) for name in SOURCE_FILES.values()}
                    results["originals_unchanged"] = originals_after == original_hashes
                    results["original_hashes"] = {
                        name: {"before": original_hashes[name], "after": originals_after[name]}
                        for name in SOURCE_FILES.values()
                    }
                    results["console_errors"] = console_errors
                    context.close()
                    browser.close()

                failures = [
                    f"{kind}: {case['error']}"
                    for kind, case in results["cases"].items()
                    if case.get("status") == "failed"
                ]
                if not results.get("originals_unchanged"):
                    failures.append("one or more original fixture files changed")
                if console_errors:
                    failures.append("browser console errors: " + " | ".join(console_errors))
                if failures:
                    results["error"] = "; ".join(failures)
                else:
                    results["result"] = "passed"
            finally:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)
    return results


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", required=True, type=Path, help="freshly built Lile executable embedding the current web/dist")
    parser.add_argument("--output-dir", required=True, type=Path, help="screenshots, server log, and editing-result.json")
    args = parser.parse_args()
    exe = args.exe.resolve()
    output = args.output_dir.resolve()
    if not exe.is_file():
        parser.error(f"executable does not exist: {exe}")
    output.mkdir(parents=True, exist_ok=True)
    report_path = output / "editing-result.json"
    try:
        results = run_editing(exe, output)
    except Exception as error:
        results = {"result": "failed", "error": f"{type(error).__name__}: {error}"}
    report_path.write_text(json.dumps(results, indent=2, ensure_ascii=False), encoding="utf-8")
    print(json.dumps({"result": results.get("result"), "report": str(report_path), "screenshots": len(list(output.glob("*.png")))}))
    return 0 if results.get("result") == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
