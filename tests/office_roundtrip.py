#!/usr/bin/env python3
"""Roundtrip DOCX, PPTX, and XLSX edits through the standalone local app.

The fixture content is synthetic. The app and headless Edge/Chromium use a
temporary local profile and a disposable output directory; no real key input or
native file picker is used. Ctrl+S is sent only through Playwright to reproduce
an editor keyboard event.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import zipfile

from docx import Document
from openpyxl import load_workbook
from playwright.sync_api import expect, sync_playwright
from pptx import Presentation
import xlsxwriter

from core_host import local_bearer, reserve_port, start_host, stop_host, wait_ready
from desktop import ROOT, api_json
from fixtures.generate_previews import make_image, write_docx, write_pptx


DOCX_MARKER = "QA-DOCX-EDIT-7F2A"
PPTX_MARKER = "QA-PPTX-EDIT-8B3C"
DOCX_ORIGINAL_TEXT = "Synthetic preview fixture with an embedded image and total. / 合成预览样本，含图片和合计。"
DOCX_SUGGESTED_TEXT = f"Synthetic preview fixture with {DOCX_MARKER} and total. / 合成预览样本，含图片和合计。"
PPTX_SHORT_TITLE = f"P2 {PPTX_MARKER}"


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def assert_cell_fully_inside_grid(page, cell, label: str) -> dict[str, float]:
    cell_box = cell.bounding_box()
    grid_box = page.locator(".office-sheet-grid-wrap").bounding_box()
    assert cell_box is not None and grid_box is not None, f"{label}: selected cell or grid is not rendered"
    viewport = page.evaluate("({width: window.innerWidth, height: window.innerHeight})")
    tolerance = 0.5
    assert cell_box["x"] >= grid_box["x"] - tolerance, f"{label}: selected cell is left of the visible grid"
    assert cell_box["y"] >= grid_box["y"] - tolerance, f"{label}: selected cell is above the visible grid"
    assert cell_box["x"] + cell_box["width"] <= grid_box["x"] + grid_box["width"] + tolerance, f"{label}: selected cell is right of the visible grid"
    assert cell_box["y"] + cell_box["height"] <= grid_box["y"] + grid_box["height"] + tolerance, f"{label}: selected cell is below the visible grid"
    assert cell_box["x"] >= -tolerance and cell_box["y"] >= -tolerance, f"{label}: selected cell is outside the app viewport"
    assert cell_box["x"] + cell_box["width"] <= viewport["width"] + tolerance, f"{label}: selected cell is beyond the app viewport right edge"
    assert cell_box["y"] + cell_box["height"] <= viewport["height"] + tolerance, f"{label}: selected cell is beyond the app viewport bottom edge"
    return {"cell_x": cell_box["x"], "cell_y": cell_box["y"], "cell_width": cell_box["width"], "cell_height": cell_box["height"], "grid_x": grid_box["x"], "grid_y": grid_box["y"], "grid_width": grid_box["width"], "grid_height": grid_box["height"], "viewport_width": viewport["width"], "viewport_height": viewport["height"]}


def archive_member_hashes(path: Path, prefix: str) -> dict[str, str]:
    with zipfile.ZipFile(path) as archive:
        return {name: sha256(archive.read(name)) for name in archive.namelist() if name.startswith(prefix)}


def make_workbook(path: Path) -> None:
    workbook = xlsxwriter.Workbook(str(path))
    sheet = workbook.add_worksheet("Data")
    sheet.write("A1", "code")
    sheet.write_number("B1", 10)
    sheet.write("A2", "second")
    sheet.write_number("B2", 20)
    sheet.write("A3", "total")
    sheet.write_formula("B3", "=SUM(B1:B2)", None, 30)
    sheet.write("C1", "leading zero")
    sheet.write_number("D1", 7, workbook.add_format({"num_format": "00000", "bold": True, "font_color": "#1F4E78"}))
    workbook.add_worksheet("Other").write("AA101", "sentinel")
    workbook.close()


def make_fixtures(folder: Path) -> dict[str, str]:
    folder.mkdir(parents=True, exist_ok=True)
    png = make_image().getvalue()
    write_docx(folder / "sample.docx", png)
    write_pptx(folder / "sample.pptx", png)
    doc = Document(folder / "sample.docx")
    doc.paragraphs[1].text = DOCX_ORIGINAL_TEXT
    table = doc.tables[0]
    table.cell(0, 0).text = "编号 / ID"
    table.cell(0, 1).text = "金额 / Amount"
    table.cell(len(table.rows) - 1, 0).text = "合计 / Total"
    doc.sections[0].header.paragraphs[0].text = "Lile Preview | 中文预览"
    doc.save(folder / "sample.docx")
    make_workbook(folder / "sample.xlsx")
    return {name: sha256((folder / name).read_bytes()) for name in ("sample.docx", "sample.pptx", "sample.xlsx")}


def launch_browser(pw):
    candidates = [
        shutil.which("msedge"), r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe", shutil.which("chrome"),
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    ]
    executable = next((Path(value) for value in candidates if value and Path(value).is_file()), None)
    try:
        return pw.chromium.launch(headless=True), "Playwright Chromium"
    except Exception:
        if executable is None:
            raise RuntimeError("Playwright Chromium is unavailable and no local Edge/Chrome was found")
        return pw.chromium.launch(headless=True, executable_path=str(executable)), str(executable)


def docx_content(path: Path) -> dict[str, object]:
    doc = Document(path)
    return {
        "paragraphs": [paragraph.text for paragraph in doc.paragraphs],
        "headers": [[paragraph.text for paragraph in section.header.paragraphs] for section in doc.sections],
        "tables": [[[cell.text for cell in row.cells] for row in table.rows] for table in doc.tables],
        "page_breaks": sum(bool(paragraph._p.xpath('.//w:br[@w:type="page"]')) for paragraph in doc.paragraphs),
        "images": len(doc.inline_shapes),
        "media": archive_member_hashes(path, "word/media/"),
    }


def verify_docx(path: Path, original: dict[str, object]) -> dict[str, object]:
    saved = docx_content(path)
    expected_paragraphs = list(original["paragraphs"])
    target_index = expected_paragraphs.index(DOCX_ORIGINAL_TEXT)
    expected_paragraphs[target_index] = DOCX_SUGGESTED_TEXT
    assert saved["paragraphs"] == expected_paragraphs, "DOCX changed other paragraph text"
    assert saved["headers"] == original["headers"], "DOCX header changed"
    assert saved["tables"] == original["tables"], "DOCX bilingual table changed"
    assert saved["page_breaks"] == original["page_breaks"] >= 1, "DOCX page break changed"
    assert saved["images"] == original["images"] == 2, "DOCX embedded image count changed"
    assert saved["media"] == original["media"], "DOCX image bytes changed"
    assert "Lile Preview | 中文预览" in saved["headers"][0][0]
    assert "编号 / ID" in saved["tables"][0][0][0] and "金额 / Amount" in saved["tables"][0][0][1]
    assert "合计 / Total" in saved["tables"][0][-1][0]
    return {"suggested_paragraph": DOCX_MARKER, "bilingual_header": saved["headers"][0][0],
            "bilingual_table_rows": len(saved["tables"][0]), "page_breaks": saved["page_breaks"],
            "images": saved["images"], "other_content_unchanged": True}


def pptx_content(path: Path) -> dict[str, object]:
    ppt = Presentation(path)
    slides = []
    for slide in ppt.slides:
        shapes = []
        for shape in slide.shapes:
            if shape.has_table:
                shapes.append({"table": [[cell.text for cell in row.cells] for row in shape.table.rows]})
            elif shape.has_text_frame:
                shapes.append({"text": shape.text})
            elif shape.shape_type == 13:
                shapes.append({"image": shape.name})
            else:
                shapes.append({"type": str(shape.shape_type), "name": shape.name})
        slides.append(shapes)
    return {"slides": slides, "media": archive_member_hashes(path, "ppt/media/")}


def verify_pptx(path: Path, original: dict[str, object]) -> dict[str, object]:
    saved = pptx_content(path)
    expected = json.loads(json.dumps(original))
    title = expected["slides"][1][0]
    assert "text" in title, "slide 2 title shape missing"
    original_title = title["text"]
    assert len(PPTX_SHORT_TITLE) < len(original_title), "replacement slide 2 title is not shorter"
    title["text"] = PPTX_SHORT_TITLE
    assert saved["slides"] == expected["slides"], "PPTX changed content outside the shortened slide 2 title"
    assert saved["media"] == original["media"], "PPTX image bytes changed"
    assert len(saved["slides"]) == 2
    assert saved["slides"][1][0]["text"] == PPTX_SHORT_TITLE and PPTX_MARKER in PPTX_SHORT_TITLE
    assert saved["slides"][0][2]["table"][-1] == ["Total", "30"]
    assert sum(1 for slide in saved["slides"] for shape in slide if "image" in shape) == 2
    return {"slide_count": len(saved["slides"]), "shortened_slide2_title": PPTX_SHORT_TITLE,
            "title_characters_before_after": [len(original_title), len(PPTX_SHORT_TITLE)],
            "images": sum(1 for slide in saved["slides"] for shape in slide if "image" in shape),
            "other_content_unchanged": True}


def verify_xlsx(path: Path) -> dict[str, object]:
    wb = load_workbook(path, data_only=False)
    try:
        ws = wb["Data"]
        assert ws["B1"].value == 10 and ws["B2"].value == 25, "XLSX edited values did not persist"
        assert ws["B3"].value == "=SUM(B1:B2)", "XLSX formula changed"
        assert ws["D1"].value == 7 and ws["D1"].number_format == "00000" and ws["D1"].font.bold, "XLSX style or leading zero format changed"
        assert wb["Other"]["AA101"].value == "sentinel", "XLSX distant sheet sentinel changed"
        return {"B1": ws["B1"].value, "B2": ws["B2"].value, "B3_formula": ws["B3"].value,
                "D1_number_format": ws["D1"].number_format, "Other!AA101": wb["Other"]["AA101"].value}
    finally:
        wb.close()


def run(exe: Path, output: Path, baseline: bool = False) -> dict[str, object]:
    output.mkdir(parents=True, exist_ok=True)
    report: dict[str, object] = {"result": "failed", "scope": "synthetic local Office files; disposable local host; no credentials"}
    with tempfile.TemporaryDirectory(prefix="lile-office-roundtrip-") as tempdir:
        temp = Path(tempdir)
        fixture_dir = temp / "fixtures"
        originals = make_fixtures(fixture_dir)
        original_docx = docx_content(fixture_dir / "sample.docx")
        original_pptx = pptx_content(fixture_dir / "sample.pptx")
        fixture_bytes = {name: (fixture_dir / name).read_bytes() for name in originals}
        data_dir, home = temp / "data", temp / "home"
        port = reserve_port()
        base = f"http://127.0.0.1:{port}"
        process = start_host(exe, data_dir, port, output / "office-host.log", home)
        try:
            wait_ready(base, process, data_dir)
            bearer = local_bearer(data_dir)
            bootstrap = api_json(base, "/api/bootstrap", bearer, {})
            with sync_playwright() as pw:
                browser, browser_name = launch_browser(pw)
                context = browser.new_context(viewport={"width": 1440, "height": 1000}, device_scale_factor=1)
                context.add_init_script("localStorage.setItem('lile-lang','en'); localStorage.setItem('lile-theme','light');")
                page = context.new_page()
                errors: list[str] = []
                opened_name = "sample.xlsx"
                open_cancel = False
                save_as_name = "sample-edited.xlsx"
                save_requests: list[dict[str, object]] = []
                suggest_requests: list[dict[str, object]] = []
                suggest_responses: list[dict[str, object]] = []
                saved_docs: dict[str, dict[str, str]] = {}

                def documents_route(route):
                    nonlocal open_cancel
                    path = route.request.url.split("?", 1)[0].removeprefix(base)
                    if path == "/api/documents/open":
                        if open_cancel:
                            route.fulfill(json={"cancelled": True})
                            return
                        route.fulfill(json={"documentId": "fixture-" + opened_name, "name": opened_name,
                                            "content": base64.b64encode(fixture_bytes[opened_name]).decode("ascii"),
                                            "mimeType": "application/vnd.openxmlformats-officedocument"})
                    elif path == "/api/documents/recent":
                        route.fulfill(json={"documents": [{"id": identifier, "name": item["name"]}
                                                           for identifier, item in reversed(list(saved_docs.items()))]})
                    elif path.startswith("/api/documents/recent/") and path.endswith("/open"):
                        identifier = path.split("/")[-2]
                        item = saved_docs[identifier]
                        route.fulfill(json={"documentId": identifier, **item})
                    elif path == "/api/documents/save-as":
                        payload = route.request.post_data_json
                        save_requests.append(payload)
                        raw = base64.b64decode(payload["content"])
                        (output / save_as_name).write_bytes(raw)
                        identifier = f"saved-{len(save_requests)}"
                        saved_docs[identifier] = {"name": save_as_name, "content": payload["content"],
                                                  "mimeType": "application/vnd.openxmlformats-officedocument"}
                        route.fulfill(json={"documentId": identifier, "name": save_as_name})
                    elif path == "/api/documents/suggest":
                        payload = route.request.post_data_json
                        suggest_requests.append(payload)
                        replacement = DOCX_SUGGESTED_TEXT if "docx" in payload["documentId"] else PPTX_SHORT_TITLE
                        response = {"revision": payload["revision"], "replacement": replacement}
                        if "requestId" in payload:
                            response["requestId"] = payload["requestId"]
                        suggest_responses.append(response)
                        route.fulfill(json=response)
                    else:
                        route.continue_()

                page.route("**/api/documents/**", documents_route)
                page.on("pageerror", lambda err: errors.append(str(err))
                        if "sandboxed and lacks the 'allow-same-origin' flag" not in str(err) else None)
                page.goto(f"{base}/#local={bootstrap['token']}", wait_until="networkidle", timeout=25_000)
                try:
                    page.locator(".app-shell").wait_for(state="visible", timeout=10_000)
                except Exception:
                    page.screenshot(path=str(output / "startup-failure.png"))
                    (output / "startup-failure.html").write_text(page.content(), encoding="utf-8")
                    (output / "startup-failure.json").write_text(json.dumps({
                        "url": page.url, "title": page.title(), "errors": errors,
                        "body": page.locator("body").inner_text() if page.locator("body").count() else "",
                    }, indent=2), encoding="utf-8")
                    raise

                open_cancel = True
                page.get_by_test_id("open-native-file").first.click()
                page.locator(".task-home").wait_for(state="visible")
                open_cancel = False
                report["open_cancel"] = "canceled picker left the file-first home intact"

                # Reproduce the workbook bug: Ctrl+S immediately while B2 still owns focus.
                page.get_by_test_id("open-native-file").first.click()
                page.get_by_test_id("edit-document").click()
                page.locator('[data-testid="office-document-editor"][data-office-kind="xlsx"]').wait_for(state="visible")
                page.set_viewport_size({"width": 727, "height": 464})
                page.locator(".office-name-box").fill("D6")
                page.locator(".office-name-box").press("Enter")
                d6_cell = page.get_by_test_id("office-cell-D6")
                expect(d6_cell).to_be_focused()
                report["xlsx_D6_visible_bounds"] = assert_cell_fully_inside_grid(page, d6_cell, "D6")
                page.screenshot(path=str(output / "xlsx-D6-visible.png"))
                if not baseline:
                    page.get_by_test_id("office-sheet-tab").nth(1).click()
                    name_box = page.locator(".office-name-box")
                    name_box.fill("AA101")
                    name_box.press("Enter")
                    distant_cell = page.get_by_test_id("office-cell-AA101")
                    expect(distant_cell).to_have_value("sentinel")
                    report["xlsx_name_box"] = {"address": "Other!AA101", "value": distant_cell.input_value(), "visible_bounds": assert_cell_fully_inside_grid(page, distant_cell, "Other!AA101")}
                    page.screenshot(path=str(output / "xlsx-AA101-visible.png"))
                    page.get_by_test_id("office-sheet-tab").first.click()
                cell = page.get_by_test_id("office-cell-B2")
                cell.fill("25")
                assert cell.input_value() == "25", "cell did not accept the synthetic edit"
                dirty_before_shortcut = page.get_by_test_id("dirty-indicator").count() > 0
                with page.expect_response(lambda response: response.url.endswith("/api/documents/save-as"), timeout=10_000) as save_response:
                    cell.press("Control+S")
                assert save_response.value.status == 200
                immediate_saved = False
                immediate_details: dict[str, object] | None = None
                try:
                    immediate_details = verify_xlsx(output / "sample-edited.xlsx")
                    immediate_saved = True
                except AssertionError:
                    pass
                report["xlsx_immediate_ctrl_s"] = {"saved_as_persisted_edit": immediate_saved, "dirty_indicator_before_shortcut": dirty_before_shortcut,
                                                     "focus_blur_before_shortcut": False, "independent_parse": immediate_details}
                # For a baseline binary that captured stale bytes, save again only
                # after committing the grid field, retaining the first result too.
                if not immediate_saved:
                    stale_copy = output / "sample-edited.xlsx"
                    if stale_copy.exists():
                        stale_copy.replace(output / "sample-immediate.xlsx")
                    page.get_by_role("button", name="Close preview", exact=True).click()
                    opened_name = "sample.xlsx"
                    save_as_name = "sample-edited.xlsx"
                    page.get_by_test_id("open-native-file").first.click()
                    page.get_by_test_id("edit-document").click()
                    page.locator('[data-testid="office-document-editor"][data-office-kind="xlsx"]').wait_for(state="visible")
                    cell = page.get_by_test_id("office-cell-B2")
                    cell.fill("25")
                    cell.press("Tab")
                    page.get_by_test_id("dirty-indicator").wait_for(state="visible", timeout=10_000)
                    with page.expect_response(lambda response: response.url.endswith("/api/documents/save-as"), timeout=10_000) as save_response:
                        page.get_by_test_id("office-cell-B1").press("Control+S")
                    assert save_response.value.status == 200
                saved_xlsx = output / "sample-edited.xlsx"
                xlsx_details = verify_xlsx(saved_xlsx)
                report["xlsx_output"] = {"file": saved_xlsx.name, **xlsx_details}
                first_saved_hash = sha256(saved_xlsx.read_bytes())
                with page.expect_response(lambda response: response.url.endswith("/api/documents/save-as"), timeout=10_000) as duplicate_response:
                    page.get_by_test_id("save-copy").click()
                assert duplicate_response.value.status == 200
                assert sha256(saved_xlsx.read_bytes()) == first_saved_hash, "duplicate Save As changed the saved workbook bytes"
                report["duplicate_save"] = "repeated Save As preserved the XLSX output byte-for-byte"

                if baseline:
                    report["result"] = "baseline-only"
                    report["original_files_preserved"] = all(sha256((fixture_dir / name).read_bytes()) == digest for name, digest in originals.items())
                    assert report["original_files_preserved"]
                    context.close()
                    browser.close()
                    return report
                assert immediate_saved and dirty_before_shortcut, "Focused spreadsheet input was not saved immediately"
                # Request and accept a mocked suggestion for one DOCX paragraph.
                page.get_by_role("button", name="Close preview", exact=True).click()
                opened_name = "sample.docx"
                save_as_name = "sample-edited.docx"
                page.get_by_test_id("open-native-file").first.click()
                page.get_by_test_id("edit-document").click()
                page.locator('[data-testid="office-document-editor"][data-office-kind="docx"]').wait_for(state="visible")
                page.wait_for_function("text => Array.from(document.querySelectorAll('[data-testid=office-text-run]')).some(el => el.value === text)", arg=DOCX_ORIGINAL_TEXT, timeout=15_000)
                paragraph = next(page.get_by_test_id("office-text-run").nth(i)
                                 for i in range(page.get_by_test_id("office-text-run").count())
                                 if page.get_by_test_id("office-text-run").nth(i).input_value() == DOCX_ORIGINAL_TEXT)
                paragraph.click()
                suggest_hit = page.evaluate("""() => {
                  const button = document.querySelector('[data-testid="suggest-open"]');
                  if (!button) return { error: 'suggest-open missing' };
                  const box = button.getBoundingClientRect();
                  const x = box.left + box.width / 2;
                  const y = box.top + box.height / 2;
                  const hit = document.elementFromPoint(x, y);
                  const ancestors = [];
                  for (let node = button; node instanceof HTMLElement; node = node.parentElement) {
                    const style = getComputedStyle(node);
                    if (node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth) {
                      ancestors.push({ tag: node.tagName, className: String(node.className),
                        scrollTop: node.scrollTop, scrollLeft: node.scrollLeft,
                        clientWidth: node.clientWidth, clientHeight: node.clientHeight,
                        scrollWidth: node.scrollWidth, scrollHeight: node.scrollHeight,
                        overflowX: style.overflowX, overflowY: style.overflowY });
                    }
                  }
                  const dock = document.querySelector('.composer-dock');
                  const drawer = document.querySelector('.artifact-drawer');
                  const shell = document.querySelector('.app-shell');
                  const main = document.querySelector('.main-column');
                  const workspace = document.querySelector('.workspace-content');
                  const topbar = document.querySelector('.topbar');
                  const describe = element => element ? { tag: element.tagName, id: element.id,
                    className: String(element.className), testId: element.getAttribute('data-testid'),
                    text: (element.innerText || '').slice(0, 100) } : null;
                  const rect = element => {
                    if (!element) return null;
                    const r = element.getBoundingClientRect();
                    return { x: r.x, y: r.y, width: r.width, height: r.height,
                      top: r.top, right: r.right, bottom: r.bottom, left: r.left };
                  };
                  const layout = element => element ? { className: String(element.className), rect: rect(element),
                    clientHeight: element.clientHeight, scrollHeight: element.scrollHeight,
                    display: getComputedStyle(element).display, flex: getComputedStyle(element).flex,
                    height: getComputedStyle(element).height, minHeight: getComputedStyle(element).minHeight,
                    overflowY: getComputedStyle(element).overflowY } : null;
                  return { viewport: { width: innerWidth, height: innerHeight },
                    button: describe(button), buttonRect: rect(button), hit: describe(hit),
                    hitIsButton: hit === button || button.contains(hit),
                    dock: { className: dock?.className, rect: rect(dock), display: dock && getComputedStyle(dock).display },
                    drawer: { className: drawer?.className, rect: rect(drawer) },
                    layout: { shell: layout(shell), main: layout(main), topbar: layout(topbar), workspace: layout(workspace), dock: layout(dock) },
                    ancestors };
                }""")
                (output / "docx-suggest-hit-test.json").write_text(json.dumps(suggest_hit, indent=2), encoding="utf-8")
                page.screenshot(path=str(output / "docx-suggest-hit-test.png"))
                assert suggest_hit.get("hitIsButton"), f"Suggest an edit button is covered at its center: {suggest_hit}"
                page.get_by_test_id("suggest-open").click()
                suggestion_input = page.get_by_test_id("suggest-instruction")
                suggestion_send = page.get_by_test_id("suggest-send")
                suggestion_cancel = page.get_by_test_id("suggest-cancel")
                suggestion_input.fill("Keyboard focus check only; do not send this instruction.")
                suggestion_input.press("Tab")
                expect(suggestion_send).to_be_focused()
                suggestion_send.press("Tab")
                expect(suggestion_cancel).to_be_focused()
                expect(suggestion_input).to_be_visible()
                suggestion_cancel.press("Escape")
                expect(suggestion_input).to_be_hidden()
                expect(paragraph).to_be_focused()
                report["docx_suggestion_keyboard"] = {
                    "tab_order": ["instruction", "send", "cancel"],
                    "tab_kept_panel_open": True,
                    "escape_closed_panel": True,
                    "focus_returned_to_paragraph": True,
                    "request_sent_during_keyboard_check": False,
                }
                page.get_by_test_id("suggest-open").click()
                page.get_by_test_id("suggest-instruction").fill("Keep the bilingual sentence, but add the required external QA marker.")
                page.get_by_test_id("suggest-send").click()
                review = page.locator(".selection-compare [role=status]")
                expect(review).to_be_visible(timeout=15_000)
                expect(review).to_contain_text(DOCX_MARKER)
                page.get_by_test_id("suggest-accept").click()
                expect(paragraph).to_have_value(DOCX_SUGGESTED_TEXT)
                page.get_by_test_id("dirty-indicator").wait_for(state="visible", timeout=10_000)
                with page.expect_response(lambda response: response.url.endswith("/api/documents/save-as"), timeout=10_000) as save_response:
                    page.get_by_test_id("office-text-run").nth(1).press("Control+S")
                assert save_response.value.status == 200
                docx_copy = output / "sample-edited.docx"
                docx_details = verify_docx(docx_copy, original_docx)
                report["docx"] = {"file": docx_copy.name, **docx_details}
                page.get_by_role("button", name="Close preview", exact=True).click()
                page.get_by_test_id("recent-files").get_by_test_id("recent-file-open").filter(has_text=docx_copy.name).click()
                preview = page.frame_locator('iframe[title="Document preview"]').locator("body")
                preview.wait_for(state="visible", timeout=15_000)
                expect(preview).to_contain_text(DOCX_MARKER)
                page.screenshot(path=str(output / "word-reopened.png"))

                # Accept a mocked suggestion that shortens slide 2's title while
                # retaining the exact marker consumed by external office suites.
                page.get_by_role("button", name="Close preview", exact=True).click()
                opened_name = "sample.pptx"
                save_as_name = "sample-edited.pptx"
                page.get_by_test_id("open-native-file").first.click()
                page.get_by_test_id("edit-document").click()
                page.locator('[data-testid="office-document-editor"][data-office-kind="pptx"]').wait_for(state="visible")
                page.get_by_test_id("office-slide").nth(1).get_by_test_id("office-text-run").first.wait_for(state="visible", timeout=15_000)
                slide_two_title = page.get_by_test_id("office-slide").nth(1).get_by_test_id("office-text-run").first
                slide_two_title.click()
                page.get_by_test_id("suggest-open").click()
                page.get_by_test_id("suggest-instruction").fill("Shorten this slide title and retain the external QA marker exactly.")
                page.get_by_test_id("suggest-send").click()
                review = page.locator(".selection-compare [role=status]")
                expect(review).to_be_visible(timeout=15_000)
                expect(review).to_contain_text(PPTX_MARKER)
                page.get_by_test_id("suggest-accept").click()
                expect(slide_two_title).to_have_value(PPTX_SHORT_TITLE)
                page.get_by_test_id("dirty-indicator").wait_for(state="visible", timeout=10_000)
                with page.expect_response(lambda response: response.url.endswith("/api/documents/save-as"), timeout=10_000) as save_response:
                    slide_two_title.press("Control+S")
                assert save_response.value.status == 200
                pptx_copy = output / "sample-edited.pptx"
                pptx_details = verify_pptx(pptx_copy, original_pptx)
                report["pptx"] = {"file": pptx_copy.name, **pptx_details}
                page.get_by_role("button", name="Close preview", exact=True).click()
                page.get_by_test_id("recent-files").get_by_test_id("recent-file-open").filter(has_text=pptx_copy.name).click()
                preview = page.frame_locator('iframe[title="Presentation preview"]').locator("body")
                preview.wait_for(state="visible", timeout=15_000)
                expect(preview).to_contain_text(PPTX_MARKER)
                page.screenshot(path=str(output / "slides-reopened.png"))
                page.get_by_role("button", name="Close preview", exact=True).click()

                # Exercise the full address range without allocating a dense sheet.
                opened_name = "sparse.xlsx"
                save_as_name = "sparse-edited.xlsx"
                sparse_path = fixture_dir / opened_name
                with xlsxwriter.Workbook(str(sparse_path)) as sparse:
                    ledger = sparse.add_worksheet("Ledger")
                    for row in range(10_000):
                        ledger.write_number(row, 0, row + 1)
                        ledger.write_string(row, 1, f"编号-{row:05}")
                    ledger.write_string("XFD1048576", "last record")
                fixture_bytes[opened_name] = sparse_path.read_bytes()
                page.get_by_test_id("open-native-file").first.click()
                page.get_by_test_id("edit-document").click()
                search = page.get_by_label("Search workbook")
                search.fill("last record")
                search.press("Enter")
                distant = page.get_by_test_id("office-cell-XFD1048576")
                expect(distant).to_have_value("last record")
                report["sparse_xlsx_visible_bounds"] = assert_cell_fully_inside_grid(page, distant, "XFD1048576")
                page.screenshot(path=str(output / "xlsx-XFD1048576-visible.png"))
                controls = page.locator(".office-sheet-grid input").count()
                assert 0 < controls <= 480
                distant.fill("00042")
                with page.expect_response("**/api/documents/save-as", timeout=30_000):
                    distant.press("Control+S")
                ledger_copy = load_workbook(output / save_as_name)
                try:
                    assert ledger_copy.active["XFD1048576"].value == "00042"
                    assert ledger_copy.active["B10000"].value == "编号-09999"
                    assert ledger_copy.active["A10000"].value == 10_000
                finally:
                    ledger_copy.close()
                assert sparse_path.read_bytes() == fixture_bytes[opened_name]
                report["sparse_xlsx"] = {"cells": 20_001, "grid_controls_at_edge": controls, "XFD1048576": "00042"}
                page.get_by_role("button", name="Close preview", exact=True).click()

                protected_path = fixture_dir / "protected.xlsx"
                with xlsxwriter.Workbook(str(protected_path)) as secured:
                    locked = secured.add_worksheet()
                    locked.write("A1", "read only")
                    locked.protect()
                blocked = {"protected.xlsx": protected_path.read_bytes(), "damaged.xlsx": b"broken", "legacy.xls": b"legacy"}
                fixture_bytes.update(blocked)
                for opened_name in blocked:
                    page.get_by_test_id("open-native-file").first.click()
                    expect(page.locator(".viewer-error")).to_be_visible()
                    expect(page.get_by_test_id("edit-document")).to_have_count(0)
                    page.get_by_role("button", name="Close preview", exact=True).click()
                report["blocked_formats"] = list(blocked)

                originals_after = {name: sha256((fixture_dir / name).read_bytes()) for name in originals}
                assert originals_after == originals, "one or more original fixture files changed"
                report["original_fixture_hashes"] = originals
                report["original_fixture_hashes_after"] = originals_after
                report["original_files_preserved"] = True
                report["save_as_calls"] = len(save_requests)
                report["suggestion_calls"] = len(suggest_requests)
                assert len(suggest_requests) == 2, "expected one mocked suggestion each for DOCX and PPTX"
                for payload in suggest_requests:
                    assert payload["kind"] == "text" and payload["consent"] is True
                    assert payload["revision"], "suggestion omitted revision"
                for payload, response in zip(suggest_requests, suggest_responses):
                    assert response["revision"] == payload["revision"]
                    if "requestId" in payload:
                        assert response["requestId"] == payload["requestId"]
                report["suggestion_protocol"] = "mock echoed revision and requestId when present"
                report["browser"] = browser_name
                report["page_errors"] = errors
                assert not errors, "browser errors: " + " | ".join(errors)
                report["result"] = "passed"
                context.close()
                browser.close()
        finally:
            stop_host(process)
    (output / "office-roundtrip-result.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps({"result": report["result"], "report": str(output / "office-roundtrip-result.json")}, indent=2))
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", required=True, type=Path)
    parser.add_argument("--output-dir", required=True, type=Path)
    parser.add_argument("--baseline", action="store_true", help="record the old no-blur Ctrl+S behavior and continue")
    args = parser.parse_args()
    exe = args.exe.resolve(strict=True)
    report = run(exe, args.output_dir.resolve(), args.baseline)
    if args.baseline and "xlsx_immediate_ctrl_s" in report:
        report["result"] = "baseline-only"
        (args.output_dir.resolve() / "office-roundtrip-result.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
        return 0
    if not args.baseline:
        cached = load_workbook(args.output_dir / "sample-edited.xlsx", data_only=True)
        try:
            assert cached["Data"]["B3"].value in (None, 35), "saved XLSX retained an outdated calculated value"
        finally:
            cached.close()
        assert report.get("xlsx_immediate_ctrl_s", {}).get("saved_as_persisted_edit"), "Ctrl+S Save As omitted the focused XLSX edit"
    return 0 if report.get("result") == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
