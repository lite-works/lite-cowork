from __future__ import annotations

import argparse
import json
from pathlib import Path
import shutil
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests" / "reports"))

from app_harness import LocalApp


def launch_browser(playwright):
    try:
        return playwright.chromium.launch(headless=True)
    except Exception:
        candidates = [
            shutil.which("msedge"),
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
            shutil.which("chrome"),
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        ]
        for candidate in candidates:
            if candidate and Path(candidate).is_file():
                try:
                    return playwright.chromium.launch(headless=True, executable_path=str(candidate))
                except Exception:
                    continue
        raise RuntimeError("no headless Playwright Chromium, Edge or Chrome is available")


def measure(page) -> dict[str, float | int | bool]:
    return page.evaluate(
        """() => {
          const row = document.querySelector('[data-testid="task-entry-home"] .task-entry-row');
          const input = document.querySelector('[data-testid="task-entry-home-input"]');
          const send = document.querySelector('[data-testid="show-ai-task"]');
          if (!row || !input || !send) throw new Error('task entry controls are missing');
          const rowBox = row.getBoundingClientRect();
          const inputBox = input.getBoundingClientRect();
          const sendBox = send.getBoundingClientRect();
          const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 0;
          return {
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
            rowWidth: rowBox.width,
            rowClientWidth: row.clientWidth,
            rowScrollWidth: row.scrollWidth,
            inputWidth: inputBox.width,
            sendWidth: sendBox.width,
            inputRatio: inputBox.width / rowBox.width,
            childrenFit: inputBox.width + sendBox.width + gap <= row.clientWidth + 2,
            pageWidth: document.documentElement.scrollWidth,
            aiNudgeCount: document.querySelectorAll('.ai-nudge').length,
            homeHintsCount: document.querySelectorAll('[data-testid="task-entry-home-hints"]').length,
            showAiTaskCount: document.querySelectorAll('[data-testid="show-ai-task"]').length,
          };
        }"""
    )


