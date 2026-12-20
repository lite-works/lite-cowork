"""Home and thread layout checks for the Lite Cowork shell.

The local weekly report panel is no longer part of core, so the shell must
offer no report shortcut on Home or inside a thread. The default action of
every composer keeps its circular up arrow and Enter sends the request.
The report service itself stays covered by the suite under tests/reports/.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import shutil
import sys
import tempfile
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests" / "reports"))

from app_harness import LocalApp

REPORT_LABELS = ("Local weekly report", "本地周报")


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
          const row = document.querySelector('[data-testid="task-entry-home"] .composer-card');
          const input = document.querySelector('[data-testid="task-entry-home"] textarea');
          const send = row?.querySelector('.send-button');
          if (!row || !input || !send) throw new Error('task entry controls are missing');
          const rowBox = row.getBoundingClientRect();
          const inputBox = input.getBoundingClientRect();
          const sendBox = send.getBoundingClientRect();
          const controls = ['textarea', '.workspace-select', '.attach-button', '.voice-button', '.send-button'];
          const boxes = controls.map(selector => row.querySelector(selector).getBoundingClientRect());
          return {
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
            rowWidth: rowBox.width,
            rowClientWidth: row.clientWidth,
            rowScrollWidth: row.scrollWidth,
            inputWidth: inputBox.width,
            sendWidth: sendBox.width,
            inputRatio: inputBox.width / rowBox.width,
            childrenFit: boxes.every(box => box.width > 0 && box.height > 0 &&
              box.left >= rowBox.left - 1 && box.right <= rowBox.right + 1 &&
              box.left >= -1 && box.right <= window.innerWidth + 1) && inputBox.bottom <= sendBox.top + 1,
            pageWidth: document.documentElement.scrollWidth,
            aiNudgeCount: document.querySelectorAll('.ai-nudge').length,
            homeHintsCount: document.querySelectorAll('[data-testid="task-entry-home-hints"]').length,
            showAiTaskCount: document.querySelectorAll('[data-testid="show-ai-task"]').length,
          };
        }"""
    )


def measure_action(page, selector: str) -> dict[str, object]:
    """Describe one action button: its rendered shape and its glyph."""
    return page.evaluate(
        """(selector) => {
          const button = document.querySelector(selector);
          if (!button) throw new Error('the action button is missing: ' + selector);
          const box = button.getBoundingClientRect();
          const icon = button.querySelector("svg")?.getBoundingClientRect();
          const cssRadius = getComputedStyle(button).borderTopLeftRadius;
          const radius = Number.parseFloat(cssRadius) * (cssRadius.endsWith('%') ? box.width / 100 : 1);
          const glyphs = Array.from(button.querySelectorAll('svg'))
            .map((node) => String(node.getAttribute('class') || ''));
          return {
            width: box.width,
            height: box.height,
            radius: radius,
            centered: !!icon && Math.abs(icon.left + icon.width/2 - box.left - box.width/2) <= 1 &&
              Math.abs(icon.top + icon.height/2 - box.top - box.height/2) <= 1,
            circular: Math.abs(radius * 2 - box.width) <= 1.5 && Math.abs(box.width - box.height) <= 1.5,
            upArrow: glyphs.some((value) => value.includes('arrow-up') && !value.includes('arrow-up-right')),
            square: glyphs.some((value) => value.includes('square')),
            stop: button.classList.contains('stop-button'),
            label: button.getAttribute('aria-label') || '',
          };
        }""",
        selector,
    )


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
    assert metrics["showAiTaskCount"] == 0, f"obsolete reveal button remains: {metrics}"


def check_default_action(action: dict[str, object], name: str) -> None:
    assert action["centered"], f"{name} glyph is not centered: {action}"
    assert action["circular"], f"{name} is not a circular button: {action}"
    assert action["upArrow"], f"{name} does not show the up arrow: {action}"
    assert not action["square"], f"{name} shows the stop square instead of the arrow: {action}"
    assert not action["stop"], f"{name} is the stop control: {action}"


def check_no_report_shortcut(shortcuts: dict[str, int], surface: str) -> None:
    remaining = {name: count for name, count in shortcuts.items() if count}
    assert not remaining, f"{surface} still offers the retired report panel: {remaining}"


