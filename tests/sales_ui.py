#!/usr/bin/env python3
"""Headless end-to-end check for Lite Cowork's offline sales report flow.

Requires an already-built Lite Cowork executable and Playwright Chromium or
Edge. It uses synthetic CSVs, a disposable profile and a temporary workspace;
it never configures credentials or invokes an external agent.

Example: python -B tests/sales_ui.py --exe build/lile-test.exe --output-dir build/sales-ui
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from urllib.parse import quote

from playwright.sync_api import expect, sync_playwright

import desktop
import ordering


ROOT = Path(__file__).resolve().parents[1]
ORACLE = ROOT / "skills" / "builtin" / "report" / "scripts" / "test_report.py"


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def fetch_report(base: str, token: str, workspace: str, task: dict) -> bytes:
    path = task["report"]["outputPath"]
    url = f"{base}/api/file?workspace={quote(workspace)}&path={quote(path)}&task={quote(task['id'])}"
    request = __import__("urllib.request", fromlist=["Request"]).Request(
        url, headers={"Authorization": f"Bearer {token}"}
    )
    with __import__("urllib.request", fromlist=["urlopen"]).urlopen(request, timeout=8) as response:
        return response.read()


def oracle(source: Path, report: bytes, output: Path) -> None:
    report_file = output / "oracle-report.md"
    report_file.write_bytes(report)
    result = subprocess.run(
        [sys.executable, str(ORACLE), str(source), str(report_file)],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
    )
    assert "SKILL_REPORT_VERIFIED" in result.stdout, result.stdout


def check(exe: Path, output: Path) -> dict[str, object]:
    output.mkdir(parents=True, exist_ok=True)
    result: dict[str, object] = {"result": "failed", "scope": "synthetic local data; no credentials; no external agent"}
    with tempfile.TemporaryDirectory(prefix="lile-sales-ui-") as directory:
        temp = Path(directory)
        home, data, workspace = temp / "home", temp / "data", temp / "workspace"
        home.mkdir(); data.mkdir(); workspace.mkdir()
        first_source = workspace / "sales.csv"
        next_source = workspace / "sales-updated.csv"
        first_source.write_text("id,amount\nA01,10\nB02,20\n", encoding="utf-8", newline="")
        next_source.write_text("id,amount\nA01,10\nB02,25\n", encoding="utf-8", newline="")
        original_hashes = {p.name: digest(p.read_bytes()) for p in (first_source, next_source)}
        port = ordering.reserve_port()
        base = f"http://127.0.0.1:{port}"
        log_path = output / "lile-sales-server.log"
        process = ordering.start_host(exe.resolve(), data, port, log_path, home, installed_only=True)
        cli = ""
        browser = None
        try:
            ordering.wait_ready(base, process, data)
            cli = ordering.read_local_bearer(data)
            added = desktop.api_json(base, "/api/workspaces", cli, {"path": str(workspace)})
            workspace_id = added["id"]

            with sync_playwright() as pw:
                candidates = [
                    shutil.which("msedge"),
                    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                    shutil.which("chrome"),
                    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                ]
                executable = next((Path(p) for p in candidates if p and Path(p).is_file()), None)
                try:
                    browser = pw.chromium.launch(headless=True)
                except Exception:
                    if executable is None:
                        raise RuntimeError("Playwright Chromium is missing and no Edge/Chrome executable was found")
                    browser = pw.chromium.launch(headless=True, executable_path=str(executable))
                context = browser.new_context(viewport={"width": 1440, "height": 1000}, locale="en-US")
                context.add_init_script("if(window===top){localStorage.setItem('lile-lang','en');localStorage.setItem('lile-theme','light')}")
                page = context.new_page()
                page.set_default_timeout(8_000)
                page.goto(base + "/#local=" + desktop.api_json(base, "/api/bootstrap", cli, {})["token"], wait_until="networkidle")
                expect(page.get_by_test_id("sales-report-action")).to_be_visible()
                page.screenshot(path=str(output / "sales-home-empty-light-en-large.png"), full_page=True)
                page.set_viewport_size({"width": 390, "height": 844})
                page.screenshot(path=str(output / "sales-home-empty-light-en-small.png"), full_page=True)
                page.locator(".lang-button").click()
                page.get_by_test_id("sales-report-action").wait_for()
                page.screenshot(path=str(output / "sales-home-empty-light-zh-small.png"), full_page=True)
                page.locator(".lang-button").click()
                page.set_viewport_size({"width": 1440, "height": 1000})

                page.get_by_test_id("sales-report-action").click()
                expect(page.locator("#sales-workspace")).to_be_visible()
                page.locator("#sales-workspace").select_option(workspace_id)
                page.locator("#sales-csv").select_option("sales.csv")
                page.get_by_test_id("sales-create").click()
                expect(page.locator(".sales-report-row")).to_have_count(1)
                expect(page.get_by_test_id("sales-report-result").locator("strong")).to_have_text("30")
                state = desktop.api_json(base, "/api/state", cli)
                first = next(t for t in state["tasks"] if t.get("report", {}).get("sourcePath") == "sales.csv")
                first_report = fetch_report(base, cli, workspace_id, first)
                oracle(first_source, first_report, output)
                assert b"Exact decimal total: **30**" in first_report
                assert digest(first_source.read_bytes()) == original_hashes["sales.csv"]
                page.screenshot(path=str(output / "sales-first-30-light-en-large.png"), full_page=True)

                page.get_by_test_id(f"sales-apply-{first['id']}").click()
                expect(page.get_by_test_id(f"sales-repeat-{first['id']}")).to_be_visible()
                repeat = page.get_by_test_id(f"sales-repeat-{first['id']}")
                expect(repeat).to_be_visible()
                repeat.click()
                page.locator("#sales-csv").select_option("sales-updated.csv")
                page.get_by_test_id("sales-create").click()
                expect(page.locator(".sales-report-row")).to_have_count(2)
                expect(page.get_by_test_id("sales-report-result").locator("strong")).to_have_text(["35", "30"])
                state = desktop.api_json(base, "/api/state", cli)
                second = next(t for t in state["tasks"] if t.get("report", {}).get("sourcePath") == "sales-updated.csv")
                assert second.get("report", {}).get("previousTaskId") == first["id"]
                second_report = fetch_report(base, cli, workspace_id, second)
                oracle(next_source, second_report, output)
                assert b"Exact decimal total: **35**" in second_report
                assert {p.name: digest(p.read_bytes()) for p in (first_source, next_source)} == original_hashes
                page.screenshot(path=str(output / "sales-repeat-35-light-en-large.png"), full_page=True)
                page.get_by_test_id(f"sales-apply-{second['id']}").click()
                expect(page.get_by_test_id(f"sales-repeat-{second['id']}")).to_be_visible()

                # Invalid input must be rejected by the same user-facing workflow.
                bad_source = temp / "sales-invalid.csv"
                bad_source.write_text("id,amount\nA03,not-money\n", encoding="utf-8", newline="")
                page.locator("#sales-upload").set_input_files(str(bad_source))
                expect(page.locator("#sales-csv option[value='sales-invalid.csv']")).to_have_count(1)
                page.locator("#sales-csv").select_option("sales-invalid.csv")
                page.get_by_test_id("sales-create").click()
                expect(page.get_by_role("alert")).to_be_visible()
                page.screenshot(path=str(output / "sales-invalid-input-error.png"), full_page=True)

                # A valid third report can be rejected, persists as rejected after
                # restart, and its staged report is never written into the source folder.
                page.locator("#sales-csv").select_option("sales.csv")
                page.get_by_test_id("sales-create").click()
                expect(page.locator(".sales-report-row")).to_have_count(3)
                state = desktop.api_json(base, "/api/state", cli)
                candidate = next(t for t in state["tasks"] if t["id"] not in {first["id"], second["id"]} and t.get("report"))
                page.get_by_test_id(f"sales-reject-{candidate['id']}").click()
                expect(page.get_by_test_id(f"sales-report-{candidate['id']}")).to_contain_text("Rejected")
                rejected = desktop.api_json(base, "/api/state", cli)["tasks"]
                rejected = next(t for t in rejected if t["id"] == candidate["id"])
                assert rejected["status"] == "rejected", rejected
                rejected = desktop.api_json(base, f"/api/tasks/{candidate['id']}/reject", cli, {})
                assert rejected["status"] == "rejected", rejected
                files = desktop.api_json(base, f"/api/files?workspace={quote(workspace_id)}", cli)
                expected_files = {
                    "sales.csv", "sales-updated.csv", "sales-invalid.csv",
                    first["report"]["outputPath"], second["report"]["outputPath"],
                }
                assert set(files["files"]) == expected_files, files
                assert {p.name: digest(p.read_bytes()) for p in (first_source, next_source)} == original_hashes
                result.update({"first_total": "30", "repeat_total": "35", "rejected": rejected["id"], "oracle": "SKILL_REPORT_VERIFIED"})
                page.screenshot(path=str(output / "sales-before-restart-rejected.png"), full_page=True)
                context.close()
                browser.close(); browser = None

            process.terminate()
            ordering.wait_stopped(process)
            process = ordering.start_host(exe.resolve(), data, port, log_path, home, installed_only=True)
            ordering.wait_ready(base, process, data)
            cli = ordering.read_local_bearer(data)
            state = desktop.api_json(base, "/api/state", cli)
            recovered = {t["id"]: t for t in state["tasks"]}
            assert recovered[first["id"]]["status"] == "applied"
            assert recovered[second["id"]]["status"] == "applied"
            assert recovered[rejected["id"]]["status"] == "rejected"
            assert {p.name: digest(p.read_bytes()) for p in (first_source, next_source)} == original_hashes
            with sync_playwright() as pw:
                try:
                    browser = pw.chromium.launch(headless=True)
                except Exception:
                    candidates = [shutil.which("msedge"), r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe", r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"]
                    executable = next((Path(p) for p in candidates if p and Path(p).is_file()), None)
                    if executable is None:
                        raise RuntimeError("Playwright Chromium is missing and no Edge executable was found")
                    browser = pw.chromium.launch(headless=True, executable_path=str(executable))
                context = browser.new_context(viewport={"width": 1440, "height": 1000}, locale="en-US")
                context.add_init_script("if(window===top){localStorage.setItem('lile-lang','en');localStorage.setItem('lile-theme','light')}")
                page = context.new_page()
                page.set_default_timeout(8_000)
                token = desktop.api_json(base, "/api/bootstrap", cli, {})["token"]
                page.goto(base + "/#local=" + token, wait_until="networkidle")
                expect(page.get_by_test_id("sales-report-action")).to_be_visible()
                recent_sales = page.locator(".thread-row").filter(has_text="sales.csv")
                assert recent_sales.count() >= 2, f"expected first and repeated sales reports in recents, got {recent_sales.count()}"
                expect(page.get_by_test_id("sales-repeat-home")).to_be_visible()
                page.screenshot(path=str(output / "sales-recent-after-restart.png"), full_page=True)
                page.get_by_test_id("sales-repeat-home").click()
                expect(page.locator("#sales-csv")).to_have_value("sales-updated.csv")
                page.screenshot(path=str(output / "sales-home-repeat-after-restart.png"), full_page=True)
                # Keep the same name and alter the bytes outside the app. Repeating
                # must read the current file even with the old task in history.
                next_source.write_text("id,amount\nA01,10\nB02,27\n", encoding="utf-8", newline="")
                page.get_by_test_id("sales-create").click()
                expect(page.get_by_test_id("sales-report-result").locator("strong")).to_have_text(["37", "35", "30"])
                restarted = next(t for t in desktop.api_json(base, "/api/state", cli)["tasks"] if t["id"] not in recovered)
                assert restarted["report"]["previousTaskId"] == second["id"]
                oracle(next_source, fetch_report(base, cli, workspace_id, restarted), output)
                assert (workspace / first["report"]["outputPath"]).read_bytes() == first_report
                assert (workspace / second["report"]["outputPath"]).read_bytes() == second_report
                result["after_restart_total"] = "37"
                page.reload(wait_until="networkidle")
                recent_sales = page.locator(".thread-row").filter(has_text="sales.csv")
                assert recent_sales.count() >= 2, f"expected first and repeated sales reports after reload, got {recent_sales.count()}"
                page.get_by_test_id("sales-report-action").click()
                expect(page.locator(".sales-report-row")).to_have_count(4)
                page.screenshot(path=str(output / "sales-repeat-after-reload.png"), full_page=True)
                browser.close()
            result.update({"restart": "first and repeat reports persisted; rejected report stayed rejected; source files intact", "result": "passed"})
        finally:
            if process.poll() is None:
                process.terminate()
                ordering.wait_stopped(process)
            if browser:
                try:
                    browser.close()
                except Exception:
                    pass
    result_path = output / "sales-ui-result.json"
    result_path.write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(json.dumps({"result": result["result"], "report": str(result_path)}, indent=2))
    return 0 if result["result"] == "passed" else 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", required=True, type=Path)
    parser.add_argument("--output-dir", required=True, type=Path)
    args = parser.parse_args()
    if not args.exe.resolve().is_file():
        parser.error(f"executable does not exist: {args.exe.resolve()}")
    return check(args.exe.resolve(), args.output_dir.resolve())


if __name__ == "__main__":
    raise SystemExit(main())
