#!/usr/bin/env python3
"""Headless PDF preview and page-specific annotation regression.

Uses only a generated PDF, a temporary local workspace, and an isolated browser
profile. Requires a freshly built Lile executable, Playwright, Chromium/Edge and
ReportLab, pypdf and the dependencies of tests/editing.py.

Example: python tests/pdf_editing.py --exe build/lile-ui.exe --output-dir %TEMP%/lile-pdf-qa
"""
from __future__ import annotations

from reportlab.pdfgen.canvas import Canvas

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

from pypdf import PdfReader
from playwright.sync_api import expect, sync_playwright

from desktop import ROOT, api_json, reserve_port, wait_server
from editing import canvas_data_url, ensure_english, launch_browser, open_file, save_copy


def make_form(source: Path) -> None:
    pdf = Canvas(str(source), pagesize=(612, 792))
    pdf.drawString(50, 740, "First page")
    pdf.showPage()
    pdf.drawString(50, 740, "Second page")
    pdf.acroForm.textfield(name="Name", x=50, y=560, width=220, height=28)
    pdf.acroForm.checkbox(name="Consent", x=50, y=510)
    pdf.acroForm.choice(name="City", options=["Paris", "London"], value="Paris", x=50, y=460)
    pdf.showPage()
    pdf.save()


