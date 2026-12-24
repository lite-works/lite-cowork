"""Headless office editor regression and soak runner for Lile.

All documents, app data, and browser state are synthetic and disposable. The
only network access is to the isolated localhost host. --seconds 0 is a bounded
smoke run; the default exercises the app for two hours.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import shutil
import socket
import statistics
import subprocess
import sys
import tempfile
import time

from playwright.sync_api import sync_playwright

from core_host import local_bearer, reserve_port, start_host, stop_host, wait_ready
from desktop import api_json
from office_roundtrip import make_workbook, verify_xlsx
from editing import make_fixtures, SOURCE_FILES, sha256, open_file, browse_files, edit_run, locator_text, save_copy, wait_for_server_file


ROOT = Path(__file__).resolve().parents[1]
OPS_PER_SMOKE = 30
RESTARTS = 10
VIEWPORTS = ((1280, 720), (1440, 900), (1920, 1080))


def browser_launch(pw):
    try:
        return pw.chromium.launch(headless=True), "Playwright Chromium"
    except Exception:
        candidates = [shutil.which("msedge"), r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                      r"C:\Program Files\Microsoft\Edge\Application\msedge.exe", shutil.which("chrome")]
        exe = next((Path(x) for x in candidates if x and Path(x).is_file()), None)
        if exe is None:
            raise RuntimeError("Playwright Chromium and local Edge/Chrome are unavailable")
        return pw.chromium.launch(headless=True, executable_path=str(exe)), str(exe)


def stats(values):
    if not values:
        return {"count": 0, "median_ms": None, "p95_ms": None}
    ordered = sorted(values)
    return {"count": len(values), "median_ms": round(statistics.median(values), 2),
            "p95_ms": round(ordered[math.ceil(.95 * len(ordered)) - 1], 2)}


def proc_metrics(pid):
    try:
        import psutil
    except ImportError:
        return None
    rss, cpu = 0, 0.0
    try:
        host = psutil.Process(pid)
        processes = [host, *host.children(recursive=True)]
        root = psutil.Process(os.getpid())
        processes += [p for p in root.children(recursive=True) if p.pid not in {x.pid for x in processes}]
        for proc in processes:
            try:
                rss += proc.memory_info().rss
                cpu += proc.cpu_percent(interval=0.05)
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                pass
    except (psutil.NoSuchProcess, psutil.AccessDenied):
        pass
    return {"rss_bytes": rss, "cpu_percent": cpu}


def ui_ready(page, base, token):
    page.goto(f"{base}/#local={token}", wait_until="domcontentloaded", timeout=20_000)
    page.locator(".app-shell").wait_for(state="visible", timeout=15_000)


def assert_port_closed(port: int, timeout: float = 3.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.15):
                time.sleep(0.05)
        except OSError:
            return
    raise AssertionError(f"old host port {port} still accepts connections after process exit")


def directory_bytes(root: Path):
    return sum(path.stat().st_size for path in root.rglob("*") if path.is_file())


def verify_saved_sheet(page, base, bearer, workspace_id, expected_text):
    open_doc(page, "sample-edited.xlsx")
    page.get_by_test_id("edit-document").click()
    page.locator('[data-testid="office-document-editor"][data-office-kind="xlsx"]').wait_for(state="visible", timeout=15_000)
    cell = page.get_by_test_id("office-cell-A1")
    assert page.get_by_test_id("office-cell-B2").input_value() == "25"
    assert page.get_by_test_id("office-cell-B3").input_value() == "=SUM(B1:B2)"
    assert expected_text in locator_text(cell), f"reopened workbook lost saved value: {locator_text(cell)!r}"
    discard_current_edit(page)
    close_preview(page)
    response = api_json(base, f"/api/files?workspace={workspace_id}", bearer)
    assert "sample-edited.xlsx" in response.get("files", []), "saved spreadsheet missing after host restart"


def set_preferences(page, lang, theme):
    page.evaluate("([l,t]) => { localStorage.setItem('lile-lang',l); localStorage.setItem('lile-theme',t); document.documentElement.dataset.theme=t; }", [lang, theme])
    page.reload(wait_until="domcontentloaded")
    page.locator(".app-shell").wait_for(state="visible")
    expected_doc_lang = "zh-CN" if lang == "zh" else "en"
    actual = page.evaluate("() => ({lang:document.documentElement.lang, theme:document.documentElement.dataset.theme, savedLang:localStorage.getItem('lile-lang'), savedTheme:localStorage.getItem('lile-theme')})")
    assert actual == {"lang": expected_doc_lang, "theme": theme, "savedLang": lang, "savedTheme": theme}, f"preference state mismatch: {actual}"


def measure_layout(page, output):
    metrics = []
    cdp = page.context.new_cdp_session(page)
    for lang in ("en", "zh"):
        for theme in ("light", "dark"):
            set_preferences(page, lang, theme)
            for scale in (1.0, 1.25, 1.5):
              for width, height in VIEWPORTS:
                logical_width, logical_height = round(width / scale), round(height / scale)
                cdp.send("Emulation.setDeviceMetricsOverride", {"width": logical_width, "height": logical_height,
                          "deviceScaleFactor": scale, "mobile": False})
                page.wait_for_timeout(100)
                data = page.locator(".app-shell").evaluate("el => { const r=el.getBoundingClientRect(); return {scrollWidth:document.documentElement.scrollWidth, clientWidth:document.documentElement.clientWidth, scrollHeight:document.documentElement.scrollHeight, clientHeight:document.documentElement.clientHeight, shell:{x:r.x,y:r.y,width:r.width,height:r.height}} }")
                data.update({"lang": lang, "theme": theme, "viewport_physical": f"{width}x{height}",
                             "viewport_logical": f"{logical_width}x{logical_height}", "device_scale_factor": scale,
                             "document_lang": page.locator("html").get_attribute("lang"),
                             "document_theme": page.locator("html").get_attribute("data-theme")})
                metrics.append(data)
                page.screenshot(path=str(output / f"layout-{lang}-{theme}-{width}x{height}-dpr{str(scale).replace('.', '')}.png"), full_page=True)
                assert data["scrollWidth"] <= logical_width + 2, f"horizontal overflow: {data}"
    cdp.send("Emulation.clearDeviceMetricsOverride")
    cdp.detach()
    return metrics


def open_doc(page, filename):
    if not page.locator(".artifact-drawer").count():
        browse_files(page)
    page.locator(".artifact-drawer .file-row").filter(has_text=filename).first.wait_for(state="visible", timeout=10_000)
    page.locator(".artifact-drawer .file-row").filter(has_text=filename).first.click()
    page.locator(".file-viewer-header .file-name span").filter(has_text=filename).wait_for(timeout=10_000)


def accept_discard_dialog(page):
    dialog = page.locator("dialog.discard-dialog")
    dialog.wait_for(state="visible", timeout=5_000)
    dialog.locator("button.discard-accept").click()
    dialog.wait_for(state="detached", timeout=5_000)


def discard_current_edit(page):
    dirty = page.get_by_test_id("dirty-indicator")
    if not dirty.count() or not dirty.is_visible():
        return
    page.get_by_test_id("discard-edit").click()
    accept_discard_dialog(page)


def close_preview(page):
    button = page.get_by_role("button", name="Close preview", exact=True).first
    if not button.count():
        return
    button.click()
    if page.locator("dialog.discard-dialog").count():
        accept_discard_dialog(page)
    page.locator(".file-viewer").wait_for(state="detached", timeout=10_000)


def edit_once(page, kind, marker):
    page.get_by_test_id("edit-document").click()
    editor = page.locator(f'[data-testid="office-document-editor"][data-office-kind="{kind}"]')
    editor.wait_for(state="visible", timeout=10_000)
    if kind == "docx": target = page.get_by_test_id("office-text-run").first
    elif kind == "pptx": target = page.get_by_test_id("office-slide").first.get_by_test_id("office-text-run").first
    else: target = page.get_by_test_id("office-cell-A1")
    target.evaluate("el => { window.__officeSoakFeedback=[]; el.addEventListener('input', () => { const t=performance.now(); requestAnimationFrame(() => window.__officeSoakFeedback.push(performance.now()-t)); }, {once:true}); }")
    edit_run(target, marker)
    page.wait_for_function("() => window.__officeSoakFeedback?.length > 0")
    feedback_ms = page.evaluate("() => window.__officeSoakFeedback[0]")
    page.get_by_test_id("dirty-indicator").wait_for(state="visible", timeout=10_000)
    assert marker in locator_text(target)
    discard_current_edit(page)
    return feedback_ms


def sustained_edit(page, filename, kind, marker):
    # Keep element references inside the page. Passing thousands of detached
    # React trees to automation can pin them in DevTools after a viewer closes.
    return page.evaluate("""async ([filename, kind, marker]) => {
        const waitFor = async (read, label) => {
            const deadline = performance.now() + 15000;
            do {
                const result = read();
                if (result) return result;
                await new Promise(resolve => setTimeout(resolve, 15));
            } while (performance.now() < deadline);
            throw Error('Office workload timed out waiting for ' + label);
        };
        const find = selector => waitFor(() => document.querySelector(selector), selector);
        const button = id => find('[data-testid="' + id + '"]');
        const row = await waitFor(() => [...document.querySelectorAll('.artifact-drawer .file-row')]
            .find(item => item.innerText.includes(filename)), filename);
        row.click();
        const header = await find('.file-viewer-header .file-name span');
        if (header.textContent.trim() !== filename) throw Error('Wrong active document');
        (await button('edit-document')).click();
        const id = kind === 'xlsx' ? 'office-cell-A1' : 'office-text-run';
        const input = await find('[data-office-kind="' + kind + '"] [data-testid="' + id + '"]:not([readonly])');
        input.focus();
        const prototype = input instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, marker);
        const start = performance.now();
        input.dispatchEvent(new InputEvent('input', {bubbles:true, inputType:'insertText', data:marker}));
        const elapsed = await new Promise(resolve => requestAnimationFrame(() => resolve(performance.now()-start)));
        await button('dirty-indicator');
        if (input.value !== marker) throw Error('Edited text missing');
        (await button('discard-edit')).click();
        (await find('dialog.discard-dialog .discard-accept')).click();
        await waitFor(() => !document.querySelector('[data-testid="dirty-indicator"]'), 'discard');
        (await find('button[aria-label="Close preview"]')).click();
        await waitFor(() => !document.querySelector('.file-viewer'), 'closed viewer');
        return elapsed;
    }""", [filename, kind, marker])


def run(exe: Path, output: Path, seconds: int):
    output.mkdir(parents=True, exist_ok=True)
    report = {"result": "failed", "mode": "smoke" if seconds == 0 else "soak", "requested_seconds": seconds,
              "scope": "synthetic office fixtures; isolated host/profile; localhost only; no provider key configured"}
    with tempfile.TemporaryDirectory(prefix="lile-office-soak-") as td:
        root = Path(td); workspace = root / "fixtures"; workspace.mkdir()
        make_fixtures(workspace)
        make_workbook(workspace / "sample.xlsx")
        initial_hashes = {name: sha256(workspace / name) for name in SOURCE_FILES.values()}
        fixture_archive = output / "source-fixtures"
        fixture_archive.mkdir(exist_ok=True)
        for name in SOURCE_FILES.values():
            shutil.copyfile(workspace / name, fixture_archive / name)
        (output / "source-fixtures.sha256.json").write_text(
            json.dumps(initial_hashes, indent=2, ensure_ascii=False), encoding="utf-8")
        data, home = root / "data", root / "profile"
        data.mkdir(); home.mkdir()
        port = reserve_port(); base = f"http://127.0.0.1:{port}"
        proc = None; browser = None; context = None; page = None
        operations, feedback, memory, console_errors, ignored_console, http_external = [], [], [], [], [], []
        expecting_rejection = [False]
        peak = {"rss_bytes": 0, "cpu_percent": 0.0}
        data_samples = []
        restart_checks = []
        process_port_checks = []
        orphan_processes = []
        start = time.monotonic()
        try:
            with sync_playwright() as pw:
                browser, browser_name = browser_launch(pw)
                report["browser"] = browser_name
                context = browser.new_context(viewport={"width": 1440, "height": 900}, device_scale_factor=1)
                context.add_init_script("if (window.top === window) {localStorage['lile-lang'] ||= 'en';localStorage['lile-theme'] ||= 'light';}")
                page = context.new_page()
                def record_page_error(error):
                    message = str(error)
                    if ("document is sandboxed and lacks the 'allow-same-origin' flag" in message
                            or ("localStorage" in message and "Access is denied for this document" in message)):
                        ignored_console.append(message)
                    else:
                        console_errors.append(message)
                page.on("pageerror", record_page_error)
                def on_console(message):
                    if message.type != "error": return
                    if ("document is sandboxed and lacks the 'allow-same-origin' flag" in message.text
                            or ("localStorage" in message.text and "Access is denied for this document" in message.text)):
                        ignored_console.append(message.text)
                    elif expecting_rejection[0] and "responded with a status of 500" in message.text:
                        ignored_console.append("expected mocked upload rejection")
                    else:
                        console_errors.append(message.text)
                page.on("console", on_console)
                page.on("request", lambda req: http_external.append(req.url) if not req.url.startswith(("http://127.0.0.1", "http://localhost", "data:", "blob:")) else None)
                metrics = context.new_cdp_session(page)
                restart = 0
                while restart <= RESTARTS or (seconds > 0 and time.monotonic() - start < seconds):
                    if restart and restart <= RESTARTS:
                        recovery_mode = "active-sheet-kill" if restart % 2 == 0 else "navigate-away"
                        if restart % 2 == 0:
                            open_doc(page, "sample-edited.xlsx")
                            page.get_by_test_id("edit-document").click()
                            page.locator('[data-testid="office-document-editor"][data-office-kind="xlsx"]').wait_for(state="visible", timeout=15_000)
                        else:
                            page.goto("about:blank")
                        killed_pid = proc.pid
                        killed_port = port
                        try:
                            import psutil
                            descendants = [p.pid for p in psutil.Process(killed_pid).children(recursive=True)]
                        except Exception:
                            descendants = []
                        stop_host(proc)
                        if proc.poll() is None: raise AssertionError(f"host process {killed_pid} survived terminate")
                        assert_port_closed(killed_port)
                        old_exit_code = proc.returncode
                        try:
                            import psutil
                            for child_pid in descendants:
                                try: psutil.Process(child_pid).wait(timeout=0.25)
                                except psutil.NoSuchProcess: continue
                                except psutil.TimeoutExpired: orphan_processes.append(child_pid)
                        except ImportError:
                            pass
                        proc = None
                        port = reserve_port()
                        while port == killed_port:
                            port = reserve_port()
                        base = f"http://127.0.0.1:{port}"
                        if restart >= RESTARTS and seconds and time.monotonic() - start >= seconds: break
                    if proc and proc.poll() is not None:
                        raise RuntimeError(f"Unexpected host exit in cycle {restart}: {proc.returncode}")
                    if not proc:
                        proc = start_host(exe, data, port, output / "host.log", home)
                        wait_ready(base, proc, data)
                        bearer = local_bearer(data)
                        settings = api_json(base, "/api/state?diagnostics=1", bearer).get("settings") or {}
                        assert "key" not in (settings.get("config") or {}), (
                            "the isolated host reported a credential in its settings")
                        ws = api_json(base, "/api/workspaces", bearer, {"path": str(workspace)})
                        token = api_json(base, "/api/bootstrap", bearer, {}).get("token")
                        if not token: raise AssertionError("browser bootstrap token missing")
                        ui_ready(page, base, token)
                        if restart:
                            process_port_checks.append({"restart": restart, "old_pid": killed_pid,
                                                        "old_exit_code": old_exit_code, "old_port": killed_port,
                                                        "old_port_closed": True, "new_port": port,
                                                        "new_host_ready": True})
                        if restart:
                            verify_saved_sheet(page, base, bearer, ws["id"], "SOAK-PERSISTED-XLSX")
                            assert sha256(saved) == report["saved_workbook_sha256"], "saved copy changed during recovery"
                            restart_checks.append({"restart": restart, "mode": recovery_mode, "status": "passed", "old_port_closed": killed_port})
                    if restart == 10 and seconds and time.monotonic() - start >= seconds:
                        break
                    if restart == 0:
                        page.evaluate("() => performance.clearResourceTimings()")
                        reload_started = time.perf_counter()
                        page.reload(wait_until="domcontentloaded")
                        page.locator(".app-shell").wait_for(state="visible", timeout=15_000)
                        warm_reload_ms = round((time.perf_counter() - reload_started) * 1000, 2)
                        warm_resources = page.evaluate("() => performance.getEntriesByType('resource').map(e => ({name:e.name, transferSize:e.transferSize, encodedBodySize:e.encodedBodySize}))")
                        page.wait_for_timeout(2000)
                        idle_snapshot = proc_metrics(proc.pid)
                        report["cache_idle"] = {
                            "warm_resource_count": len(warm_resources),
                            "warm_transfer_bytes": sum(x["transferSize"] for x in warm_resources),
                            "warm_cache_hit_count": sum(1 for x in warm_resources if x["transferSize"] == 0 and x["encodedBodySize"] > 0),
                            "warm_reload_ms": warm_reload_ms,
                            "two_second_idle_processes": idle_snapshot,
                        }
                        report["layout_samples"] = measure_layout(page, output)
                        set_preferences(page, "en", "light")
                        page.set_viewport_size({"width": 1440, "height": 900})
                        # UI operation stream keeps each source pristine: edit, observe feedback, cancel edit.
                        menu = page.get_by_test_id("menu")
                        if menu.count() and menu.is_visible():
                            menu.click()
                        page.get_by_test_id("open-documents").wait_for(state="visible", timeout=10_000)
                        # Persist a synthetic edited spreadsheet for restart recovery checks.
                        open_doc(page, "sample.xlsx")
                        page.get_by_test_id("edit-document").click()
                        page.locator('[data-testid="office-document-editor"][data-office-kind="xlsx"]').wait_for(state="visible", timeout=15_000)
                        cell = page.get_by_test_id("office-cell-A1")
                        edit_run(cell, "SOAK-PERSISTED-XLSX")
                        page.get_by_test_id("office-cell-B2").fill("25")
                        save_copy(page, "sample-edited.xlsx")
                        workspace_id = ws["id"]
                        wait_for_server_file(base, bearer, workspace_id, "sample-edited.xlsx")
                        saved = workspace / "sample-edited.xlsx"
                        report["saved_workbook"] = verify_xlsx(saved)
                        report["saved_workbook_sha256"] = sha256(saved)
                        shutil.copyfile(saved, output / "sample-edited.xlsx")
                        # Saving a copy leaves the source editor dirty; close it through the
                        # app's in-page discard dialog while retaining the saved copy.
                        close_preview(page)
                    for i in range(3):
                        kind = ("docx", "pptx", "xlsx")[(restart * 3 + i) % 3]
                        filename = SOURCE_FILES[kind]
                        marker = f"SOAK-{restart}-{i}-{kind}"
                        if restart < RESTARTS:
                            open_doc(page, filename)
                            feedback.append(edit_once(page, kind, marker))
                            close_preview(page)
                        else:
                            feedback.append(sustained_edit(page, filename, kind, marker))
                        operations.append({"n": len(operations) + 1, "kind": kind, "action": "open-edit-feedback-cancel", "status": "passed"})
                        snap = proc_metrics(proc.pid)
                        if snap:
                            memory.append(snap)
                            peak["rss_bytes"] = max(peak["rss_bytes"], snap["rss_bytes"])
                            peak["cpu_percent"] = max(peak["cpu_percent"], snap["cpu_percent"])
                    if restart == 0:
                        # Force a local save rejection and verify the UI reports it without changing a source.
                        open_doc(page, "sample.docx")
                        page.get_by_test_id("edit-document").click()
                        target = page.get_by_test_id("office-text-run").first
                        edit_run(target, "SOAK-REJECT-SAVE")
                        expecting_rejection[0] = True
                        page.route("**/api/upload?*", lambda route: route.fulfill(status=500, json={"error": "synthetic rejected upload"}))
                        page.get_by_test_id("save-copy").click()
                        page.get_by_role("alert").filter(has_text="synthetic rejected upload").wait_for(timeout=10_000)
                        expecting_rejection[0] = False
                        page.unroute("**/api/upload?*")
                        discard_current_edit(page)
                        operations.append({"n": len(operations) + 1, "kind": "docx", "action": "rejected-save-error", "status": "passed"})
                        close_preview(page)
                        # Mock the native picker API and verify its cancel path without touching the OS picker.
                        page.route("**/api/documents/open", lambda route: route.fulfill(status=200, json={"cancelled": True}))
                        page.goto(f"{base}/#local={token}", wait_until="domcontentloaded")
                        page.get_by_test_id("open-native-file").click()
                        page.wait_for_timeout(100)
                        operations.append({"n": len(operations) + 1, "kind": "picker", "action": "mocked-cancel-open", "status": "passed"})
                    if restart % 10 == 9:
                        page.wait_for_timeout(1000)
                        process_sample = proc_metrics(proc.pid)
                        data_samples.append({"cycle": restart + 1, "data_bytes": directory_bytes(data),
                                             "renderer": metrics.send("Memory.getDOMCounters"),
                                             "heap": metrics.send("Runtime.getHeapUsage"),
                                             "processes": process_sample, "idle_cpu_percent": process_sample["cpu_percent"] if process_sample else None})
                    if seconds == 0 and restart >= RESTARTS and len(operations) >= OPS_PER_SMOKE: break
                    if seconds and time.monotonic() - start >= seconds: break
                    restart += 1
                    if restart % 10 == 0:
                        checkpoint = output / f"cycles-{restart - 9:06d}-{restart:06d}"
                        checkpoint.mkdir(parents=True, exist_ok=True)
                        page.evaluate("() => performance.clearResourceTimings()")
                        page.screenshot(path=str(checkpoint / "progress.png"), full_page=True)
                        (checkpoint / "progress.json").write_text(json.dumps({
                            "completed_cycles": restart, "operations": len(operations),
                            "host_restarts": min(RESTARTS, restart), "elapsed_seconds": round(time.monotonic() - start, 2),
                            "input_feedback": stats(feedback), "process_sample": memory[-1] if memory else None,
                            "idle": data_samples[-1],
                        }, indent=2), encoding="utf-8")
                report["host_restarts"] = min(RESTARTS, max(0, restart))
                report["restart_recovery_checks"] = restart_checks
                report["process_port_checks"] = process_port_checks
                report["orphan_processes"] = orphan_processes
                report["data_directory_samples"] = data_samples
                report["data_directory_bytes_start"] = data_samples[0]["data_bytes"] if data_samples else directory_bytes(data)
                report["data_directory_bytes_end"] = directory_bytes(data)
                report["data_directory_growth_bytes"] = report["data_directory_bytes_end"] - report["data_directory_bytes_start"]
                context.close(); browser.close()
        finally:
            if proc: stop_host(proc)
            if context:
                try: context.close()
                except Exception: pass
            if browser:
                try: browser.close()
                except Exception: pass
        after_hashes = {name: sha256(workspace / name) for name in SOURCE_FILES.values()}
        assert sha256(saved) == report["saved_workbook_sha256"]
        report["source_files_unchanged"] = initial_hashes == after_hashes
        report["source_hashes"] = {name: {"before": initial_hashes[name], "after": after_hashes[name]} for name in initial_hashes}
        report["input_method"] = "Playwright during restart checks, then in-page input events on the same UI"
        report["operations"] = operations
        report["operation_count"] = len(operations)
        report["input_feedback"] = stats(feedback)
        report["host_browser_peak"] = peak if memory else None
        report["process_samples"] = memory
        report["console_errors"] = console_errors
        report["ignored_sandbox_console"] = len(ignored_console)
        report["external_requests"] = http_external
        report["elapsed_seconds"] = round(time.monotonic() - start, 2)
        fails = []
        if len(operations) < OPS_PER_SMOKE: fails.append(f"only {len(operations)} operations completed; expected >= {OPS_PER_SMOKE}")
        if report.get("host_restarts", 0) < RESTARTS: fails.append(f"only {report.get('host_restarts', 0)} host restarts; expected {RESTARTS}")
        if not report["source_files_unchanged"]: fails.append("a synthetic source fixture changed")
        if orphan_processes: fails.append("a host child process survived restart")
        if len(restart_checks) != RESTARTS: fails.append("incomplete workbook reopen verification")
        if console_errors: fails.append("browser console errors observed")
        if http_external: fails.append("external browser requests observed")
        report["failures"] = fails
        report["result"] = "passed" if not fails else "failed"
    result_path = output / "office-soak-result.json"
    result_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    print(json.dumps({"result": report["result"], "operations": report["operation_count"], "restarts": report.get("host_restarts"), "report": str(result_path)}, indent=2))
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", required=True, type=Path)
    parser.add_argument("--output-dir", required=True, type=Path)
    parser.add_argument("--seconds", type=int, default=7200)
    args = parser.parse_args()
    if args.seconds < 0: parser.error("--seconds must be >= 0")
    exe = args.exe.resolve(strict=True)
    report = run(exe, args.output_dir.resolve(), args.seconds)
    return 0 if report["result"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
