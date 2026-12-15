"""Exercise single-cell file suggestions in a disposable headless host.

The native file dialogs and the suggestion response are mocked at the local
HTTP boundary. All content is synthetic, and every non-local request is blocked.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

from openpyxl import load_workbook
from office_roundtrip import make_workbook
from playwright.sync_api import sync_playwright, expect

from core_host import local_bearer, reserve_port, start_host, stop_host, wait_ready
from desktop import api_json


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
    report: dict[str, object] = {
        "result": "failed",
        "scope": "synthetic XLSX; temporary host profile; one mocked suggestion endpoint; external requests blocked",
    }
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="lile-suggest-") as temporary:
        root = Path(temporary)
        data, home = root / "data", root / "home"
        data.mkdir()
        home.mkdir()
        original = root / "original.xlsx"
        make_workbook(original)
        original_bytes = original.read_bytes()

        port = reserve_port()
        base = f"http://127.0.0.1:{port}"
        process = start_host(exe, data, port, output / "host.log", home)
        try:
            wait_ready(base, process, data)
            bearer = local_bearer(data)
            token = api_json(base, "/api/bootstrap", bearer, {})["token"]
            requests: list[dict[str, object]] = []
            blocked: list[str] = []
            saved: list[Path] = []
            suggest_calls = 0
            save_attempts = 0

            with sync_playwright() as pw:
                browser = launch_browser(pw)
                context = browser.new_context(service_workers="block", viewport={"width": 1440, "height": 1000})
                context.add_init_script("localStorage.setItem('lile-lang','en'); localStorage.setItem('lile-theme','light');")
                page = context.new_page()

                def mock_local(route):
                    nonlocal suggest_calls, save_attempts
                    request = route.request
                    url = request.url
                    if not url.startswith(base + "/") and url != base:
                        blocked.append(url)
                        route.abort()
                        return
                    path = url.split("?", 1)[0].removeprefix(base)
                    if path == "/api/documents/recent" and request.method == "GET":
                        route.fulfill(json={"documents": []})
                    elif path == "/api/documents/open" and request.method == "POST":
                        payload = request.post_data_json
                        requests.append({"path": path, "payload": payload})
                        route.fulfill(json={
                            "documentId": "synthetic-workbook",
                            "name": "original.xlsx",
                            "content": base64.b64encode(original_bytes).decode("ascii"),
                            "mimeType": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                            "revision": "revision-1",
                        })
                    elif path == "/api/documents/suggest" and request.method == "POST":
                        payload = request.post_data_json
                        requests.append({"path": path, "payload": payload})
                        suggest_calls += 1
                        if suggest_calls == 2:
                            route.abort("connectionreset")
                            return
                        if suggest_calls == 3:
                            assert payload.pop("reconcileOnly") is True
                            assert payload == requests[-2]["payload"]
                        answer = "Adds the two amounts." if payload["kind"] == "explain" else "25"
                        route.fulfill(json={"revision": payload["revision"], "requestId": payload["requestId"], "replacement": answer})
                    elif path == "/api/documents/save-as" and request.method == "POST":
                        payload = request.post_data_json
                        requests.append({"path": path, "payload": payload})
                        save_attempts += 1
                        if save_attempts == 1:
                            route.fulfill(json={"cancelled": True})
                            return
                        content = base64.b64decode(payload["content"])
                        destination = root / f"saved-{len(saved) + 1}.xlsx"
                        destination.write_bytes(content)
                        saved.append(destination)
                        route.fulfill(json={"documentId": f"saved-{len(saved)}", "name": destination.name})
                    else:
                        # Permit the app's other local reads, while keeping the
                        # browser fixture unable to contact any remote service.
                        route.continue_()

                page.route("**/*", mock_local)
                started = time.perf_counter()
                page.goto(f"{base}/#local={token}", wait_until="networkidle", timeout=30_000)
                page.on("pageerror", lambda exc: print("page error", exc))
                page.get_by_test_id("open-native-file").first.click()
                page.locator(".viewer-error, [data-testid=office-document-editor]").first.wait_for(timeout=5000)
                if page.locator(".viewer-error").count():
                    raise AssertionError(page.locator(".viewer-error").first.inner_text())
                page.locator('[data-testid="office-document-editor"][data-office-kind="xlsx"]').wait_for(state="visible", timeout=15_000)
                page.get_by_test_id("edit-document").click()
                search = page.get_by_label("Search workbook")
                expect(search).to_be_visible()
                report["first_edit_ready_ms"] = round(1000 * (time.perf_counter() - started), 1)
                assert report["first_edit_ready_ms"] <= 30000
                search.fill("sentinel")
                search.press("Enter")
                expect(page.get_by_test_id("office-cell-AA101")).to_have_value("sentinel")
                search.fill("SUM(")
                search.press("Enter")
                formula = page.get_by_test_id("office-cell-B3")
                expect(formula).not_to_be_editable()
                expect(formula).to_have_value("=SUM(B1:B2)")
                search.fill("")
                cell = page.get_by_test_id("office-cell-B2")
                expect(cell).to_be_editable()
                cell.click()
                expect(cell).to_have_value("20")
                page.get_by_test_id("suggest-open").click()
                page.get_by_test_id("suggest-instruction").fill("Increase this value to 25.")
                page.get_by_test_id("suggest-cancel").click()
                assert not [item for item in requests if item["path"] == "/api/documents/suggest"], (
                    "cancelling the suggestion form should make no request"
                )
                page.get_by_test_id("suggest-open").click()
                page.get_by_test_id("suggest-instruction").fill("Increase this value to 25.")

                # The request is sent only after the explicit user action.
                before_send = len([item for item in requests if item["path"] == "/api/documents/suggest"])
                page.get_by_test_id("suggest-send").click()
                review = page.locator(".selection-compare [role=status]")
                expect(review).to_be_visible(timeout=15_000)
                suggest_requests = [item["payload"] for item in requests if item["path"] == "/api/documents/suggest"]
                assert before_send == 0 and suggest_requests, "suggestion must wait for explicit Send"
                expected = {
                    "documentId": "synthetic-workbook",
                    "revision": suggest_requests[-1]["revision"],
                    "requestId": suggest_requests[-1]["requestId"],
                    "selection": "20",
                    "instruction": "Increase this value to 25.",
                    "kind": "number",
                    "consent": True,
                }
                assert suggest_requests[-1] == expected, f"unexpected single-cell suggestion payload: {suggest_requests[-1]}"
                expect(review).to_contain_text("25")
                page.screenshot(path=str(output / "suggestion-review.png"), full_page=True)
                page.get_by_test_id("suggest-reject").click()
                expect(page.get_by_test_id("office-cell-B2")).to_have_value("20")

                # A second explicit suggestion demonstrates that rejection did
                # not mutate the source and acceptance applies the reviewed value.
                page.get_by_test_id("suggest-open").click()
                page.get_by_test_id("suggest-instruction").fill("Increase this value to 25.")
                page.get_by_test_id("suggest-send").click()
                expect(page.get_by_test_id("suggest-send")).to_have_text("Check previous request")
                expect(cell).to_have_value("20")
                page.get_by_test_id("suggest-send").click()
                expect(review).to_be_visible(timeout=15_000)
                page.get_by_test_id("suggest-accept").click()
                expect(page.get_by_test_id("office-cell-B2")).to_have_value("25")
                with page.expect_response("**/api/documents/save-as"):
                    page.keyboard.press("Control+S")
                expect(page.get_by_test_id("dirty-indicator")).to_be_visible()
                expect(cell).to_have_value("25")
                formula.click()
                page.get_by_test_id("suggest-open").click()
                page.get_by_test_id("suggest-instruction").fill("Explain this formula.")
                page.get_by_test_id("suggest-send").click()
                expect(review).to_contain_text("Adds the two amounts.")
                expect(page.get_by_test_id("suggest-accept")).to_have_count(0)
                assert requests[-1]["payload"]["selection"] == "=SUM(B1:B2)"
                page.get_by_test_id("suggest-reject").click()
                page.keyboard.press("Control+S")
                # Native Save As is mocked through the same local boundary.
                expect(page.get_by_test_id("dirty-indicator")).to_have_count(0, timeout=15_000)
                assert suggest_calls == 4 and save_attempts == 2
                report["reconciled_after_lost_response"] = True
                report["formula_explanation_read_only"] = True
                report["cancelled_save_retained_draft"] = True
                save_calls = [item for item in requests if item["path"] == "/api/documents/save-as"]
                assert save_calls and saved, "Ctrl+S should open Save As and persist the edited workbook"
                (output / "suggestion-edited.xlsx").write_bytes(saved[-1].read_bytes())
                result = load_workbook(saved[-1], data_only=False)
                assert load_workbook(saved[-1], data_only=True).active["B3"].value in (None, 35)
                assert result.active["B3"].value == "=SUM(B1:B2)"
                assert result["Other"]["AA101"].value == "sentinel"
                assert original.read_bytes() == original_bytes
                assert result.active["B2"].value == 25
                assert result.active["A1"].value == "code"
                original_check = load_workbook(original, data_only=True)
                assert original_check.active["B2"].value == 20
                assert original_check.active["A1"].value == "code"
                assert not blocked, f"browser attempted external access: {blocked}"
                report["request"] = expected
                report["suggestion_calls"] = suggest_calls
                report["saved_workbook"] = {"B2": 25, "A1": "code"}
                report["original_workbook"] = {"B2": 20, "A1": "code"}
                report["external_requests_blocked"] = True
                report["result"] = "passed"
                context.close()
                browser.close()
        finally:
            stop_host(process)
    result_path = output / "suggest-ui-result.json"
    result_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps({"result": report["result"], "report": str(result_path)}, indent=2))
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
