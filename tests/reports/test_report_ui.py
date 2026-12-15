"""Headless integrated check of the report flow in the real application.

The browser drives the app that the harness started, on loopback, with the
app's own bootstrap token. No AI service, no paid dependency and no visible
window is used.

The report controls do not exist in the merged application yet, so the
report steps are reported as pending until the UI owner publishes stable
data-testid selectors. The steps that already work, the shell and the
registered workspace, are checked for real today.

Usage:
    python -B tests/reports/test_report_ui.py [--output-dir DIR]

Exit codes: 0 pass, 1 fail, 2 not ready.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
from pathlib import Path
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import ledger_fixtures as fixtures  # noqa: E402
import ledger_oracle as oracle  # noqa: E402
from app_harness import LocalApp  # noqa: E402

# The report controls the UI owner has to publish. A step without its
# control is pending, never a pass and never a failure.
REPORT_STEPS: tuple[tuple[str, str], ...] = (
    ("open the report action", "[data-testid='report-action']"),
    ("run the local scan", "[data-testid='report-scan']"),
    ("show the summary totals", "[data-testid='report-summary']"),
    ("show the issues", "[data-testid='report-issues']"),
    ("save the reviewed workbook", "[data-testid='report-save']"),
    ("undo the saved workbook", "[data-testid='report-undo']"),
)


def launch_browser(playwright) -> object:
    """Start a headless browser, the same way tests/desktop.py does.

    Playwright can ship without its headless shell, so a local Edge or
    Chrome build is used when the bundled browser cannot start.
    """
    try:
        return playwright.chromium.launch(headless=True)
    except Exception:
        candidates: list[Path] = []
        # A Playwright install can carry a newer browser build than the
        # package expects, so any local build is tried before the system
        # browsers.
        root = Path(os.environ.get("LOCALAPPDATA", "")) / "ms-playwright"
        if root.is_dir():
            for pattern in ("chromium-*/chrome-win64/chrome.exe", "chromium_headless_shell-*/chrome-headless-shell-win64/chrome-headless-shell.exe"):
                candidates.extend(sorted(root.glob(pattern), reverse=True))
        for path in (
            shutil.which("msedge"),
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
            shutil.which("chrome"),
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        ):
            if path:
                candidates.append(Path(path))
        for executable in candidates:
            if executable.is_file():
                try:
                    return playwright.chromium.launch(headless=True, executable_path=str(executable))
                except Exception:
                    continue
        raise RuntimeError("no headless browser is available for the report UI check")


def run(workspace: Path, output: Path) -> dict[str, object]:
    """Open the app in a headless browser and run every step."""

    from playwright.sync_api import sync_playwright

    fixtures.build_fixtures(workspace)
    gates: list[dict[str, str]] = []
    errors: list[str] = []

    with LocalApp() as app:
        app.register_workspace(workspace)
        token = app.browser_token()
        with sync_playwright() as playwright:
            browser = launch_browser(playwright)
            context = browser.new_context(viewport={"width": 1440, "height": 1000})
            page = context.new_page()
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.goto(f"{app.base_url}/#local={token}", wait_until="networkidle", timeout=30_000)
            page.reload(wait_until="networkidle", timeout=30_000)
            page.screenshot(path=str(output / "report-ui-home.png"), full_page=True)

            try:
                page.locator(".app-shell").first.wait_for(state="visible", timeout=15_000)
                gates.append({"gate": "app-shell", "status": "pass", "detail": "the local shell loads in a headless browser"})
            except Exception as error:  # noqa: BLE001 - the gate reports the reason
                gates.append({"gate": "app-shell", "status": "fail", "detail": str(error)[:200]})

            # The merged home is a file-first screen and does not list the
            # registered workspaces, so the registration is confirmed through
            # the API and the task view binding waits for the report UI.
            listed = [entry for entry in app.state().get("workspaces", []) if entry.get("name") == workspace.name]
            if listed:
                gates.append({"gate": "registered-workspace", "status": "pass", "detail": f"the workspace {workspace.name} is registered"})
            else:
                gates.append({"gate": "registered-workspace", "status": "fail", "detail": f"the workspace {workspace.name} is not registered"})
            review = oracle.review_rows(fixtures.build_fixtures(workspace / "oracle").canonical_rows())
            usd = next((total for total in review.totals if total["currency"] == "USD"), None)
            expectations = {
                "show the summary totals": f"{usd['amountCents'] / 100:.2f}" if usd else None,
                "show the issues": "duplicate-identical",
            }
            for name, selector in REPORT_STEPS:
                try:
                    control = page.locator(selector).first
                    control.wait_for(state="visible", timeout=4_000)
                except Exception:
                    gates.append({"gate": name, "status": "pending", "detail": f"the control {selector} is not in the merged UI yet"})
                    continue
                expected = expectations.get(name)
                if expected is None:
                    gates.append({"gate": name, "status": "pass", "detail": f"the control {selector} is there"})
                    continue
                text = control.inner_text()
                if expected in text:
                    gates.append({"gate": name, "status": "pass", "detail": f"the panel shows {expected}"})
                else:
                    gates.append({"gate": name, "status": "fail", "detail": f"the panel does not show {expected}: {text[:120]}"})
            context.close()
            browser.close()

    if errors:
        gates.append({"gate": "page-errors", "status": "fail", "detail": "; ".join(errors[:3])[:300]})
    else:
        gates.append({"gate": "page-errors", "status": "pass", "detail": "no uncaught page error"})
    failed = any(gate["status"] == "fail" for gate in gates)
    pending = any(gate["status"] == "pending" for gate in gates)
    return {
        "result": "fail" if failed else ("pending" if pending else "pass"),
        "gates": gates,
        "screenshots": str(output),
        "pending": [item["rule"] for item in oracle.PENDING_EXPECTATIONS],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, help="keep the screenshots and the summary here")
    arguments = parser.parse_args()
    output = arguments.output_dir or Path(tempfile.mkdtemp(prefix="lite-reports-ui-"))
    output.mkdir(parents=True, exist_ok=True)
    summary = run(output / "workspace", output)
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    if summary["result"] == "fail":
        return 1
    if summary["result"] == "pending":
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
