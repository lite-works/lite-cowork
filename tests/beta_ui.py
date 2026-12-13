#!/usr/bin/env python3
"""Desktop acceptance check for the beta Ordering to DOCX flow.

The installed executable and copied DPAPI cache live in a disposable profile.
The GUI verifies the approved AI service connection. Only synthetic ordering reports
are loaded, and the test does not request report analysis or expose credentials.
"""

from __future__ import annotations

import argparse
import csv
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
import traceback

from docx import Document
from playwright.sync_api import Page, sync_playwright, expect

from desktop import api_json, wait_server


def port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def ensure_english(page: Page) -> None:
    heading = page.locator(".hero h1")
    heading.wait_for(state="visible", timeout=15_000)
    if "What would you like" not in heading.inner_text():
        page.locator(".lang-button").click()
        page.locator(".hero h1", has_text="What would you like").wait_for(timeout=5_000)


def set_host_language(page: Page, language: str) -> None:
    """Change the host language through Settings while the embedded app is open."""
    settings = page.get_by_test_id("open-settings")
    if not settings.is_visible():
        page.get_by_test_id("miniapp-menu").click()
    settings.click()
    page.get_by_test_id(f"language-{language}").click()
    page.keyboard.press("Escape")


def inject_delayed_conflicting_ordering_state(context) -> None:
    """Make the first embedded state response stale and English, without logging it."""
    context.add_init_script(r"""(() => {
      if (window.top === window) return;
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const response = await originalFetch(...args);
        const requestUrl = typeof args[0] === "string" ? args[0] : args[0]?.url;
        if (!requestUrl || new URL(requestUrl, window.location.href).pathname !== "/api/ordering/state") return response;
        const state = await response.clone().json();
        state.language = "en";
        window.__lileConflictingStateStarted = true;
        await new Promise(resolve => setTimeout(resolve, 2500));
        window.__lileConflictingStateResolved = true;
        return new Response(JSON.stringify(state), {
          status: response.status,
          headers: { "Content-Type": "application/json" }
        });
      };
    })();""")


def independent_docx(path: Path) -> str:
    doc = Document(path)
    return "\n".join([p.text for p in doc.paragraphs] + [cell.text for table in doc.tables for row in table.rows for cell in row.cells])


def install_ordering_from_ui(page: Page, package: Path) -> None:
    close = page.get_by_test_id("close-miniapp")
    if close.is_visible():
        close.click()
    page.get_by_test_id("miniapps-nav").click()
    page.get_by_test_id("miniapp-file").set_input_files(str(package))
    page.get_by_test_id("install-miniapp").click()
    ordering = page.get_by_test_id("open-miniapp-ordering")
    ordering.wait_for(state="visible", timeout=30_000)
    ordering.click()


