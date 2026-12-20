"""Headless literal text editing checks using synthetic native-document routes."""
from __future__ import annotations

from ui_helpers import close_file_viewer

import argparse
import base64
import csv
import io
import json
from pathlib import Path
import shutil
import tempfile

from playwright.sync_api import sync_playwright, expect

from core_host import local_bearer, reserve_port, start_host, stop_host, wait_ready
from desktop import ROOT, api_json


FIXTURES = [
    ("notes.txt", "first line\r\n中文 first line\r\n"),
    ("bom.txt", "\ufeff中文标题\r\nfirst line\r\n"),
    ("draft.md", "# 中文 first line\r\n\r\nfirst line stays literal.\r\n"),
    ("codes.csv", 'id,description,amount\r\n00123,"第一行\r\n第二行",first line\r\n00124,"中文","first line"\r\n'),
    ("codes-no-final.csv", 'id,description,amount\r\n00123,"第一行\r\n第二行",first line\r\n00124,"中文","first line"'),
]


def launch_browser(pw):
    candidates = [shutil.which("msedge"), r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                  shutil.which("chrome"), r"C:\Program Files\Google\Chrome\Application\chrome.exe"]
    executable = next((Path(item) for item in candidates if item and Path(item).is_file()), None)
    try:
        return pw.chromium.launch(headless=True)
    except Exception:
        if executable is None:
            raise RuntimeError("Playwright Chromium is unavailable and no local Edge/Chrome was found")
        return pw.chromium.launch(headless=True, executable_path=str(executable))