def sha256(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def image_count(page) -> int:
    resources = page.get("/Resources", {})
    objects = resources.get("/XObject", {})
    return len(objects.get_object()) if objects else 0


def run(exe: Path, output: Path) -> dict[str, object]:
    with tempfile.TemporaryDirectory(prefix="lile-pdf-page-qa-") as temporary:
        temp = Path(temporary)
        workspace = temp / "workspace"
        workspace.mkdir()
        source = workspace / "sample.pdf"
        make_form(source)
        source_hash = sha256(source.read_bytes())
        port = reserve_port()
        base_url = f"http://127.0.0.1:{port}"
        data_dir = temp / "app-data"
        log_path = output / "lile-server.log"
        with log_path.open("wb") as log:
            env = os.environ.copy()
            env["LILE_DATA_DIR"] = str(data_dir)
            process = subprocess.Popen(
                [str(exe), "serve", "--port", str(port)], cwd=ROOT, env=env,
                stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            try:
                wait_server(base_url, process, log_path)
                token_path = data_dir / "local.token"
                deadline = time.monotonic() + 5
                while not token_path.is_file() and time.monotonic() < deadline:
                    time.sleep(.05)
                token = token_path.read_text(encoding="utf-8").strip()
                workspace_id = api_json(base_url, "/api/workspaces", token, {"path": str(workspace)})["id"]
                ephemeral = api_json(base_url, "/api/bootstrap", token, {}).get("token")
                assert ephemeral, "browser bootstrap token missing"
                with sync_playwright() as playwright:
                    browser, browser_name = launch_browser(playwright)
                    context = browser.new_context(viewport={"width": 1440, "height": 1000}, device_scale_factor=1)
                    context.add_init_script("if (window.top === window) { localStorage.setItem('lile-lang', 'en'); localStorage.setItem('lile-theme', 'light'); }")
                    context.route("**/*", lambda route: route.continue_()
                                  if route.request.url.startswith(base_url + "/") else route.abort())
                    page = context.new_page()
                    errors: list[str] = []
                    page.on("pageerror", lambda error: errors.append(str(error)))
                    page.goto(f"{base_url}/#local={ephemeral}", wait_until="networkidle", timeout=20_000)
                    page.locator(".app-shell").wait_for(state="visible", timeout=10_000)
                    ensure_english(page)
                    open_file(page, "sample.pdf")

                    # Preview search moves to the page containing the query; zoom
                    # changes rendered dimensions; controls reach page 1 and 2.
                    preview = page.locator(".pdf-page canvas")
                    preview.wait_for(state="visible", timeout=15_000)
                    search = page.get_by_role("textbox", name="Search PDF pages")
                    search.fill("second page")
                    page.get_by_role("button", name="Find", exact=True).click()
                    page.locator(".pdf-toolbar").get_by_text("2 / 2", exact=True).wait_for(timeout=10_000)
                    baseline_page2 = hashlib.sha256(canvas_data_url(preview).encode("ascii")).hexdigest()
                    preview_width = preview.evaluate("el => el.width")
                    page.get_by_role("button", name="Zoom in", exact=True).click()
                    page.wait_for_function("w => document.querySelector('.pdf-page canvas')?.width > w", arg=preview_width, timeout=10_000)
                    page.get_by_role("button", name="Previous page", exact=True).click()
                    page.locator(".pdf-toolbar").get_by_text("1 / 2", exact=True).wait_for(timeout=10_000)
                    page.get_by_role("button", name="Next page", exact=True).click()
                    page.locator(".pdf-toolbar").get_by_text("2 / 2", exact=True).wait_for(timeout=10_000)

                    page.get_by_test_id("edit-document").click()
                    editor = page.get_by_test_id("pdf-editor")
                    editor.wait_for(state="visible", timeout=10_000)
                    editor_search = page.get_by_role("textbox", name="Search PDF pages")
                    editor_search.fill("second page")
                    page.locator(".pdf-editor-search").get_by_role("button", name="Find").click()
                    editor.get_by_test_id("pdf-editor-page").wait_for(state="visible", timeout=15_000)
                    page_number = editor.get_by_role("spinbutton", name="PDF page number")
                    page_number.fill("1")
                    page_number.fill("2")
                    expect(page_number).to_have_value("2", timeout=10_000)
                    expect(page.locator(".pdf-editor-page-total")).to_have_text("/ 2", timeout=10_000)
                    editor.get_by_role("button", name="Zoom in").click()
                    page.locator(".pdf-editor-zoom").get_by_text("110%", exact=True).wait_for(timeout=10_000)
                    marker = "QA-PDF-PAGE2-ANNOTATION-51C9"
                    editor.get_by_test_id("pdf-editor-text").fill(marker)
                    editor.get_by_test_id("pdf-editor-add").click()
                    canvas = editor.get_by_test_id("pdf-editor-page")
                    canvas.wait_for(state="visible", timeout=15_000)
                    canvas_data_url(canvas)
                    canvas.click(position={"x": 110, "y": 130})
                    editor.get_by_role("status").filter(has_text=marker).wait_for(timeout=10_000)
                    editor.get_by_role("status").filter(has_text="Page 2").wait_for(timeout=10_000)
                    page.get_by_label("Name", exact=True).fill("Taylor Lee")
                    page.get_by_label("Consent").check()
                    page.get_by_label("City").select_option("London")
                    page.screenshot(path=str(output / "fields.png"))
                    editor.get_by_test_id("pdf-sign").click()
                    pad = page.locator(".pdf-pad canvas").bounding_box()
                    assert pad
                    use_signature = page.get_by_test_id("pdf-use-signature")
                    expect(use_signature).to_be_disabled()
                    page.mouse.click(pad["x"]+30, pad["y"]+30)
                    page.get_by_role("button", name="Clear", exact=True).click()
                    expect(use_signature).to_be_disabled()
                    page.screenshot(path=str(output / "cleared.png"))
                    page.mouse.move(pad["x"]+20, pad["y"]+90)
                    page.mouse.down()
                    for x, y in [(65, 25), (50, 108), (120, 60), (175, 85)]:
                        page.mouse.move(pad["x"]+x, pad["y"]+y, steps=6)
                    page.mouse.up()
                    page.screenshot(path=str(output / "drawing.png"))
                    page.get_by_test_id("pdf-use-signature").click()
                    canvas.click(position={"x": 320, "y": 180})
                    expect(page.locator(".pdf-signature")).to_be_visible()
                    stamp = page.locator(".pdf-signature")
                    initial = stamp.bounding_box()
                    assert initial
                    for handle, dx, dy in [(stamp, 85, 85), (stamp.locator(".pdf-resize"), -35, -15)]:
                        box = handle.bounding_box()
                        assert box
                        x, y = box["x"] + box["width"]/2, box["y"] + box["height"]/2
                        page.mouse.move(x, y)
                        page.mouse.down()
                        page.mouse.move(x+dx, y+dy, steps=8)
                        page.mouse.up()
                    final = stamp.bounding_box()
                    assert final and final["x"] > initial["x"]+70 and final["width"] < initial["width"]-25
                    page.screenshot(path=str(output / "placed.png"))
                    page.get_by_test_id("copy-name").fill("sample-edited.pdf")
                    save_copy(page, "sample-edited.pdf")
                    copied = workspace / "sample-edited.pdf"
                    deadline = time.monotonic() + 12
                    while not copied.is_file() and time.monotonic() < deadline:
                        time.sleep(.1)
                    assert copied.is_file(), "saved PDF copy did not appear in workspace"

                    original_reader = PdfReader(source)
                    edited_reader = PdfReader(copied)
                    assert len(original_reader.pages) == len(edited_reader.pages) == 2
                    before = [image_count(p) for p in original_reader.pages]
                    after = [image_count(p) for p in edited_reader.pages]
                    assert after[0] == before[0], f"annotation changed page 1 image resources: {before} -> {after}"
                    assert after[1] >= before[1] + 2, f"page 2 did not gain annotation image XObject: {before} -> {after}"
                    assert sha256(source.read_bytes()) == source_hash, "original PDF changed"

                    fields = edited_reader.get_fields()
                    assert fields["Name"]["/V"] == "Taylor Lee", fields
                    assert fields["Consent"]["/V"] == "/Yes", fields
                    assert fields["City"]["/V"] == "London", fields
                    page.locator(".pdf-toolbar").get_by_text("1 / 2", exact=True).wait_for(timeout=10_000)
                    page.get_by_role("button", name="Next page", exact=True).click()
                    reopened = page.locator(".pdf-page canvas")
                    reopened_hash = hashlib.sha256(canvas_data_url(reopened).encode("ascii")).hexdigest()
                    assert reopened_hash != baseline_page2, "reopened page 2 render matches the original page 2 despite annotation"
                    assert not errors, "browser errors: " + " | ".join(errors)
                    page.screenshot(path=str(output / "pdf-page2-reopened.png"), full_page=True)
                    context.close()
                    browser.close()
                    return {
                        "result": "passed", "browser": browser_name, "pages": len(edited_reader.pages),
                        "page1_image_xobjects": {"before": before[0], "after": after[0]},
                        "page2_image_xobjects": {"before": before[1], "after": after[1]},
                        "original_unchanged": True, "annotation_page": 2,
                    }
            finally:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", required=True, type=Path, help="freshly built executable embedding current web assets")
    parser.add_argument("--output-dir", required=True, type=Path, help="temporary test logs, report and screenshot")
    args = parser.parse_args()
    exe, output = args.exe.resolve(), args.output_dir.resolve()
    if not exe.is_file():
        parser.error(f"executable does not exist: {exe}")
    output.mkdir(parents=True, exist_ok=True)
    try:
        result = run(exe, output)
    except Exception as error:
        result = {"result": "failed", "error": f"{type(error).__name__}: {error}"}
    (output / "pdf-editing-result.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(json.dumps({"result": result.get("result"), "report": str(output / 'pdf-editing-result.json')}))
    return 0 if result.get("result") == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