def wait_for_terminal(app, task_id: str, timeout: float = 60.0) -> dict[str, object]:
    """Wait until the seeded task stops running, so the composer is idle."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for task in app.state().get("tasks", []):
            if str(task.get("id")) == task_id and str(task.get("status")) not in ("queued", "running"):
                return task
        time.sleep(0.5)
    raise AssertionError(f"the seeded task never reached a terminal state: {task_id}")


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

            # A finished thread gives the browser a real place to open. The
            # task fails without an AI service, so it needs no provider.
            seeded = app.call("tasks", {
                "workspace": workspace_id,
                "engine": "codex",
                "prompt": "Report removal guard thread",
            })
            seeded_id = str(seeded.get("id", ""))
            assert seeded_id, f"the guard thread did not start: {seeded}"
            wait_for_terminal(app, seeded_id)

            with sync_playwright() as playwright:
                browser = launch_browser(playwright)
                context = browser.new_context(viewport={"width": 1440, "height": 1050}, device_scale_factor=1)
                context.add_init_script(
                    "if (window.top === window) { localStorage.setItem('lile-lang', 'en'); localStorage.setItem('lile-theme', 'light'); }"
                )
                page = context.new_page()
                page_errors: list[str] = []
                page.on("pageerror", lambda error: page_errors.append(str(error)))
                submitted: list[dict[str, object]] = []

                def state_route(route):
                    """Report the app as ready so Enter reaches the composer."""
                    payload = app.state()
                    payload["ready"] = True
                    tasks = list(payload.get("tasks", []))
                    known = {str(item.get("id")) for item in tasks}
                    for item in submitted:
                        if str(item.get("id")) not in known:
                            tasks.append(item)
                            known.add(str(item.get("id")))
                    payload["tasks"] = tasks
                    route.fulfill(json=payload)

                def tasks_route(route):
                    body = route.request.post_data_json or {}
                    record = {
                        "id": str(uuid.uuid4()),
                        "workspace": body.get("workspace", ""),
                        "prompt": body.get("prompt", ""),
                        "engine": body.get("engine", ""),
                        "skill": body.get("skill", ""),
                        "status": "queued",
                        "created": "2026-12-18T12:00:00Z",
                        "changes": [],
                        "repeatOf": body.get("repeatOf", ""),
                    }
                    submitted.append(record)
                    route.fulfill(json=record)

                def events_route(route):
                    route.fulfill(status=200, headers={"Content-Type": "text/event-stream"}, body="")

                page.route("**/api/state*", state_route)
                page.route("**/api/tasks", tasks_route)
                page.route("**/api/tasks/*/events", events_route)

                page.goto(f"{app.base_url}/#local={token}", wait_until="networkidle", timeout=30_000)
                page.locator(".app-shell").wait_for(state="visible", timeout=20_000)
                home_input = page.get_by_test_id("task-entry-home").locator("textarea")
                home_input.wait_for(state="visible", timeout=10_000)
                page.get_by_role("heading", name="Start with a file").wait_for(state="visible", timeout=10_000)
                folder = page.get_by_test_id("task-entry-home").locator(".workspace-select")
                folder.select_option(workspace_id)

                page.get_by_test_id("open-native-file").wait_for(state="visible")
                page.get_by_test_id("new-native-draft").wait_for(state="visible")
                home_shortcuts = report_shortcuts(page)
                check_no_report_shortcut(home_shortcuts, "the Home view")
                home_entry_action = measure_action(page, '[data-testid="task-entry-home"] .send-button')
                check_default_action(home_entry_action, "the Home task entry action")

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
                check_no_report_shortcut(report_shortcuts(page), "the Home view in Chinese")

                page.set_viewport_size({"width": 1440, "height": 1050})
                page.wait_for_timeout(100)

                def check_keys(field, first_line):
                    before = len(submitted)
                    field.fill(first_line)
                    field.press("End")
                    field.press("Shift+Enter")
                    field.press_sequentially("Second line")
                    message = first_line + "\nSecond line"
                    assert field.input_value() == message
                    for guard in ({"isComposing": True}, {"keyCode": 229}, {"repeat": True}):
                        field.dispatch_event("keydown", {"key": "Enter", "code": "Enter", **guard})
                    page.wait_for_timeout(200)
                    assert len(submitted) == before and field.input_value() == message, "guarded Enter submitted or changed the draft"
                    with page.expect_request("**/api/tasks", timeout=10_000):
                        field.press("Enter")
                    page.locator(".thread-composer .stop-button").wait_for(state="visible")
                    stop = measure_action(page, ".thread-composer .stop-button")
                    assert stop["centered"] and stop["square"] and stop["stop"] and not stop["upArrow"], stop
                    assert len(submitted) == before + 1 and submitted[-1]["prompt"] == message, submitted

                home_action = measure_action(page, ".ai-task-reveal .composer-right .send-button")
                check_default_action(home_action, "the Home composer action")
                check_no_report_shortcut(report_shortcuts(page), "the Home composer")
                check_keys(home_input, "汇总账本")
                page.screenshot(path=str(args.output_dir / "home-submitted.png"), full_page=True)

                # The thread view keeps the same default action and offers no
                # report shortcut either.
                thread_row = page.locator('.app-shell > .sidebar .thread-row[title="Report removal guard thread"]')
                thread_row.wait_for(state="visible", timeout=10_000)
                thread_row.click()
                page.locator(".thread-view").wait_for(state="visible", timeout=10_000)
                thread_shortcuts = report_shortcuts(page)
                check_no_report_shortcut(thread_shortcuts, "the thread view")
                thread_action = measure_action(page, ".thread-composer .composer-right .send-button")
                check_default_action(thread_action, "the thread composer action")

                page.screenshot(path=str(args.output_dir / "thread-default-composer.png"), full_page=True)
                check_keys(page.locator(".thread-composer textarea"), "Composer Enter sends without a click")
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
                    "report_shortcuts": {
                        "home": home_shortcuts,
                        "thread": thread_shortcuts,
                    },
                    "home_entry_action": home_entry_action,
                    "home_action": home_action,
                    "thread_action": thread_action,
                    "entry_enter": "Home and thread keep multiline text during Shift+Enter, composition and key repeat. One Enter submitted one request and showed the stop square.",
                    "composer_enter": "Enter in the thread composer sent exactly one request with the typed prompt",
                    "sidebar": "the wide sidebar collapsed, stayed collapsed after reload and reopened through the menu",
                    "local_route": "the local weekly report panel is no longer part of core, so Home and the thread offer no report shortcut",
                    "screenshots": [
                        str(desktop_image),
                        str(args.output_dir / "home-submitted.png"),
                        str(narrow_image),
                        str(chinese_image),
                        str(args.output_dir / "thread-default-composer.png"),
                    ],
                }))
                context.close()
                browser.close()
    finally:
        shutil.rmtree(workspace, ignore_errors=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