def run(exe: Path, package: Path, output: Path, source_profile: Path) -> dict[str, object]:
    if not package.is_file():
        raise RuntimeError(f"Mini App package not found: {package}")
    cache = source_profile / "openrouter.dpapi"
    if not cache.is_file():
        raise RuntimeError("the existing DPAPI protected credential cache was not found")
    with tempfile.TemporaryDirectory(prefix="lile-beta-ui-") as temporary:
        temp = Path(temporary)
        data = temp / "profile"
        home = temp / "home"
        workspace = temp / "workspace"
        data.mkdir(); home.mkdir(); workspace.mkdir()
        shutil.copyfile(cache, data / "openrouter.dpapi")
        # A harmless workspace artifact allows the host to register a disposable
        # workspace before the report import flow creates additional files.
        (workspace / "README.txt").write_text("Synthetic beta UI workspace.\n", encoding="utf-8")
        p = port()
        base = f"http://127.0.0.1:{p}"
        log = output / "beta-ui-server.log"
        env = os.environ.copy()
        env.update({"LILE_DATA_DIR": str(data), "LILE_PORT": str(p), "USERPROFILE": str(home), "HOME": str(home)})
        for name in ("OPENROUTER_API_KEY", "BADLANDS_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"):
            env.pop(name, None)
        # The installed host may use Windows system components only. Keep
        # developer tools and Docker off its search path.
        env["PATH"] = os.path.join(os.environ["SYSTEMROOT"], "System32")
        env.pop("NODE_PATH", None)
        env.pop("NODE_OPTIONS", None)
        with log.open("wb") as stream:
            proc = subprocess.Popen([str(exe), "serve", "--port", str(p)], cwd=exe.parent, env=env,
                                    stdin=subprocess.DEVNULL, stdout=stream, stderr=subprocess.STDOUT,
                                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            try:
                wait_server(base, proc, log)
                cli = (data / "local.token").read_text(encoding="utf-8").strip()
                workspace_info = api_json(base, "/api/workspaces", cli, {"path": str(workspace)})
                wid = workspace_info.get("id")
                if not wid:
                    raise RuntimeError("disposable workspace registration returned no ID")
                browser_token = api_json(base, "/api/bootstrap", cli, {}).get("token")
                if not browser_token:
                    raise RuntimeError("local browser session could not be initialized")
                report: dict[str, object] = {"workspace": "synthetic disposable workspace", "connection_verification": "not started"}
                with sync_playwright() as pw:
                    try:
                        browser = pw.chromium.launch(channel="msedge", headless=True)
                    except Exception:
                        browser = pw.chromium.launch(headless=True)
                    context = browser.new_context(accept_downloads=True, viewport={"width": 1440, "height": 1000})
                    context.add_init_script("if (window.top === window) { localStorage.setItem('lile-lang','en'); localStorage.setItem('lile-theme','light'); }")
                    inject_delayed_conflicting_ordering_state(context)
                    page = context.new_page()
                    page.set_default_timeout(15_000)
                    page.goto(f"{base}/#local={browser_token}", wait_until="networkidle")
                    ensure_english(page)
                    started = time.monotonic()
                    # This disposable profile starts without Ordering. Install
                    # the supplied package through the app's own Mini Apps UI.
                    page.get_by_test_id("miniapps-nav").click()
                    if page.get_by_test_id("open-miniapp-ordering").count():
                        raise AssertionError("fresh disposable profile unexpectedly already has Ordering installed")
                    page.get_by_test_id("miniapp-file").set_input_files(str(package))
                    page.get_by_test_id("install-miniapp").click()
                    page.get_by_test_id("open-miniapp-ordering").wait_for(state="visible", timeout=30_000)
                    report["miniapp_install"] = "Ordering installed through Mini Apps UI in a fresh disposable profile"
                    page.locator(".project-list .project-row").first.click()
                    page.locator(".new-document-trigger").wait_for(state="visible")
                    # Exercise blank and memo creation through the ordinary
                    # document modal before opening the ordering panel.
                    for kind, name in (("word-blank", "beta-blank.docx"), ("word-memo", "beta-memo.docx")):
                        page.locator(".new-document-trigger").click()
                        page.get_by_test_id(kind).click()
                        name_field = page.locator("#new-document-name")
                        name_field.fill(name)
                        page.get_by_test_id("create-document").click()
                        page.locator(".file-viewer-header .file-name span").filter(has_text=name).wait_for(timeout=15_000)
                    edit = page.get_by_test_id("edit-document")
                    assert edit.inner_text().strip() == "Edit"
                    page.locator(".lang-button").click()
                    edit.filter(has_text="编辑").wait_for()
                    page.locator(".lang-button").click()
                    edit.filter(has_text="Edit").wait_for()
                    assert page.get_by_test_id("save-copy").inner_text().strip() == "Save a copy"
                    report["language"] = "Word toolbar switched between English and Chinese"
                    assert independent_docx(workspace / "beta-blank.docx").strip() == ""
                    assert "Memorandum" in independent_docx(workspace / "beta-memo.docx")
                    report["documents"] = "blank and memo DOCX documents created in disposable workspace"
                    # Open the independently installed Mini App from its tile.
                    page.get_by_test_id("miniapps-nav").click()
                    page.get_by_test_id("open-miniapp-ordering").click()
                    frame = page.frame_locator('iframe.internal-panel-frame')
                    # The embedded app starts in English and receives a synthetic
                    # delayed server response that also says English. Switch its
                    # host to Chinese before that stale response arrives.
                    page.wait_for_function("() => document.querySelector('iframe.internal-panel-frame')?.contentWindow?.__lileConflictingStateStarted === true", timeout=15_000)
                    set_host_language(page, "zh")
                    page.wait_for_function("() => document.querySelector('iframe.internal-panel-frame')?.contentWindow?.__lileConflictingStateResolved === true", timeout=15_000)
                    frame.locator("html").wait_for(state="attached")
                    expect(frame.locator("html")).to_have_attribute("lang", "zh-CN")
                    frame.get_by_role("heading", name="连接 AI 服务").wait_for(state="visible", timeout=10_000)
                    # A conflicting preference in the embedded document must
                    # not undo the live host choice.
                    frame.locator("html").evaluate("() => localStorage.setItem('cellar.language', 'en')")
                    expect(frame.locator("html")).to_have_attribute("lang", "zh-CN")
                    set_host_language(page, "en")
                    expect(frame.locator("html")).to_have_attribute("lang", "en")
                    frame.get_by_role("heading", name="Connect your AI service").wait_for(state="visible")
                    connect = frame.get_by_role("button", name="Verify and connect the AI service")
                    connect.wait_for(state="visible", timeout=30_000)
                    # This explicit GUI action verifies the approved AI service. The
                    # test never sends uploaded report data to an analysis model.
                    connect.click()
                    try:
                        frame.get_by_role("button", name="Reports & data").wait_for(timeout=30_000)
                    except Exception as error:
                        page.screenshot(path=str(output / "ordering-connect-failed.png"), full_page=True)
                        setup_text = frame.locator("body").inner_text()[:800]
                        raise RuntimeError(f"Ordering did not open after GUI connection verification: {setup_text}") from error
                    report["connection_verification"] = "completed through Ordering GUI"
                    expect(page.get_by_test_id("back-to-miniapps")).to_be_visible()
                    expect(page.get_by_test_id("close-miniapp")).to_be_visible()
                    expect(frame.locator(".embedded-toolbar")).to_be_visible()
                    expect(frame.locator(".sidebar, .topbar, .page-heading")).to_have_count(0)
                    expect(page.locator(".miniapp-view header")).to_have_count(0)
                    expect(page.locator(".breadcrumbs")).to_contain_text("Ordering")
                    page.set_viewport_size({"width": 1120, "height": 740})
                    toolbar = frame.locator(".embedded-toolbar")
                    expect(frame.locator(".embedded-store")).to_have_count(0)
                    assert toolbar.evaluate("(bar) => bar.scrollWidth <= bar.clientWidth && [...bar.querySelectorAll('button')].every(el => parseInt(getComputedStyle(el).fontSize) > 0)")
                    page.screenshot(path=str(output / "ordering-compact.png"))
                    page.set_viewport_size({"width": 1440, "height": 1000})
                    report["embedded_layout"] = "Host owns title and sidebar, Ordering uses one compact business toolbar"

                    ordering_started = time.monotonic()
                    frame.get_by_role("button", name="Reports & data").click()
                    frame.get_by_test_id("sample-reports").click()
                    # Sample bundle is populated in the native report intake
                    # dialog; wait for all four files to be checked locally.
                    frame.get_by_text("All report types found", exact=True).wait_for(timeout=30_000)
                    frame.get_by_role("button", name="Import checked reports", exact=False).wait_for(timeout=30_000)
                    frame.get_by_text("Riverbend", exact=False).first.wait_for(timeout=15_000)
                    frame.get_by_role("button", name="Import checked reports", exact=False).click()
                    frame.get_by_text("Riverbend", exact=False).first.wait_for(timeout=20_000)
                    report["sample_bundle"] = "preview confirmed and imported"
                    page.screenshot(path=str(output / "ordering-imported.png"), full_page=True)

                    frame.get_by_label("Selected store").select_option(label="Riverbend")
                    assert toolbar.evaluate("(bar) => bar.offsetHeight < 64")
                    frame.get_by_role("button", name="Regular replenishment", exact=False).click()
                    row = frame.locator("tbody tr").filter(has_text="100101").first
                    row.wait_for(state="visible", timeout=20_000)
                    row.locator(".product-cell").click()
                    detail = frame.locator(".decision-form")
                    detail.wait_for(state="visible")
                    detail_panel = frame.locator(".details")
                    if "100101" not in detail_panel.inner_text():
                        page.screenshot(path=str(output / "ordering-sku-selection-failed.png"), full_page=True)
                        raise AssertionError("clicking SKU 100101 did not select that product in the decision panel")
                    detail.get_by_role("button", name="Transfer", exact=True).click()
                    detail.get_by_label("Override cases").fill("4")
                    donor = detail.get_by_label("Donor store")
                    if donor.count():
                        donor.select_option(index=1)
                    detail.get_by_role("button", name="Save draft decision").click()
                    detail.get_by_role("button", name="Buy", exact=True).click()
                    detail.get_by_label("Override cases").fill("2")
                    detail.get_by_label("Decision note").fill("Synthetic QA: buy two instead of transferring four.")
                    detail.get_by_role("button", name="Save draft decision").click()
                    frame.get_by_role("button", name="Reviewed draft", exact=False).click()
                    review_row = frame.locator("tbody tr").filter(has_text="100101").first
                    review_row.get_by_text("Buy", exact=True).wait_for()
                    frame.get_by_role("button", name="Reviewed draft", exact=False).filter(has_text="1").wait_for(timeout=10_000)
                    report["review"] = "Riverbend regular SKU 100101 changed to buy 2 with reason"

                    set_host_language(page, "zh")
                    expect(frame.locator("html")).to_have_attribute("lang", "zh-CN")
                    frame.get_by_role("button", name="报表与数据").wait_for(state="visible")
                    frame.locator("tbody tr").filter(has_text="100101").wait_for(state="visible")
                    frame.locator("html").evaluate("() => window.scrollTo(0, 0)")
                    page.screenshot(path=str(output / "ordering-language-zh.png"), full_page=True)
                    set_host_language(page, "en")
                    expect(frame.locator("html")).to_have_attribute("lang", "en")
                    frame.get_by_role("button", name="Reports & data").wait_for(state="visible")
                    frame.locator("tbody tr").filter(has_text="100101").wait_for(state="visible")
                    page.screenshot(path=str(output / "ordering-language-en.png"), full_page=True)
                    report["bilingual_ordering"] = "Settings switched the open Ordering iframe both ways and retained reviewed SKU 100101"

                    with page.expect_download(timeout=15_000) as download_info:
                        frame.get_by_role("button", name="Export draft").click()
                    csv_download = download_info.value
                    csv_path = temp / "reviewed.csv"
                    csv_download.save_as(str(csv_path))
                    rows = list(csv.DictReader(csv_path.read_text(encoding="utf-8-sig").splitlines()))
                    match = next((r for r in rows if r.get("Product ID") == "100101"), None)
                    assert len(rows) == 1 and match and match["Suggested cases"] == "4" and match["Evidence ID"]
                    assert match.get("Action") == "buy" and match.get("Cases") == "2", match
                    report["review_to_csv_seconds"] = round(time.monotonic()-ordering_started, 2)
                    report["csv"] = "download parsed independently; SKU 100101 buy 2"

                    frame.get_by_test_id("order-report").click()
                    page.get_by_test_id("save-order-report").wait_for(state="visible")
                    page.get_by_test_id("save-order-report").click()
                    # The host viewer should now select the created DOCX.
                    page.locator(".file-viewer-header .file-name span").wait_for(timeout=20_000)
                    name = page.locator(".file-viewer-header .file-name span").inner_text().strip()
                    assert name.lower().endswith(".docx"), f"order report did not open a DOCX: {name}"
                    doc_frame = page.frame_locator('iframe[title="Document preview"]')
                    body = doc_frame.locator("body")
                    body.wait_for(state="visible", timeout=25_000)
                    initial = body.inner_text()
                    assert "Riverbend" in initial and "100101" in initial and "buy" in initial.lower(), initial[:400]
                    document = Document(workspace / name)
                    assert len(document.tables) == 1 and len(document.tables[0].rows) == 2
                    cells = [cell.text for cell in document.tables[0].rows[1].cells]
                    assert cells[0] == match["Product ID"] and cells[2:4] == ["buy", "2"]
                    assert all(value in cells[-1] for value in (match["Evidence ID"], match["Note"], "transfer", "Suggested cases: 4"))
                    shutil.copyfile(workspace / name, output / "Sample-order.docx")
                    shutil.copyfile(csv_path, output / "Sample-draft.csv")
                    page.screenshot(path=str(output / "report.png"), full_page=True)
                    page.get_by_test_id("edit-document").click()
                    page.locator('[data-testid="office-document-editor"][data-office-kind="docx"]').wait_for(state="visible")
                    run = page.get_by_test_id("office-text-run").first
                    run.click()
                    run.press("Control+A")
                    run.fill("Beta order report review: QA edit.")
                    run.evaluate("el => el.blur()")
                    page.get_by_test_id("dirty-indicator").wait_for(state="visible")
                    for expected_language in ("zh", "en"):
                        page.locator(".lang-button").click()
                        expect(page.get_by_test_id("save-copy")).to_have_text("另存副本" if expected_language == "zh" else "Save a copy")
                        page.get_by_test_id("dirty-indicator").wait_for(state="visible")
                        if run.evaluate("el => el.innerText || el.value || el.textContent || ''") != "Beta order report review: QA edit.":
                            raise AssertionError("the unsaved DOCX edit was lost while switching the host language")
                    page.get_by_test_id("copy-name").fill("order-report-edited.docx")
                    page.get_by_test_id("save-copy").click()
                    page.wait_for_function("document.querySelector('.file-viewer-header .file-name span')?.textContent?.includes('order-report-edited.docx')", timeout=20_000)
                    page.locator(".top-actions button[title='Browse files']").click()
                    page.locator(".artifact-drawer .file-row").filter(has_text="order-report-edited.docx").click()
                    doc_frame.locator("body").wait_for(state="visible", timeout=25_000)
                    edited_text = doc_frame.locator("body").inner_text()
                    assert "QA edit" in edited_text
                    page.reload(wait_until="networkidle")
                    ensure_english(page)
                    page.locator(".top-actions button[title='Browse files']").click()
                    page.locator(".artifact-drawer .file-row").filter(has_text="order-report-edited.docx").click()
                    doc_frame.locator("body").wait_for(state="visible", timeout=25_000)
                    assert "QA edit" in doc_frame.locator("body").inner_text()
                    report["docx_edit"] = "edited copy reopened in viewer after page reload"
                    text = independent_docx(workspace / "order-report-edited.docx")
                    assert "100101" in text and "Riverbend" in text and "QA edit" in text
                    assert "QA edit" not in independent_docx(workspace / name)
                    # Confirm uninstall removes the app entry, then reinstall
                    # the same package and reconnect through its approved AI service.
                    # The report is open in the workspace after the reload.
                    expect(page.get_by_test_id("close-miniapp")).to_have_count(0)
                    page.get_by_test_id("miniapps-nav").click()
                    page.get_by_test_id("remove-miniapp-ordering").wait_for(state="visible")
                    page.once("dialog", lambda dialog: dialog.accept())
                    page.get_by_test_id("remove-miniapp-ordering").click()
                    page.get_by_test_id("open-miniapp-ordering").wait_for(state="detached", timeout=15_000)
                    if page.get_by_test_id("remove-miniapp-ordering").count():
                        raise AssertionError("Ordering remained listed after uninstall")
                    report["miniapp_uninstall"] = "uninstall confirmation accepted and installed app entry removed"
                    install_ordering_from_ui(page, package)
                    frame = page.frame_locator('iframe.internal-panel-frame')
                    reconnect = frame.get_by_role("button", name="Verify and connect the AI service")
                    reconnect.wait_for(state="visible", timeout=30_000)
                    reconnect.click()
                    frame.get_by_role("button", name="Reports & data").wait_for(timeout=30_000)
                    draft = frame.get_by_role("button", name="Reviewed draft", exact=False).filter(has_text="1")
                    draft.wait_for(timeout=15_000)
                    draft.click()
                    frame.locator("tbody tr").filter(has_text="100101").get_by_text("Buy", exact=True).wait_for()
                    report["miniapp_reinstall"] = "reinstalled package, reapproved AI service, and recovered the reviewed SKU 100101 draft"
                    report["automated_flow_seconds"] = round(time.monotonic()-started, 2)
                    report["docx_parser"] = "python-docx independently verified order data and saved edit"
                    context.close(); browser.close()
                return report
            finally:
                try:
                    api_json(base, "/api/stop", cli, {})
                except Exception:
                    proc.terminate()
                proc.wait(timeout=15)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--package", type=Path, default=Path("installer/dist/Ordering.lileapp"))
    parser.add_argument("--profile", type=Path, required=True, help="profile containing the existing openrouter.dpapi cache")
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args()
    exe = args.exe.resolve(strict=True)
    package = args.package.resolve(strict=True)
    output = args.output_dir.resolve()
    output.mkdir(parents=True, exist_ok=True)
    try:
        source_profile = args.profile.resolve(strict=True)
        result = run(exe, package, output, source_profile)
        result["result"] = "passed"
    except Exception as error:
        frames = traceback.extract_tb(error.__traceback__)
        location = " -> ".join(f"{Path(frame.filename).name}:{frame.lineno} {frame.name}" for frame in frames)
        result = {"result": "failed", "error": f"{type(error).__name__}: {str(error)[:500]}", "location": location}
    (output / "beta-ui-result.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(json.dumps({"result": result["result"], "report": str(output / "beta-ui-result.json")}))
    return 0 if result["result"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
