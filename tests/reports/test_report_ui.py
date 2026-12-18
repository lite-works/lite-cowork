"""Guard the removal of the local weekly report panel from Lite Cowork core.

The report panel no longer ships in the core shell, so no report shortcut may
appear on Home or inside a thread. The report service itself stays in place:
this suite keeps the mixed corpus scan and save coverage against the real
local application, and the API contract check under the same folder keeps the
rest of the service covered. Everything runs locally, without an AI service,
and all output and screenshots stay in the requested temp folder.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import time
from typing import Any

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))

import ledger_fixtures as fixtures  # noqa: E402
import ledger_oracle as oracle  # noqa: E402
from app_harness import LocalApp  # noqa: E402

REPORT_LABELS = ("Local weekly report", "本地周报")


class QA:
    def __init__(self) -> None:
        self.checks: list[dict[str, str]] = []
        self.blockers: list[str] = []

    def expect(self, name: str, condition: bool, detail: str = "", blocker: bool = False) -> None:
        status = "pass" if condition else "fail"
        self.checks.append({"name": name, "status": status, "detail": detail})
        if not condition and blocker:
            self.blockers.append(f"{name}: {detail}")

    @property
    def failed(self) -> bool:
        return any(item["status"] == "fail" for item in self.checks)


def file_hashes(root: Path) -> dict[str, str]:
    return {
        path.relative_to(root).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in sorted(root.rglob("*")) if path.is_file()
    }


def totals_in_workbook(path: Path) -> dict[str, tuple[int, int]]:
    from openpyxl import load_workbook

    workbook = load_workbook(path, data_only=False)
    if workbook.sheetnames != ["Summary", "Detail", "Issues", "Sources"]:
        raise AssertionError(f"unexpected sheets: {workbook.sheetnames}")
    sheet = workbook["Summary"]
    for index, row in enumerate(sheet.iter_rows(values_only=True), start=1):
        if row[0] == "Currency":
            totals: dict[str, tuple[int, int]] = {}
            for values in sheet.iter_rows(min_row=index + 1, values_only=True):
                currency = values[0]
                if currency not in ("USD", "EUR"):
                    break
                totals[str(currency)] = (round(float(values[1]) * 100), int(values[2]))
            return totals
    raise AssertionError("Summary sheet has no currency totals table")


def workbook_bytes(totals: dict[str, tuple[int, int]]) -> bytes:
    """Build a workbook that carries the independent oracle totals."""
    from openpyxl import Workbook

    book = Workbook()
    summary = book.active
    summary.title = "Summary"
    summary.append(["Currency", "Total", "Entries"])
    for currency, (cents, count) in totals.items():
        summary.append([currency, cents / 100, count])
    for name in ("Detail", "Issues", "Sources"):
        book.create_sheet(name)
    buffer = io.BytesIO()
    book.save(buffer)
    return buffer.getvalue()


def launch_browser(playwright):
    try:
        return playwright.chromium.launch(headless=True)
    except Exception:
        browser_root = Path(os.environ.get("LOCALAPPDATA", "")) / "ms-playwright"
        candidates: list[Path] = []
        if browser_root.is_dir():
            for pattern in ("chromium-*/chrome-win64/chrome.exe", "chromium_headless_shell-*/chrome-headless-shell-win64/chrome-headless-shell.exe"):
                candidates.extend(sorted(browser_root.glob(pattern), reverse=True))
        for candidate in (
            shutil.which("msedge"),
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
            shutil.which("chrome"),
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        ):
            if candidate:
                candidates.append(Path(candidate))
        for executable in candidates:
            if executable.is_file():
                try:
                    return playwright.chromium.launch(headless=True, executable_path=str(executable))
                except Exception:
                    continue
        raise RuntimeError("no headless Playwright Chromium, Edge or Chrome is available")


def report_shortcuts(page) -> dict[str, int]:
    """Count every trace of the retired local weekly report panel."""
    return page.evaluate(
        """(labels) => ({
          openReport: document.querySelectorAll('[data-testid="open-report"]').length,
          openReportThread: document.querySelectorAll('[data-testid="open-report-thread"]').length,
          reportTestIds: document.querySelectorAll('[data-testid^="report-"]').length,
          reportPanel: document.querySelectorAll('[data-testid="report-panel"]').length,
          reportLabels: Array.from(document.querySelectorAll('button, a, [role="button"]'))
            .filter((node) => labels.some((label) => (node.textContent || '').includes(label))).length,
        })""",
        list(REPORT_LABELS),
    )


def check_no_report_shortcut(qa: QA, shortcuts: dict[str, int], surface: str) -> None:
    remaining = {name: count for name, count in shortcuts.items() if count}
    qa.expect(f"{surface} offers no report shortcut", not remaining, str(remaining), blocker=True)


def wait_for_terminal(app, task_id: str, timeout: float = 60.0) -> dict[str, Any]:
    """Wait until the guard thread stops running, so the shell can open it."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for task in app.state().get("tasks", []):
            if str(task.get("id")) == task_id and str(task.get("status")) not in ("queued", "running"):
                return task
        time.sleep(0.5)
    raise AssertionError(f"the guard thread never reached a terminal state: {task_id}")