def run(exe: Path, output: Path) -> dict[str, object]:
    report: dict[str, object] = {"result": "failed", "scope": "synthetic text only; temporary host profile; mocked native document routes"}
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="lile-text-edit-") as temporary:
        root = Path(temporary)
        data, home = root / "data", root / "home"
        data.mkdir()
        port = reserve_port()
        base = f"http://127.0.0.1:{port}"
        process = start_host(exe, data, port, output / "host.log", home)
        try:
            wait_ready(base, process, data)
            token = api_json(base, "/api/bootstrap", local_bearer(data), {})["token"]
            fixture_index = 0
            saved: list[tuple[str, str]] = []
            with sync_playwright() as pw:
                browser = launch_browser(pw)
                context = browser.new_context(viewport={"width": 1280, "height": 900})
                context.add_init_script("localStorage.setItem('lile-lang','en'); localStorage.setItem('lile-theme','light');")
                page = context.new_page()

                def routes(route):
                    nonlocal fixture_index
                    path = route.request.url.split("?", 1)[0].removeprefix(base)
                    if path == "/api/documents/recent" and route.request.method == "GET":
                        route.fulfill(json={"documents": []})
                    elif path == "/api/documents/open" and route.request.method == "POST":
                        name, content = FIXTURES[fixture_index]
                        fixture_index += 1
                        route.fulfill(json={"documentId": f"fixture-{fixture_index}", "name": name,
                                            "content": base64.b64encode(content.encode()).decode(), "mimeType": "text/plain"})
                    elif path == "/api/documents/save-as" and route.request.method == "POST":
                        payload = route.request.post_data_json
                        saved.append((payload["name"], base64.b64decode(payload["content"]).decode()))
                        route.fulfill(json={"documentId": f"saved-{len(saved)}", "name": payload["name"]})
                    elif path == "/api/documents/suggest" and route.request.method == "POST":
                        request = route.request.post_data_json
                        route.fulfill(json={"revision": request["revision"], "requestId": request["requestId"], "replacement": "改写内容"})
                    else:
                        route.continue_()

                page.route("**/api/documents/*", routes)
                page.goto(f"{base}/#local={token}", wait_until="networkidle")
                for name, raw_text in FIXTURES:
                    signature = "\ufeff" if raw_text.startswith("\ufeff") else ""
                    original = raw_text.removeprefix(signature)
                    page.get_by_role("button", name="Open file", exact=True).first.click()
                    page.locator(".file-viewer").wait_for(state="visible", timeout=15_000)
                    page.get_by_test_id("edit-document").click()
                    editor = page.locator(".writing-editor-input")
                    editor.wait_for(state="visible", timeout=15_000)
                    if name.endswith(".csv"):
                        page.get_by_role("button", name="Open formatted preview").click()
                        expect(page.locator(".writing-editor-csv-preview")).to_contain_text("00123")
                        expect(page.locator(".writing-editor-csv-preview")).to_contain_text("第二行")
                        page.get_by_label("Sort rows by").select_option("0")
                        page.get_by_role("button", name="Descending").click()
                        expect(page.locator(".writing-editor-csv-preview table tr").nth(1).locator("td").first).to_have_text("00124")
                        page.get_by_role("button", name="Return to editing").click()
                        editor.press("Control+z")
                        expect(editor).to_have_value(original.replace("\r\n", "\n"))
                        editor.press("Control+Shift+z")
                        ending = "\r\n" if original.endswith("\r\n") else ""
                        sorted_original = 'id,description,amount\r\n00124,"中文","first line"\r\n00123,"第一行\r\n第二行",first line' + ending
                        expect(editor).to_have_value(sorted_original.replace("\r\n", "\n"))
                        original = sorted_original

                    page.get_by_role("button", name="Find and replace").click()
                    page.get_by_role("textbox", name="Find").fill("first line")
                    page.get_by_role("textbox", name="Replace with").fill("替换 line")
                    assert page.get_by_role("button", name="Replace all").is_enabled(), (name, editor.input_value(), page.locator(".writing-editor-find-input").input_value(), page.locator(".writing-editor-find-count").inner_text())
                    page.get_by_role("button", name="Replace all").click()
                    changed = original.replace("first line", "替换 line")
                    expect(editor).to_have_value(changed.replace("\r\n", "\n"))
                    editor.press("Control+z")
                    expect(editor).to_have_value(original.replace("\r\n", "\n"))
                    editor.press("Control+Shift+z")
                    expect(editor).to_have_value(changed.replace("\r\n", "\n"))
                    if not name.endswith(".csv"):
                        editor.focus()
                        editor.press("Control+Home")
                        offset = changed.replace("\r\n", "\n").index("替换 line")
                        for _ in range(offset):
                            editor.press("ArrowRight")
                        for _ in "替换 line":
                            editor.press("Shift+ArrowRight")
                        page.get_by_test_id("suggest-open").click()
                        page.get_by_test_id("suggest-instruction").fill("短一点")
                        expect(page.locator(".selection-compare p").first).to_have_text("替换 line")
                        page.get_by_test_id("suggest-send").click()
                        page.get_by_test_id("suggest-accept").click()
                        changed = changed.replace("替换 line", "改写内容", 1)
                        expect(editor).to_have_value(changed.replace("\r\n", "\n"))
                    page.get_by_test_id("save-copy").last.click()
                    expect(page.locator(".file-viewer")).to_be_visible()
                    assert saved[-1] == (name, signature + changed), f"saved bytes changed unexpectedly for {name}"
                    if name.endswith(".csv"):
                        rows = list(csv.reader(io.StringIO(saved[-1][1], newline=""), strict=True))
                        assert rows == [["id", "description", "amount"], ["00124", "中文", "替换 line"], ["00123", "第一行\r\n第二行", "替换 line"]]
                    close_file_viewer(page)
                assert fixture_index == len(FIXTURES)
                context.close()
                browser.close()
            report["formats"] = "plain text, Markdown and CSV retained literal content, CRLF, leading zeroes and quoted multiline cells through find/replace, undo/redo and Save As"
            report["result"] = "passed"
        finally:
            stop_host(process)
    path = output / "text-editing-result.json"
    path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    print(json.dumps({"result": report["result"], "report": str(path)}, indent=2))
    return report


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
