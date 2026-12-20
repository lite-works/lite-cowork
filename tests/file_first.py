"""Exercise the offline file flow on the task-first home with a simulated native picker.

Picker responses are mocked at the local HTTP boundary so the test can run
headlessly. Server-side file grants and exclusive writes have separate mocked
dialog tests in internal/server/documents_test.go. All content here is synthetic.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from playwright.sync_api import sync_playwright, expect

from core_host import local_bearer, reserve_port, start_host, stop_host, wait_ready
from desktop import ROOT, api_json


OPEN_TEXT = "# Native open fixture\n\nOffline open and reopen check.\n"
DRAFT_TEXT = "# Draft from home\n\nSaved only after explicit Save As.\n"


def launch_browser(pw):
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
        return pw.chromium.launch(headless=True)
    except Exception:
        if executable is None:
            raise RuntimeError("Playwright Chromium is unavailable and no local Edge/Chrome was found")
        return pw.chromium.launch(headless=True, executable_path=str(executable))


def run(exe: Path, output: Path) -> dict[str, object]:
    report: dict[str, object] = {"result": "failed", "picker": "simulated HTTP responses", "scope": "synthetic text; temporary host profile; no credentials"}
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="lile-task-home-file-") as temporary:
        root = Path(temporary)
        data, home = root / "data", root / "home"
        data.mkdir()
        home.mkdir()
        port = reserve_port()
        base = f"http://127.0.0.1:{port}"
        process = start_host(exe, data, port, output / "host.log", home)
        try:
            wait_ready(base, process, data)
            bearer = local_bearer(data)
            token = api_json(base, "/api/bootstrap", bearer, {})["token"]
            docs: dict[str, dict[str, str]] = {}
            save_requests: list[dict[str, str]] = []
            open_cancel = False

            with sync_playwright() as pw:
                browser = launch_browser(pw)
                context = browser.new_context(viewport={"width": 1440, "height": 1000}, device_scale_factor=1)
                context.add_init_script("localStorage.setItem('lile-lang','en'); localStorage.setItem('lile-theme','light');")
                page = context.new_page()

                def mocked_documents(route):
                    nonlocal open_cancel
                    request = route.request
                    path = request.url.split("?", 1)[0].removeprefix(base)
                    if path == "/api/documents/recent" and request.method == "GET":
                        recent = [{"id": key, "name": item["name"]} for key, item in reversed(list(docs.items()))][:5]
                        route.fulfill(json={"documents": recent})
                    elif path == "/api/documents/open" and request.method == "POST":
                        if open_cancel:
                            route.fulfill(json={"cancelled": True})
                            return
                        route.fulfill(json={"documentId": "opened-fixture", "name": "opened.md",
                                            "content": base64.b64encode(OPEN_TEXT.encode()).decode(), "mimeType": "text/markdown"})
                        docs["opened-fixture"] = {"name": "opened.md", "content": base64.b64encode(OPEN_TEXT.encode()).decode()}
                    elif path == "/api/documents/save-as" and request.method == "POST":
                        payload = request.post_data_json
                        save_requests.append(payload)
                        document_id = "saved-draft"
                        name = "saved-draft.md"
                        docs[document_id] = {"name": name, "content": payload["content"]}
                        route.fulfill(json={"documentId": document_id, "name": name})
                    else:
                        route.continue_()

                def mocked_reopen(route):
                    path = route.request.url.split("?", 1)[0].removeprefix(base)
                    document_id = path.split("/")[-2]
                    item = docs.get(document_id)
                    if item is None:
                        route.fulfill(status=404, json={"error": "unknown fixture document"})
                    else:
                        route.fulfill(json={"documentId": document_id, "name": item["name"],
                                            "content": item["content"], "mimeType": "text/markdown"})

                page.route("**/api/documents/*", mocked_documents)
                page.route("**/api/documents/recent/*/open", mocked_reopen)
                page.goto(f"{base}/#local={token}", wait_until="networkidle", timeout=30_000)
                page.locator(".task-home").wait_for(state="visible", timeout=15_000)
                expect(page.get_by_test_id("open-native-file").first).to_be_visible()
                expect(page.get_by_test_id("new-native-draft").first).to_be_visible()
                expect(page.get_by_test_id("recent-files").get_by_test_id("recent-file-open")).to_have_count(0)
                assert page.locator(".task-home .project-list").count() == 0
                assert page.get_by_test_id("sales-report-action").count() == 0
                assert page.locator(".ai-task-reveal").count() == 0
                assert page.get_by_test_id("show-ai-task").count() == 0
                expect(page.locator(".task-home textarea").first).to_be_visible()
                page.screenshot(path=str(output / "home-minimal-empty.png"), full_page=True)
                page.set_viewport_size({"width": 390, "height": 844})
                page.screenshot(path=str(output / "home-minimal-mobile.png"), full_page=True)
                page.set_viewport_size({"width": 1440, "height": 1000})

                page.get_by_test_id("new-native-draft").first.click()
                page.get_by_test_id("new-md").click()
                markdown_editor_selector = ".writing-editor-codemirror .cm-content[contenteditable]"
                editor = page.locator(markdown_editor_selector)
                editor.wait_for(state="visible", timeout=15_000)
                assert_visible_filename(page, "Untitled.md", "new native draft")
                assert page.get_by_test_id("dirty-indicator").count() == 0, "draft must start clean and unsaved"
                editor.fill(DRAFT_TEXT)
                page.get_by_test_id("dirty-indicator").wait_for(state="visible")
                check_focus_mode_selection(page, DRAFT_TEXT)
                page.set_viewport_size({"width": 390, "height": 844})
                assert_controls_inside(page, "narrow editor")
                page.set_viewport_size({"width": 1440, "height": 1000})
                page.screenshot(path=str(output / "new-unsaved-draft.png"), full_page=True)
                page.get_by_test_id("save-copy").last.click()
                page.get_by_test_id("dirty-indicator").wait_for(state="detached")
                assert save_requests and base64.b64decode(save_requests[-1]["content"]).decode() == DRAFT_TEXT
                assert save_requests[-1]["name"] == "Untitled.md"
                assert_visible_filename(page, "saved-draft.md", "saved draft")
                page.screenshot(path=str(output / "saved-draft.png"), full_page=True)

                page.get_by_role("button", name="Close preview", exact=True).click()
                recent = page.get_by_test_id("recent-files")
                expect(recent.get_by_test_id("recent-file-open")).to_have_count(1)
                assert "saved-draft.md" in recent.inner_text()
                recent.get_by_test_id("recent-file-open").click()
                reopened_editor = page.locator(markdown_editor_selector)
                reopened_editor.wait_for(state="visible", timeout=15_000)
                assert_visible_filename(page, "saved-draft.md", "reopened draft")
                page.wait_for_function(
                    """({selector, expected}) => {
                        const editor = document.querySelector(selector);
                        if (!editor) return false;
                        const lines = Array.from(editor.querySelectorAll(".cm-line"), line => line.textContent ?? "");
                        return JSON.stringify(lines) === JSON.stringify(expected);
                    }""",
                    arg={"selector": markdown_editor_selector, "expected": DRAFT_TEXT.split("\n")},
                    timeout=15_000,
                )
                report["create_save_recent_reopen"] = "draft stayed local until Save As; saved content returned from the recent-file route"
                page.get_by_role("button", name="Close preview", exact=True).click()

                open_cancel = True
                page.get_by_test_id("open-native-file").first.click()
                expect(page.locator(".task-home")).to_be_visible()
                open_cancel = False
                page.get_by_test_id("open-native-file").first.click()
                page.locator(".file-viewer").wait_for(state="visible", timeout=15_000)
                opened_editor = page.locator(markdown_editor_selector)
                opened_editor.wait_for(state="visible", timeout=15_000)
                assert_visible_filename(page, "opened.md", "opened native file")
                page.wait_for_function(
                    """({selector, expected}) => {
                        const editor = document.querySelector(selector);
                        if (!editor) return false;
                        const lines = Array.from(editor.querySelectorAll(".cm-line"), line => line.textContent ?? "");
                        return JSON.stringify(lines) === JSON.stringify(expected);
                    }""",
                    arg={"selector": markdown_editor_selector, "expected": OPEN_TEXT.split("\n")},
                    timeout=15_000,
                )
                assert "Native open fixture" in page.locator(".file-viewer").inner_text()
                page.screenshot(path=str(output / "opened-offline-file.png"), full_page=True)
                page.get_by_role("button", name="Close preview", exact=True).click()
                expect(page.get_by_test_id("recent-files").get_by_test_id("recent-file-open")).to_have_count(2)
                page.get_by_test_id("recent-files").get_by_test_id("recent-file-open").filter(has_text="opened.md").click()
                page.locator(".file-viewer").wait_for(state="visible", timeout=15_000)
                reopened_editor = page.locator(markdown_editor_selector)
                reopened_editor.wait_for(state="visible", timeout=15_000)
                page.wait_for_function(
                    """({selector, expected}) => {
                        const editor = document.querySelector(selector);
                        if (!editor) return false;
                        const lines = Array.from(editor.querySelectorAll(".cm-line"), line => line.textContent ?? "");
                        return JSON.stringify(lines) === JSON.stringify(expected);
                    }""",
                    arg={"selector": markdown_editor_selector, "expected": OPEN_TEXT.split("\n")},
                    timeout=15_000,
                )
                assert "Native open fixture" in page.locator(".file-viewer").inner_text()
                report["open_cancel_reopen"] = "cancel left the task-first home intact; opened file could be reopened from recents"
                page.get_by_role("button", name="Close preview", exact=True).click()
                for index in range(7):
                    identifier = f"recent-{index}"
                    docs[identifier] = {"name": f"recent-{index}.md", "content": base64.b64encode(f"# Recent {index}\n".encode()).decode()}
                page.reload(wait_until="networkidle")
                expect(page.get_by_test_id("recent-files").get_by_test_id("recent-file-open")).to_have_count(5)
                assert page.get_by_test_id("recent-files").get_by_test_id("recent-file-open").first.inner_text().startswith("recent-6")
                page.screenshot(path=str(output / "home-recent-five.png"), full_page=True)
                report["recent_limit"] = "seven synthetic records displayed as the newest five"
                report["result"] = "passed"
                context.close()
                browser.close()
        finally:
            stop_host(process)
    report_path = output / "file-first-result.json"
    report_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps({"result": report["result"], "screenshots": len(list(output.glob("*.png"))), "report": str(report_path)}, indent=2))
    return report


def assert_visible_filename(page: Page, expected: str, label: str) -> None:
    """Exactly one visible, non-empty file title must show the expected name."""
    page.wait_for_function(
        """({expected}) => {
            const spans = Array.from(document.querySelectorAll('.file-viewer .file-name span'))
                .filter(el => el.getClientRects().length > 0);
            return spans.length === 1 && (spans[0].textContent || '').trim() === expected;
        }""",
        arg={"expected": expected},
        timeout=15_000,
    )
    titles = page.locator(".file-viewer .file-name span:visible")
    count = titles.count()
    assert count == 1, f"{label}: expected exactly one visible file name, found {count}"
    shown = titles.first.inner_text().strip()
    assert shown, f"{label}: the visible file name is empty"
    assert shown == expected, f"{label}: visible file name {shown!r} != {expected!r}"


def check_focus_mode_selection(page: Page, expected_text: str) -> None:
    """Focus mode keeps a selection, one Escape leaves it, and the draft is unchanged."""
    editor = page.locator(".writing-editor")
    editor.wait_for(state="visible", timeout=15_000)
    focus_button = page.get_by_role("button", name="Focus mode")
    focus_button.wait_for(state="visible", timeout=10_000)
    focus_button.click()
    page.get_by_role("button", name="Exit focus").wait_for(state="visible", timeout=10_000)
    editor.locator(".writing-editor-codemirror .cm-content[contenteditable]").click()
    page.keyboard.press("Control+Home")
    page.keyboard.press("Shift+End")
    page.wait_for_function(
        "() => document.querySelector('.writing-editor')?.getAttribute('data-selection') === 'true'",
        timeout=10_000,
    )
    selected = page.evaluate("() => window.getSelection()?.toString() ?? ''")
    assert selected.strip(), "the editor reported no selection in focus mode"
    page.keyboard.press("Escape")
    page.get_by_role("button", name="Focus mode").wait_for(state="visible", timeout=10_000)
    lines = page.evaluate(
        "() => Array.from(document.querySelectorAll('.writing-editor-codemirror .cm-line')).map(line => line.textContent ?? '')"
    )
    assert "\n".join(lines).strip() == expected_text.strip(), "the draft changed after leaving focus mode"


def assert_controls_inside(page: Page, label: str) -> None:
    """The Source and Preview controls must stay fully inside the visible editor."""
    editor = page.locator(".writing-editor")
    editor.wait_for(state="visible", timeout=10_000)
    box = editor.bounding_box()
    assert box, f"{label}: the editor has no visible box"
    viewport = page.viewport_size
    assert viewport, f"{label}: the viewport size is unknown"
    for action in ("source", "preview"):
        control = page.locator(f"[data-editor-action='{action}']")
        control.wait_for(state="visible", timeout=10_000)
        control_box = control.bounding_box()
        assert control_box, f"{label}: the {action} control has no visible box"
        inside_editor = (
            control_box["x"] >= box["x"] - 0.5
            and control_box["y"] >= box["y"] - 0.5
            and control_box["x"] + control_box["width"] <= box["x"] + box["width"] + 0.5
            and control_box["y"] + control_box["height"] <= box["y"] + box["height"] + 0.5
        )
        assert inside_editor, f"{label}: the {action} control is not inside the editor: {control_box} vs {box}"
        inside_viewport = (
            control_box["x"] >= -0.5
            and control_box["y"] >= -0.5
            and control_box["x"] + control_box["width"] <= viewport["width"] + 0.5
            and control_box["y"] + control_box["height"] <= viewport["height"] + 0.5
        )
        assert inside_viewport, f"{label}: the {action} control is clipped by the viewport: {control_box}"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", required=True, type=Path)
    parser.add_argument("--output-dir", required=True, type=Path)
    args = parser.parse_args()
    exe = args.exe.resolve(strict=True)
    report = run(exe, args.output_dir.resolve())
    return 0 if report["result"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