def run(output: Path) -> dict[str, object]:
    from playwright.sync_api import sync_playwright

    qa = QA()
    workspace = Path(tempfile.mkdtemp(prefix="report-mixed-fixtures-", dir=output))
    fixtures_set = fixtures.build_fixtures(workspace)
    initial_hashes = file_hashes(workspace)
    built_files = {path.relative_to(workspace).as_posix() for path in fixtures_set.all_paths()}
    expected_summary = dict((currency, (cents, count)) for currency, cents, count in fixtures.MIXED_EXPECTED_TOTALS)
    report_oracle = oracle.review_rows(fixtures_set.mixed_rows())
    qa.expect("independent oracle matches committed fixture total", expected_summary == {row["currency"]: (row["amountCents"], row["entryCount"]) for row in report_oracle.totals}, str(report_oracle.totals))
    if report_oracle.coverage().get("ledger.csv", {}).get("totalRows") != 6:
        qa.expect("oracle conserves CSV rows", False, str(report_oracle.coverage()))

    if not (ROOT / "web" / "dist" / "index.html").is_file():
        qa.expect("integrated web bundle exists", False, "run npm --prefix web run build first", blocker=True)
        return {"result": "fail", "checks": qa.checks, "blockers": qa.blockers, "screenshots": str(output)}

    try:
        with LocalApp(rebuild=True) as app:
            workspace_info = app.register_workspace(workspace)
            workspace_id = str(workspace_info.get("id", ""))
            state = app.state()
            qa.expect("registered workspace is selected from local state", any(item.get("id") == workspace_id for item in state.get("workspaces", [])), str(workspace_info))
            token = app.browser_token()

            # The report service still reads the mixed corpus, even though the
            # core shell no longer offers the panel.
            scan = app.request("/api/reports/scan", {"workspace": workspace_id})
            qa.expect("the report scan is accepted", scan.ok, f"HTTP {scan.status}")
            payload = scan.json() if scan.ok else {}
            snapshot = str(payload.get("snapshot", ""))
            files = payload.get("files", [])
            paths = {str(item.get("path")) for item in files}
            qa.expect("the scan sees every fixture file", paths == built_files, f"missing={sorted(built_files - paths)} unexpected={sorted(paths - built_files)}", blocker=True)
            qa.expect("the scan returns a snapshot", bool(snapshot), snapshot, blocker=True)
            by_path = {str(item.get("path")): item for item in files}
            failed = sorted(path for path, item in by_path.items() if item.get("issue"))
            qa.expect("only the unreadable fixture is reported as failed", failed == ["broken.csv"], str(failed), blocker=True)
            for relative in sorted(built_files - {"broken.csv"}):
                entry = by_path.get(relative, {})
                try:
                    decoded = base64.b64decode(str(entry.get("data", "")))
                except Exception:  # noqa: BLE001 - a bad payload is a failure
                    decoded = b""
                qa.expect(f"the scan returns the original bytes of {relative}", decoded == (workspace / relative).read_bytes(), f"{len(decoded)} bytes")
            qa.expect("the scan leaves the original files untouched", file_hashes(workspace) == initial_hashes)

            # The oracle totals travel into a workbook through the real save route.
            totals = {currency: (cents, count) for currency, (cents, count) in expected_summary.items()}
            published_name = "qa-mixed-report.xlsx"
            save = app.request("/api/reports/save", {
                "workspace": workspace_id,
                "snapshot": snapshot,
                "name": published_name,
                "data": base64.b64encode(workbook_bytes(totals)).decode("ascii"),
            })
            qa.expect("the report save is accepted", save.ok, f"HTTP {save.status}: {save.body[:160]!r}")
            receipt = save.json() if save.ok else {}
            published = Path(str(receipt.get("path", "")))
            qa.expect("the saved workbook lands in the reserved folder", published.parent == workspace / "Lite Reports", str(published))
            qa.expect("the saved workbook exists", published.is_file(), str(published))
            if published.is_file():
                saved_totals = totals_in_workbook(published)
                qa.expect("the saved workbook carries the oracle totals", saved_totals == totals, str(saved_totals), blocker=True)
            qa.expect("the original files survive the save", all(file_hashes(workspace).get(name) == digest for name, digest in initial_hashes.items()))

            # A finished thread gives the shell a real place to open, so the
            # thread check does not depend on an AI service.
            guard = app.call("tasks", {
                "workspace": workspace_id,
                "engine": "codex",
                "prompt": "Report removal guard thread",
            })
            guard_id = str(guard.get("id", ""))
            qa.expect("the guard thread starts", bool(guard_id), str(guard))
            if guard_id:
                wait_for_terminal(app, guard_id)

            with sync_playwright() as playwright:
                browser = launch_browser(playwright)
                context = browser.new_context(viewport={"width": 1440, "height": 1050}, device_scale_factor=1)
                context.add_init_script("if (window.top === window) { localStorage.setItem('lile-lang', 'en'); localStorage.setItem('lile-theme', 'light'); }")
                page = context.new_page()
                page_errors: list[str] = []
                page.on("pageerror", lambda error: page_errors.append(str(error)))
                page.goto(f"{app.base_url}/#local={token}", wait_until="networkidle", timeout=30_000)
                page.locator(".app-shell").wait_for(state="visible", timeout=20_000)
                page.get_by_role("heading", name="Start with a file").wait_for(state="visible", timeout=10_000)
                page.screenshot(path=str(output / "report-home.png"), full_page=True)
                home_shortcuts = report_shortcuts(page)
                check_no_report_shortcut(qa, home_shortcuts, "the Home view")

                thread_row = page.locator(".app-shell > .sidebar .thread-row").first
                thread_row.wait_for(state="visible", timeout=10_000)
                thread_row.click()
                page.locator(".thread-view").wait_for(state="visible", timeout=10_000)
                page.screenshot(path=str(output / "report-thread.png"), full_page=True)
                thread_shortcuts = report_shortcuts(page)
                check_no_report_shortcut(qa, thread_shortcuts, "the thread view")
                qa.expect("no uncaught browser page errors", not page_errors, "; ".join(page_errors[:5]))
                context.close()
                browser.close()
    except Exception as error:  # noqa: BLE001 - make a reproducible QA result file
        qa.expect("test execution", False, f"{type(error).__name__}: {error}", blocker=True)

    failures = [item for item in qa.checks if item["status"] == "fail"]
    result = "fail" if failures else "pass"
    return {
        "result": result,
        "checks": qa.checks,
        "productionBlockers": qa.blockers,
        "screenshots": str(output),
        "workspace": str(workspace),
        "expectedInitialTotals": [{"currency": c, "amountCents": amount, "entryCount": count} for c, amount, count in fixtures.MIXED_EXPECTED_TOTALS],
        "expectedRows": {"parseable": len(fixtures_set.mixed_rows()), "detectedFiles": len(fixtures_set.paths)},
        "pending": [],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, help="keep mixed fixture folder, workbook outputs, screenshots and result JSON")
    args = parser.parse_args()
    output = args.output_dir or Path(tempfile.mkdtemp(prefix="lite-reports-ui-"))
    output.mkdir(parents=True, exist_ok=True)
    result = run(output)
    (output / "qa-result.json").write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding="utf-8")
    print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0 if result["result"] == "pass" else 1


if __name__ == "__main__":
    sys.exit(main())