def check_metrics(metrics: dict[str, float | int | bool], narrow: bool) -> None:
    minimum_input = 120 if narrow else 400
    maximum_send = 150 if narrow else 100
    assert metrics["inputWidth"] >= minimum_input, f"input too narrow: {metrics}"
    assert metrics["sendWidth"] <= maximum_send, f"send button too wide: {metrics}"
    assert metrics["inputRatio"] >= (0.4 if narrow else 0.55), f"input does not fill its row: {metrics}"
    assert metrics["childrenFit"], f"row children overflow: {metrics}"
    assert metrics["rowScrollWidth"] <= metrics["rowClientWidth"] + 1, f"row has horizontal overflow: {metrics}"
    assert metrics["pageWidth"] <= metrics["viewportWidth"] + 1, f"page has horizontal overflow: {metrics}"
    assert metrics["aiNudgeCount"] == 0, f"redundant AI nudge remains: {metrics}"
    assert metrics["homeHintsCount"] == 0, f"raw home file hints remain: {metrics}"
    assert metrics["showAiTaskCount"] == 1, f"compatibility selector count changed: {metrics}"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=Path(tempfile.gettempdir()) / "lite-cowork-office-abcf-layout",
    )
    args = parser.parse_args()
    args.output_dir.mkdir(parents=True, exist_ok=True)
    workspace = Path(tempfile.mkdtemp(prefix="lite-task-entry-workspace-"))
    (workspace / "ledger.csv").write_text("id,amount\n001,1.00\n", encoding="utf-8")

    try:
        from playwright.sync_api import sync_playwright

        with LocalApp(rebuild=True) as app:
            registered = app.register_workspace(workspace)
            workspace_id = str(registered.get("id", ""))
            assert workspace_id, f"workspace did not register: {registered}"
            token = app.browser_token()

            with sync_playwright() as playwright:
                browser = launch_browser(playwright)
                context = browser.new_context(viewport={"width": 1440, "height": 1050}, device_scale_factor=1)
                context.add_init_script(
                    "if (window.top === window) { localStorage.setItem('lile-lang', 'en'); localStorage.setItem('lile-theme', 'light'); }"
                )
                page = context.new_page()
                page_errors: list[str] = []
                page.on("pageerror", lambda error: page_errors.append(str(error)))
                page.goto(f"{app.base_url}/#local={token}", wait_until="networkidle", timeout=30_000)
                page.locator(".app-shell").wait_for(state="visible", timeout=20_000)
                page.get_by_test_id("task-entry-home-input").wait_for(state="visible", timeout=10_000)
                folder = page.get_by_test_id("task-entry-home-folder")
                if folder.count():
                    folder.select_option(workspace_id)

                page.get_by_test_id("open-native-file").wait_for(state="visible")
                page.get_by_test_id("new-native-draft").wait_for(state="visible")
                page.get_by_test_id("open-report").wait_for(state="visible")

                desktop = measure(page)
                check_metrics(desktop, narrow=False)
                desktop_image = args.output_dir / "report-home-1440x1050.png"
                page.screenshot(path=str(desktop_image), full_page=True)

                page.set_viewport_size({"width": 390, "height": 844})
                page.wait_for_timeout(100)
                narrow = measure(page)
                check_metrics(narrow, narrow=True)
                narrow_image = args.output_dir / "report-home-390x844.png"
                page.screenshot(path=str(narrow_image), full_page=True)

                shade = page.locator("button.mobile-shade")
                if shade.count() and shade.is_visible():
                    shade.click()
                page.get_by_test_id("open-settings").click()
                page.get_by_test_id("settings-section-general").click()
                page.get_by_test_id("language-zh").click()
                page.locator(".modal-card .modal-head button").click()
                page.get_by_role("heading", name="从一个文件开始").wait_for(timeout=5_000)
                chinese_narrow = measure(page)
                check_metrics(chinese_narrow, narrow=True)
                chinese_image = args.output_dir / "report-home-390x844-zh.png"
                page.screenshot(path=str(chinese_image), full_page=True)

                page.get_by_test_id("task-entry-home-input").fill("Summarize the ledger")
                page.get_by_test_id("show-ai-task").click()
                page.locator(".ai-task-reveal").wait_for(state="visible", timeout=5_000)
                assert page.locator(".ai-task-reveal").count() == 1

                back = page.locator(".home-ai-heading button")
                assert back.count() == 1, "the AI Back control is missing"
                back.focus()
                assert page.evaluate(
                    "() => document.activeElement === document.querySelector('.home-ai-heading button')"
                ), "the AI Back control did not take focus"
                page.keyboard.press("Enter")
                page.locator(".ai-task-reveal").wait_for(state="detached", timeout=5_000)
                page.get_by_test_id("task-entry-home-input").wait_for(state="visible", timeout=5_000)
                assert page.get_by_test_id("task-entry-home-input").input_value() == "Summarize the ledger", (
                    "AI Back dropped the prompt"
                )
                page.get_by_test_id("show-ai-task").click()
                page.locator(".ai-task-reveal").wait_for(state="visible", timeout=5_000)

                page.get_by_test_id("open-report").click()
                page.get_by_test_id("report-panel").wait_for(state="visible", timeout=10_000)
                assert not page_errors, "browser page errors: " + " | ".join(page_errors)

                sidebar_context = browser.new_context(viewport={"width": 1440, "height": 1050}, device_scale_factor=1)
                sidebar_context.add_init_script(
                    "if (window.top === window) { localStorage.setItem('lile-lang', 'en'); localStorage.setItem('lile-theme', 'light'); }"
                )
                sidebar_page = sidebar_context.new_page()
                sidebar_token = app.browser_token()
                sidebar_page.goto(f"{app.base_url}/#local={sidebar_token}", wait_until="networkidle", timeout=30_000)
                sidebar_page.locator(".app-shell").wait_for(state="visible", timeout=20_000)
                sidebar = sidebar_page.locator(".app-shell > .sidebar")
                sidebar.wait_for(state="visible", timeout=20_000)
                assert "sidebar-docked" in (sidebar.get_attribute("class") or ""), (
                    "the wide sidebar did not start docked"
                )
                sidebar_page.locator(".app-shell > .sidebar .sidebar-head button").click()
                sidebar_page.wait_for_function(
                    "() => !document.querySelector('.app-shell > .sidebar').classList.contains('sidebar-docked')",
                    timeout=10_000,
                )
                assert sidebar_page.evaluate("() => localStorage.getItem('lile.sidebar')") == "closed", (
                    "collapsing the sidebar did not persist the collapsed state"
                )
                sidebar_page.reload(wait_until="networkidle", timeout=30_000)
                sidebar_page.locator(".app-shell > .sidebar").wait_for(state="attached", timeout=20_000)
                collapsed_class = sidebar_page.locator(".app-shell > .sidebar").get_attribute("class") or ""
                assert "sidebar-docked" not in collapsed_class, "the collapsed sidebar reopened on reload"
                assert not sidebar_page.locator(".app-shell > .sidebar").is_visible(), (
                    "the collapsed sidebar stayed visible after reload"
                )
                sidebar_page.get_by_test_id("menu").wait_for(state="visible", timeout=10_000)
                sidebar_page.get_by_test_id("menu").click()
                sidebar_page.wait_for_function(
                    "() => document.querySelector('.app-shell > .sidebar').classList.contains('sidebar-docked')",
                    timeout=10_000,
                )
                assert sidebar_page.evaluate("() => localStorage.getItem('lile.sidebar')") == "open", (
                    "reopening the sidebar did not persist the open state"
                )
                sidebar_context.close()

                print(json.dumps({
                    "result": "PASS",
                    "desktop": desktop,
                    "narrow": narrow,
                    "chinese_narrow": chinese_narrow,
                    "ai_route": "Send to AI opened the existing composer without submitting a model request",
                    "ai_back": "keyboard activation of Back collapsed the composer, kept the prompt and the composer reopened from the task entry",
                    "sidebar": "the wide sidebar collapsed, stayed collapsed after reload and reopened through the menu",
                    "local_route": "Local weekly report opened the report panel independently",
                    "screenshots": [str(desktop_image), str(narrow_image), str(chinese_image)],
                }, ensure_ascii=False))
                context.close()
                browser.close()
    finally:
        shutil.rmtree(workspace, ignore_errors=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
