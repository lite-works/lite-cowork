"""Headless end-to-end report review against the real local application.

The test registers and selects a disposable mixed-format workspace, scans it
through the UI, reviews the independent hand-calculated result, confirms a
workbook and Word brief, inspects both files on disk, retries after input
changes, exercises a same-name collision, and verifies safe undo including an
external edit. All output and screenshots stay in the requested temp folder.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
from typing import Any

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))

import ledger_fixtures as fixtures  # noqa: E402
import ledger_oracle as oracle  # noqa: E402
from app_harness import LocalApp  # noqa: E402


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


def verify_workbook(path: Path, qa: QA, prefix: str, expected_usd: int = 1260, expected_included: set[str] | None = None, expected_source_records: int = 11) -> None:
    from openpyxl import load_workbook

    expected_included = expected_included or {"001", "002", "004", "101", "201", "301", "401"}
    workbook = load_workbook(path, data_only=False)
    totals = totals_in_workbook(path)
    qa.expect(f"{prefix}: USD total", totals.get("USD") == (expected_usd, 6 if expected_usd == 1260 else 7), str(totals), blocker=True)
    qa.expect(f"{prefix}: EUR total", totals.get("EUR") == (400, 1), str(totals), blocker=True)

    detail = workbook["Detail"]
    header_row = [cell.value for cell in detail[4]]
    columns = {str(name): index for index, name in enumerate(header_row)}
    records: list[dict[str, Any]] = []
    for row in detail.iter_rows(min_row=5, values_only=True):
        if not row or not row[0] or str(row[0]).startswith("TOTAL"):
            continue
        records.append({name: row[index] for name, index in columns.items() if index < len(row)})
    detail_ids = {str(record["ID"]) for record in records}
    qa.expect(f"{prefix}: conflict excluded from Detail", "003" not in detail_ids, str(sorted(detail_ids)))
    qa.expect(f"{prefix}: no duplicate rows in Detail", sum(str(r["ID"]) == "001" for r in records) == 1, str([r["ID"] for r in records]))
    qa.expect(f"{prefix}: included rows equal the oracle", detail_ids == expected_included, str(sorted(detail_ids)), blocker=True)
    source_refs = {str(record["Source"]) for record in records}
    required_refs = {
        "ledger.csv · row 2",
        "ledger.csv · row 4",
        "ledger.xlsx · sheet Ledger · row 2",
        "ledger.docx · sheet table 1 · row 2",
        "ledger.txt · row 2",
        "ledger.pdf · row 2 · page 1",
    }
    qa.expect(f"{prefix}: detail source references", required_refs.issubset(source_refs), str(sorted(source_refs)))

    issues = workbook["Issues"]
    issue_codes = {str(row[1]) for row in issues.iter_rows(min_row=5, values_only=True) if len(row) > 1 and row[1]}
    expected_codes = {"duplicate-identical", "duplicate-conflict", "incompatible-currencies", "file-unreadable"}
    qa.expect(f"{prefix}: exceptions are listed", expected_codes.issubset(issue_codes), str(sorted(issue_codes)))

    sources = workbook["Sources"]
    source_records = [row for row in sources.iter_rows(min_row=5, values_only=True) if row and row[0]]
    qa.expect(f"{prefix}: every parseable source row is retained", len(source_records) == expected_source_records, f"{len(source_records)} source records, expected {expected_source_records}", blocker=True)
    source_map: dict[str, set[str]] = {}
    for row in source_records:
        source_map.setdefault(str(row[1]), set()).add(str(row[6]))
    for filename, reference in (
        ("ledger.csv", "ledger.csv · row 2"),
        ("ledger.xlsx", "ledger.xlsx · sheet Ledger · row 2"),
        ("ledger.docx", "ledger.docx · sheet table 1 · row 2"),
        ("ledger.txt", "ledger.txt · row 2"),
        ("ledger.pdf", "ledger.pdf · row 2 · page 1"),
        ("copy/ledger-copy.csv", "copy/ledger-copy.csv · row 2"),
    ):
        qa.expect(f"{prefix}: source index has {filename}", reference in source_map.get(filename, set()), str(sorted(source_map.get(filename, set()))), blocker=True)

    # The Excel-like text input remains a literal string in the saved report.
    description = next((record.get("Description") for record in records if record.get("ID") == "101"), None)
    formula_cell = None
    for row in detail.iter_rows(min_row=5):
        if row[0].value == "101":
            formula_cell = row[2]
            break
    qa.expect(f"{prefix}: formula-like input stays inert", description == fixtures.FORMULA_LIKE_TEXT and formula_cell is not None and formula_cell.data_type != "f", f"value={description!r}, type={getattr(formula_cell, 'data_type', None)!r}", blocker=True)


def verify_brief(path: Path, qa: QA) -> None:
    from docx import Document

    document = Document(path)
    text = "\n".join(
        [paragraph.text for paragraph in document.paragraphs]
        + [cell.text for table in document.tables for row in table.rows for cell in row.cells]
    )
    for expected in ("12.60", "4.00", "001", "ledger.csv", "duplicate-identical", "duplicate-conflict", "file-unreadable"):
        qa.expect(f"Word brief contains {expected}", expected in text, "inspected with python-docx", blocker=expected in ("12.60", "4.00", "file-unreadable"))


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
        raise RuntimeError("no headless Playwright/Edge/Chrome browser is available")


def wait_idle(page) -> None:
    page.locator('[data-testid="report-scanning"]').wait_for(state="hidden", timeout=60_000)
    page.locator('[data-testid="report-stats"]').wait_for(state="visible", timeout=10_000)


def save_from_panel(page, workspace: Path, kind: str, name: str, qa: QA) -> Path:
    button = "report-save-xlsx" if kind == "xlsx" else "report-save-docx"
    expected_path = workspace / "Lite Reports" / name
    page.get_by_test_id(button).click()
    page.get_by_test_id("report-confirm").wait_for(state="visible", timeout=30_000)
    page.get_by_test_id("report-save-name").fill(name)
    qa.expect(f"{name}: no write before confirmation", not expected_path.exists())
    page.screenshot(path=str(SCREENSHOTS / f"confirm-{name}.png"), full_page=True)
    page.get_by_test_id("report-confirm-save").click()
    page.get_by_test_id(f"report-output-{name}").wait_for(state="visible", timeout=30_000)
    qa.expect(f"{name}: written after confirmation", expected_path.is_file())
    return expected_path


SCREENSHOTS = Path(tempfile.gettempdir()) / "lite-reports-ui-unset"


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
            state = app.state()
            workspace_id = str(workspace_info.get("id", ""))
            qa.expect("registered workspace is selected from local state", any(item.get("id") == workspace_id for item in state.get("workspaces", [])), str(workspace_info))
            token = app.browser_token()
            with sync_playwright() as playwright:
                browser = launch_browser(playwright)
                context = browser.new_context(viewport={"width": 1440, "height": 1050}, device_scale_factor=1)
                context.add_init_script("if (window.top === window) { localStorage.setItem('lile-lang', 'en'); localStorage.setItem('lile-theme', 'light'); }")
                page = context.new_page()
                page_errors: list[str] = []
                page.on("pageerror", lambda error: page_errors.append(str(error)))
                page.goto(f"{app.base_url}/#local={token}", wait_until="networkidle", timeout=30_000)
                page.get_by_test_id("app-shell").wait_for(state="visible", timeout=20_000) if page.get_by_test_id("app-shell").count() else page.locator(".app-shell").wait_for(state="visible", timeout=20_000)
                page.screenshot(path=str(output / "report-home.png"), full_page=True)
                page.get_by_test_id("open-report").click()
                page.get_by_test_id("report-panel").wait_for(state="visible", timeout=15_000)
                page.get_by_test_id("report-folder-select").select_option(workspace_id)
                page.get_by_test_id("report-scan").click()
                wait_idle(page)
                page.screenshot(path=str(output / "report-initial-review.png"), full_page=True)

                detected = int(page.get_by_test_id("report-count-detected").inner_text())
                read = int(page.get_by_test_id("report-count-read").inner_text())
                cited = int(page.get_by_test_id("report-count-cited").inner_text())
                failed = int(page.get_by_test_id("report-count-failed").inner_text())
                qa.expect("scan detects the seven fixture files", detected == 7, f"detected={detected}")
                qa.expect("six readable files are counted as read", read == 6, f"read={read}", blocker=True)
                qa.expect("all eleven parsed rows are cited", cited == 11, f"cited={cited}", blocker=True)
                qa.expect("unreadable fixture is counted as failed", failed == 1, f"failed={failed}", blocker=True)

                issue_text = page.get_by_test_id("report-issues").inner_text()
                for token_text in ('Identifier "001" appears 3 times', 'Identifier "003" appears 2 times', "different currencies", "broken.csv"):
                    qa.expect(f"review shows exception context: {token_text}", token_text.lower() in issue_text.lower(), issue_text[:600])
                qa.expect("valid XLSX row is imported", "ledger.xlsx contains no readable sheet" not in issue_text, issue_text[:600], blocker=True)
                qa.expect("text PDF is imported without a worker error", "GlobalWorkerOptions.workerSrc" not in issue_text, issue_text[:600], blocker=True)
                totals_text = page.get_by_test_id("report-totals").inner_text()
                qa.expect("review USD total is 12.60", "12.60" in totals_text and "USD" in totals_text, totals_text)
                qa.expect("review EUR total is 4.00", "4.00" in totals_text and "EUR" in totals_text, totals_text)
                qa.expect("review USD entry count is six", "6 figures" in totals_text, totals_text)
                qa.expect("conflict rows are excluded and duplicates shown", page.locator("[data-testid^='report-conflict-']").count() == 2 and page.locator("[data-testid^='report-duplicate-']").count() == 2, f"conflicts={page.locator('[data-testid^=\"report-conflict-\"]').count()} duplicates={page.locator('[data-testid^=\"report-duplicate-\"]').count()}")
                qa.expect("every source file is shown in coverage", all(page.get_by_test_id(f"report-coverage-{relative}").count() == 1 for relative in built_files), str(sorted(built_files)))
                broken_coverage = page.get_by_test_id("report-coverage-broken.csv").inner_text()
                qa.expect("unreadable file coverage says failed", "failed" in broken_coverage.lower(), broken_coverage, blocker=True)

                page.get_by_test_id("report-inspect-ledger.csv").click()
                rows_panel = page.get_by_test_id("report-rows")
                rows_panel.wait_for(state="visible")
                detail_text = rows_panel.inner_text()
                qa.expect("CSV detail retains exact row references", "ledger.csv · row 2" in detail_text and "ledger.csv · row 7" in detail_text, detail_text[:500])
                qa.expect("CSV detail shows duplicate and conflict statuses", "duplicate" in detail_text and "conflict" in detail_text, detail_text[:500])
                page.get_by_test_id("report-inspect-ledger.csv").click()
                qa.expect("all original fixture hashes unchanged after scan", file_hashes(workspace) == initial_hashes)

                # Save a named report task, reload the app, then repeat it. The
                # repeat must call a fresh scan through the UI.
                template_name = "QA mixed ledger"
                page.get_by_test_id("report-template-name").fill(template_name)
                page.get_by_test_id("report-template-instructions").fill("Use the current local files only")
                page.get_by_test_id("report-template-rules").fill("Keep currencies separate")
                page.get_by_test_id("report-template-save").click()
                template_item = page.get_by_test_id("report-template-list").locator("li").filter(has_text=template_name).first
                template_item.wait_for(state="visible", timeout=10_000)
                template_testid = template_item.get_attribute("data-testid") or ""
                template_id = template_testid.removeprefix("report-template-")
                qa.expect("template saved with stable id", bool(template_id and template_id != template_testid), template_testid)
                page.screenshot(path=str(output / "report-template-saved.png"), full_page=True)

                page.reload(wait_until="networkidle", timeout=30_000)
                page.locator(".app-shell").wait_for(state="visible", timeout=20_000)
                page.get_by_test_id("open-report").click()
                page.get_by_test_id("report-panel").wait_for(state="visible", timeout=15_000)
                page.get_by_test_id("report-folder-select").select_option(workspace_id)
                restored_template = page.get_by_test_id("report-template-list").locator("li").filter(has_text=template_name).first
                restored_template.wait_for(state="visible", timeout=10_000)
                page.get_by_test_id(f"report-template-repeat-{template_id}").click()
                wait_idle(page)
                template_totals = page.get_by_test_id("report-totals").inner_text()
                qa.expect("reloaded template triggers a fresh scan", "12.60" in template_totals and "USD" in template_totals, template_totals)
                qa.expect("template repeat cites current source rows", int(page.get_by_test_id("report-count-cited").inner_text()) == 11)
                page.screenshot(path=str(output / "report-template-repeat.png"), full_page=True)

                first_workbook = save_from_panel(page, workspace, "xlsx", "qa-first.xlsx", qa)
                if first_workbook.is_file():
                    verify_workbook(first_workbook, qa, "first workbook")
                first_hash = hashlib.sha256(first_workbook.read_bytes()).hexdigest() if first_workbook.is_file() else ""

                # Same name must be refused. Leave that confirmation open and
                # choose a fresh name; no overwrite or silent rename is allowed.
                page.get_by_test_id("report-save-xlsx").click()
                page.get_by_test_id("report-confirm").wait_for(state="visible", timeout=30_000)
                page.get_by_test_id("report-save-name").fill("qa-first.xlsx")
                page.get_by_test_id("report-confirm-save").click()
                page.get_by_test_id("report-error").wait_for(state="visible", timeout=20_000)
                error_text = page.get_by_test_id("report-error").inner_text()
                qa.expect("same-name collision is visible and rejected", "already exists" in error_text.lower(), error_text)
                qa.expect("collision leaves first workbook untouched", first_workbook.is_file() and hashlib.sha256(first_workbook.read_bytes()).hexdigest() == first_hash)
                page.get_by_test_id("report-save-name").fill("qa-fresh.xlsx")
                page.get_by_test_id("report-confirm-save").click()
                fresh_workbook = workspace / "Lite Reports" / "qa-fresh.xlsx"
                page.get_by_test_id("report-output-qa-fresh.xlsx").wait_for(state="visible", timeout=30_000)
                qa.expect("fresh collision name saves", fresh_workbook.is_file())
                if fresh_workbook.is_file():
                    verify_workbook(fresh_workbook, qa, "fresh-name workbook")

                brief = save_from_panel(page, workspace, "docx", "qa-brief.docx", qa)
                if brief.is_file():
                    verify_brief(brief, qa)
                qa.expect("original files preserved after workbook and brief saves", file_hashes(workspace).get("ledger.csv") == initial_hashes.get("ledger.csv") and all(file_hashes(workspace).get(name) == digest for name, digest in initial_hashes.items()))

                # Normal undo succeeds for the second workbook and brief.
                page.get_by_test_id("report-undo-qa-fresh.xlsx").click()
                page.get_by_test_id("report-output-qa-fresh.xlsx").wait_for(state="detached", timeout=20_000)
                qa.expect("normal workbook undo removes only its output", not fresh_workbook.exists())
                page.get_by_test_id("report-undo-qa-brief.docx").click()
                page.get_by_test_id("report-output-qa-brief.docx").wait_for(state="detached", timeout=20_000)
                qa.expect("normal brief undo removes only its output", not brief.exists())

                # Make a valid external OOXML edit to the first output. Undo
                # must refuse it and leave those external bytes untouched.
                if first_workbook.is_file():
                    from openpyxl import load_workbook
                    book = load_workbook(first_workbook)
                    book["Summary"]["G1"] = "external edit"
                    book.save(first_workbook)
                    modified_hash = hashlib.sha256(first_workbook.read_bytes()).hexdigest()
                    page.get_by_test_id("report-undo-qa-first.xlsx").click()
                    page.get_by_test_id("report-error").wait_for(state="visible", timeout=20_000)
                    qa.expect("undo refuses externally edited output", "changed" in page.get_by_test_id("report-error").inner_text().lower() or "modified" in page.get_by_test_id("report-error").inner_text().lower(), page.get_by_test_id("report-error").inner_text())
                    qa.expect("external edits are preserved", first_workbook.exists() and hashlib.sha256(first_workbook.read_bytes()).hexdigest() == modified_hash)

                # Repeat the UI scan after changing one existing input. It must
                # discard the old model and total the newly added row.
                changed_rows = fixtures.CANONICAL_ROWS + (("005", "1.00", "charge", "USD"),)
                fixtures.write_csv(workspace / "ledger.csv", changed_rows)
                changed_hashes = file_hashes(workspace)
                page.get_by_test_id("report-scan").click()
                wait_idle(page)
                page.screenshot(path=str(output / "report-changed-review.png"), full_page=True)
                changed_totals = page.get_by_test_id("report-totals").inner_text()
                qa.expect("repeat after input change totals USD 13.60", "13.60" in changed_totals and "USD" in changed_totals, changed_totals)
                qa.expect("repeat counts new row exactly once", "7 figures" in changed_totals, changed_totals)
                qa.expect("repeat cites new CSV row", int(page.get_by_test_id("report-count-cited").inner_text()) == 12)
                qa.expect("repeat preserves all rows and originals", all(file_hashes(workspace).get(name) == digest for name, digest in changed_hashes.items() if not name.startswith("Lite Reports/")))

                repeated_workbook = save_from_panel(page, workspace, "xlsx", "qa-repeat.xlsx", qa)
                if repeated_workbook.is_file():
                    verify_workbook(repeated_workbook, qa, "changed-input workbook", expected_usd=1360, expected_included={"001", "002", "004", "005", "101", "201", "301", "401"}, expected_source_records=12)
                    page.get_by_test_id("report-undo-qa-repeat.xlsx").click()
                    page.get_by_test_id("report-output-qa-repeat.xlsx").wait_for(state="detached", timeout=20_000)
                    qa.expect("changed-input output can be undone", not repeated_workbook.exists())

                page.screenshot(path=str(output / "report-final.png"), full_page=True)
                context.close()
                browser.close()
            qa.expect("no uncaught browser page errors", not page_errors, "; ".join(page_errors[:5]))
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
    global SCREENSHOTS
    SCREENSHOTS = output
    result = run(output)
    (output / "qa-result.json").write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding="utf-8")
    print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0 if result["result"] == "pass" else 1


SCREENSHOTS = Path(tempfile.gettempdir()) / "lite-reports-ui-unset"


if __name__ == "__main__":
    sys.exit(main())