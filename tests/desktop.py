#!/usr/bin/env python3
"""Run a disposable headless desktop-browser regression against Lile.

Requires Go, Python Playwright, Chromium installed for Playwright, and the
fixture generator's Python dependencies. The test builds the current embedded
web/dist unless --exe supplies an already built binary. All app data, workspaces,
browser state, server logs, and screenshots are isolated in temporary/output dirs.

Example: python tests/desktop.py --output-dir %TEMP%/lile-desktop-qa
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from typing import Callable
import urllib.error
import urllib.request

from playwright.sync_api import BrowserContext, Page, TimeoutError as PlaywrightTimeoutError, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
FIXTURE_GENERATOR = ROOT / "tests" / "fixtures" / "generate_previews.py"


def reserve_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def api_json(base_url: str, path: str, token: str, payload: object | None = None) -> object:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    request = urllib.request.Request(
        base_url + path,
        data=data,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST" if payload is not None else "GET",
    )
    try:
        with urllib.request.urlopen(request, timeout=8) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", "replace")
        raise RuntimeError(f"{path} returned HTTP {error.code}: {detail}") from error


def wait_server(base_url: str, process: subprocess.Popen[bytes], log_path: Path) -> None:
    deadline = time.monotonic() + 20
    last_error = "server has not responded"
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"Lile server exited with code {process.returncode}; see {log_path}")
        try:
            with urllib.request.urlopen(base_url, timeout=1) as response:
                if response.status == 200:
                    return
        except Exception as error:  # startup race until the server starts listening
            last_error = str(error)
        time.sleep(0.15)
    raise RuntimeError(f"Lile server did not start: {last_error}; see {log_path}")


def build_binary(destination: Path) -> None:
    command = ["go", "build", "-o", str(destination), "./cmd/lile"]
    subprocess.run(command, cwd=ROOT, check=True)


def assert_visible(page: Page, selector: str, label: str) -> None:
    try:
        page.locator(selector).first.wait_for(state="visible", timeout=10_000)
    except PlaywrightTimeoutError as error:
        raise AssertionError(f"{label} did not become visible") from error


def close_sidebar(page: Page) -> None:
    shade = page.locator("button.mobile-shade")
    if shade.count() and shade.is_visible():
        shade.click()
        shade.wait_for(state="hidden", timeout=5_000)


def open_settings(page: Page) -> None:
    """Open workspace settings, opening the narrow menu first when needed."""
    trigger = page.get_by_test_id("open-settings")
    if not trigger.is_visible():
        menu = page.get_by_test_id("menu")
        if menu.count() and menu.is_visible():
            menu.click()
            trigger.wait_for(state="visible", timeout=10_000)
    trigger.click()


def ensure_english_home(page: Page) -> None:
    """Switch the UI to English using the stable sidebar new-task label."""
    label = page.locator(".new-task-button")
    if not label.is_visible():
        page.get_by_test_id("menu").click()
    label.wait_for(state="visible", timeout=15_000)
    if "New task" in label.inner_text():
        return
    open_settings(page)
    page.get_by_test_id("language-en").click()
    page.locator(".modal-card .modal-head button").click()
    label.wait_for(state="visible", timeout=10_000)


def task_composer_input(page: Page):
    """Select the task composer, excluding the independent voice-dictation draft."""
    locator = page.locator(".task-home .composer-dock textarea[data-voice-draft][rows=\"2\"]")
    count = locator.count()
    assert count == 1, f"expected one task composer textarea, found {count}"
    return locator

def check_task_first_regressions(page: Page, output: Path) -> dict[str, object]:
    """Cover the task-first regressions: cold composer, search Escape, memory return."""
    results: dict[str, object] = {}
    io_calls: list[str] = []
    page.on("request", lambda request: io_calls.append(request.url) if "/api/native-tools" in request.url else None)

    # Cold start: the composer is present and editable without any reveal step.
    page.reload(wait_until="networkidle", timeout=30_000)
    io_calls.clear()
    task_home = page.locator(".task-home")
    task_home.wait_for(state="visible", timeout=15_000)
    composer_input = task_composer_input(page)
    composer_input.wait_for(state="visible", timeout=15_000)
    # The lazy IO capability stays dormant until the composer is engaged.
    assert not io_calls, f"the native-tools capability was requested before engagement: {io_calls}"
    composer_input.click()
    deadline = time.monotonic() + 10
    while not io_calls and time.monotonic() < deadline:
        page.wait_for_timeout(200)
    assert io_calls, "the native-tools capability was not requested after the composer was engaged"
    composer_input.fill("cold start probe")
    assert composer_input.input_value() == "cold start probe", "the cold composer did not accept input"
    original_size = page.viewport_size
    for width, height in [(640, 420), (390, 500), (1366, 768)]:
        page.set_viewport_size({"width": width, "height": height})
        page.evaluate("() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))")
        assert composer_input.input_value() == "cold start probe"
        for selector in ("textarea", ".attach-button", ".voice-button", ".send-button"):
            control = task_composer_input(page) if selector == "textarea" else page.locator(".composer-dock").locator(selector)
            assert control.evaluate("""el => {
                const r = el.getBoundingClientRect()
                return r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 &&
                    r.right <= innerWidth && r.bottom <= innerHeight &&
                    el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
            }"""), f"{selector} clipped or blocked at {width}x{height}"
        page.screenshot(path=str(output / f"composer-{width}x{height}.png"))
    if original_size:
        page.set_viewport_size(original_size)
    composer_input.fill("")
    page.screenshot(path=str(output / "task-home-cold-composer.png"), full_page=True)
    results["cold_composer"] = "the composer is visible and editable on a cold task-first home"
    results["lazy_native_tools"] = "the native-tools capability loads only after the composer is engaged"

    # Search opens with the shortcut and closes with Escape.
    page.locator(".task-home h1").click()
    page.keyboard.press("Control+/")
    search_modal = page.locator(".search-modal")
    search_modal.wait_for(state="visible", timeout=10_000)
    page.screenshot(path=str(output / "task-home-search-open.png"), full_page=True)
    page.keyboard.press("Escape")
    search_modal.wait_for(state="hidden", timeout=10_000)
    results["search_escape"] = "the search modal closed on Escape"
    return results


def run_ui(base_url: str, ephemeral_token: str, local_bearer: str, fixtures: Path, output: Path) -> dict[str, object]:
    console_errors: list[str] = []
    http_errors: list[dict[str, object]] = []
    results: dict[str, object] = {"themes": {}, "previews": {}}

    def capture_preview(name: str, filename: str, verify: Callable[[], dict[str, object]]) -> None:
        """Run one preview check, save its screen, then continue after a failure."""
        try:
            details = verify()
            results["previews"][name] = {"status": "passed", **details}
        except Exception as error:
            results["previews"][name] = {"status": "failed", "error": f"{type(error).__name__}: {error}"}
        finally:
            page.screenshot(path=str(output / filename), full_page=True)
        if any(message.startswith("pageerror:") for message in console_errors):
            raise AssertionError(f"{name} runtime error: " + " | ".join(console_errors))

    with sync_playwright() as playwright:
        candidates = [
            shutil.which("msedge"),
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
            shutil.which("chrome"),
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        ]
        executable = next((Path(path) for path in candidates if path and Path(path).is_file()), None)
        try:
            browser = playwright.chromium.launch(headless=True)
            results["browser"] = "Playwright Chromium"
        except Exception:
            if executable is None:
                raise RuntimeError("Playwright Chromium is not installed and no local Edge/Chrome executable was found")
            browser = playwright.chromium.launch(headless=True, executable_path=str(executable))
            results["browser"] = str(executable)
        context: BrowserContext = browser.new_context(viewport={"width": 1440, "height": 1000}, device_scale_factor=1)
        context.add_init_script("if (window.top === window) { localStorage.setItem('lile-lang', 'en'); localStorage.setItem('lile-theme', 'light'); }")
        page = context.new_page()
        page.on("pageerror", lambda error: console_errors.append(f"pageerror: {getattr(error, 'stack', str(error))}"))
        page.on("console", lambda message: console_errors.append(f"console.error: {message.text} at {message.location}") if message.type == "error" else None)
        page.on("response", lambda response: http_errors.append({"status": response.status, "url": response.url}) if response.status >= 400 else None)
        page.goto(f"{base_url}/#local={ephemeral_token}", wait_until="networkidle", timeout=20_000)
        assert_visible(page, ".app-shell", "desktop home")
        # Task-first home: the composer is visible immediately, with no reveal
        # step, and the direct file actions stay on the home surface.
        task_home = page.locator(".task-home")
        task_home.wait_for(state="visible", timeout=15_000)
        ensure_english_home(page)
        task_composer_input(page).wait_for(state="visible", timeout=15_000)
        assert page.get_by_test_id("show-ai-task").count() == 0, "the composer must not sit behind a reveal button"
        assert page.locator(".ai-task-reveal").count() == 0, "the obsolete reveal container must be gone"
        assert page.get_by_test_id("open-native-file").count() == 1
        assert page.get_by_test_id("new-native-draft").count() == 1
        sidebar = page.locator(".app-shell > .sidebar")
        assert sidebar.is_visible(), "the desktop sidebar must stay visible"
        sidebar_width = sidebar.bounding_box()["width"]
        assert sidebar_width <= 320, f"the desktop menu must stay narrow, got {sidebar_width}px"
        assert page.get_by_test_id("recent-files").count() == 0, "empty recent-files section should be hidden"
        assert page.get_by_test_id("sales-report-action").count() == 0
        page.screenshot(path=str(output / "home-empty-light-en-large.png"), full_page=True)
        page.set_viewport_size({"width": 390, "height": 844})
        page.screenshot(path=str(output / "home-empty-light-en-small.png"), full_page=True)
        close_sidebar(page)
        open_settings(page)
        page.get_by_test_id("language-zh").click()
        page.locator(".modal-card .modal-head button").click()
        page.locator(".task-home h1").wait_for(timeout=5_000)
        page.screenshot(path=str(output / "home-empty-light-zh-small.png"), full_page=True)
        page.set_viewport_size({"width": 1440, "height": 1000})
        page.screenshot(path=str(output / "home-empty-light-zh-large.png"), full_page=True)
        close_sidebar(page)
        open_settings(page)
        page.get_by_test_id("language-en").click()
        page.locator(".modal-card .modal-head button").click()
        results["home"] = "task-first home shows the composer immediately with Open file and New document actions; empty recents are hidden; English and Chinese at desktop and mobile sizes"

        # The home was captured with no workspace. Add a disposable fixture only
        # for the independent preview checks below.
        fixture_workspace = api_json(base_url, "/api/workspaces", local_bearer, {"path": str(fixtures)})
        if not fixture_workspace.get("id"):
            raise AssertionError("fixture workspace registration returned no workspace id")
        page.reload(wait_until="networkidle")

        # Exercise the settings surface and verify the theme controls update CSS.
        close_sidebar(page)
        open_settings(page)
        page.get_by_role("heading", name="Workspace settings").wait_for()
        page.get_by_test_id("engine-claude").wait_for()
        page.get_by_test_id("manage-skills").wait_for()
        page.get_by_test_id("manage-memory").wait_for()
        page.get_by_role("button", name="Dark").click()
        dark_background = page.locator(".app-shell").evaluate("el => getComputedStyle(el).getPropertyValue('--bg').trim()")
        page.screenshot(path=str(output / "settings-dark.png"), full_page=True)
        page.locator(".modal-card .modal-head button").click()
        page.screenshot(path=str(output / "home-empty-dark-en-large.png"), full_page=True)
        close_sidebar(page)
        open_settings(page)
        page.get_by_role("button", name="Light").click()
        light_background = page.locator(".app-shell").evaluate("el => getComputedStyle(el).getPropertyValue('--bg').trim()")
        results["themes"] = {"dark": dark_background, "light": light_background}
        assert dark_background and light_background and dark_background != light_background, (
            f"theme controls did not change --bg (dark={dark_background!r}, light={light_background!r})"
        )
        page.get_by_test_id("manage-memory").click()
        assert_visible(page, ".brain-panel", "Second Brain entry from settings")
        page.screenshot(path=str(output / "settings-memory.png"), full_page=True)
        page.locator(".brain-back").click()
        # Memory returns to the settings modal it was opened from.
        page.get_by_role("heading", name="Workspace settings").wait_for(timeout=10_000)
        results["memory_return"] = "Second Brain returned to the settings modal that opened it"
        page.locator(".modal-card .modal-head button").click()

        # Engine choice now lives in settings; verify it updates there without
        # submitting a task or invoking an engine.
        close_sidebar(page)
        open_settings(page)
        codex = page.get_by_test_id("engine-codex")
        codex.wait_for(state="visible")
        page.screenshot(path=str(output / "settings-engine.png"), full_page=True)
        codex.click()
        assert codex.get_attribute("aria-pressed") == "true"
        results["engine_picker"] = "Claude Code and Codex options visible in settings; Codex selection updated"
        page.locator(".modal-card .modal-head button").click()

        # Open the skills manager and confirm the embedded built-ins are visible.
        close_sidebar(page)
        open_settings(page)
        page.get_by_test_id("manage-skills").click()
        page.get_by_role("heading", name="Skills").wait_for()
        skill_names = page.locator(".skill-info b").all_text_contents()
        assert skill_names, "skills manager opened without any built-in skills"
        page.screenshot(path=str(output / "skills.png"), full_page=True)
        results["skills"] = skill_names
        page.locator(".modal-card .modal-head button").click()
        # Skills, like Memory, returns to its originating settings dialog.
        settings = page.get_by_role("dialog", name="Workspace settings")
        settings.wait_for(state="visible")
        settings.locator(".modal-head button").click()
        settings.wait_for(state="hidden")

        # Browse the four generated formats through the actual artifact drawer.
        page.set_viewport_size({"width": 390, "height": 844})
        page.get_by_test_id("menu").click()
        page.get_by_test_id("open-documents").click()
        shade = page.locator("button.mobile-shade")
        if shade.count() and shade.is_visible():
            shade.click()
        page.set_viewport_size({"width": 1440, "height": 1000})
        page.get_by_role("button", name="sales.csv", exact=True).wait_for()

        def check_csv() -> dict[str, object]:
            page.get_by_role("button", name="sales.csv", exact=True).first.click()
            assert_visible(page, ".csv-table td", "CSV table")
            content = page.locator(".csv-table").inner_text()
            assert "A01" in content and "B02" in content and "30" not in content, content
            return {"text": content}

        def check_docx() -> dict[str, object]:
            page.get_by_role("button", name="sample.docx", exact=True).first.click()
            frame = page.frame_locator('iframe[title="Document preview"]')
            frame.locator("body").wait_for(state="visible", timeout=15_000)
            content = frame.locator("body").inner_text()
            assert "Lile Preview" in content and "Total" in content and "30" in content, content
            images = frame.locator("img").evaluate_all("nodes => nodes.map(img => ({width: img.naturalWidth, height: img.naturalHeight}))")
            assert images and all(image["width"] > 0 and image["height"] > 0 for image in images), (
                f"DOCX image(s) did not load: {images}"
            )
            return {"text": content[:600], "images": images}

        def check_pptx() -> dict[str, object]:
            page.get_by_role("button", name="sample.pptx", exact=True).first.click()
            frame = page.frame_locator('iframe[title="Presentation preview"]')
            frame.locator("body").wait_for(state="visible", timeout=15_000)
            content = frame.locator("body").inner_text()
            slides = frame.locator(".pptx-preview-slide-wrapper")
            assert slides.count() == 2, f"expected two PPTX slides, found {slides.count()}"
            first_text = slides.nth(0).inner_text()
            second_text = slides.nth(1).inner_text()
            assert "Lile Preview" in first_text and "Total" in first_text and "30" in first_text, first_text
            assert "Lile Preview" in second_text and "Details" in second_text and "Total: 30" in second_text, second_text
            images = [
                slide.locator("img").evaluate_all("nodes => nodes.map(img => ({width: img.naturalWidth, height: img.naturalHeight}))")
                for slide in (slides.nth(0), slides.nth(1))
            ]
            assert all(rows and all(image["width"] > 0 and image["height"] > 0 for image in rows) for rows in images), (
                f"PPTX slide image(s) did not load: {images}"
            )
            geometry = frame.locator("body").evaluate(
                "body => { const width = document.documentElement.clientWidth; "
                "const elements = [...body.querySelectorAll('*')].map(el => { const r = el.getBoundingClientRect(); "
                "return {tag:el.tagName, className:typeof el.className === 'string' ? el.className : '', left:r.left,right:r.right,width:r.width}; }) "
                " .filter(x => x.width > 0 && (x.left < -1 || x.right > width + 1)) "
                " .sort((a,b) => b.width-a.width).slice(0,8); "
                "return {viewport:width, bodyClientWidth:body.clientWidth, bodyScrollWidth:body.scrollWidth, elements}; }"
            )
            assert geometry["bodyScrollWidth"] <= geometry["viewport"] + 1 and not geometry["elements"], (
                f"PPTX slide content is clipped horizontally: {geometry}"
            )
            return {"slides": [first_text[:400], second_text[:400]], "images": images, "layout": geometry}

        def check_pdf() -> dict[str, object]:
            page.get_by_role("button", name="sample.pdf", exact=True).first.click()
            page.locator(".pdf-toolbar").get_by_text("1 / 2", exact=True).wait_for(timeout=15_000)
            canvas = page.locator(".pdf-page canvas")
            canvas.wait_for(state="visible")
            info = canvas.evaluate("el => ({width: el.width, height: el.height, pixels: el.toDataURL().length})")
            assert info["width"] > 0 and info["height"] > 0 and info["pixels"] > 500, info
            return {"page_count": "1 / 2", "canvas": info}

        capture_preview("sales.csv", "preview-csv.png", check_csv)
        capture_preview("sample.docx", "preview-docx.png", check_docx)
        capture_preview("sample.pptx", "preview-pptx.png", check_pptx)
        capture_preview("sample.pdf", "preview-pdf.png", check_pdf)

        # Capture the final home in light mode and fail on browser runtime errors.
        page.get_by_role("button", name="Close preview", exact=True).first.click()
        close_sidebar(page)
        open_settings(page)
        page.get_by_role("button", name="Light").click()
        page.locator(".modal-card .modal-head button").click()
        page.screenshot(path=str(output / "home-final-light.png"), full_page=True)

        # Task-first regressions run last so the flow above stays untouched.
        results["task_first_regressions"] = check_task_first_regressions(page, output)
        results["console_errors"] = console_errors
        results["http_errors"] = http_errors
        preview_failures = [f"{name}: {result['error']}" for name, result in results["previews"].items() if result["status"] != "passed"]
        if console_errors:
            preview_failures.append("browser console/runtime errors: " + " | ".join(console_errors))
        if http_errors:
            preview_failures.append("HTTP errors: " + json.dumps(http_errors))
        results["failures"] = preview_failures
        context.close()
        browser.close()
    return results


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, help="use an existing Lile binary instead of building from current web/dist")
    parser.add_argument("--output-dir", required=True, type=Path, help="directory for screenshots and qa-result.json")
    args = parser.parse_args()
    output = args.output_dir.resolve()
    output.mkdir(parents=True, exist_ok=True)
    if not (ROOT / "web" / "dist" / "index.html").is_file():
        parser.error("web/dist must exist before running the embedded UI regression")
    if shutil.which("go") is None and args.exe is None:
        parser.error("Go is required to build the embedded server; supply --exe to use an existing binary")

    report: dict[str, object] = {"result": "failed", "scope": "synthetic fixtures; disposable local data; no keys"}
    try:
        with tempfile.TemporaryDirectory(prefix="lile-desktop-qa-") as temporary:
            temp = Path(temporary)
            binary = args.exe.resolve() if args.exe else temp / "lile-desktop-qa.exe"
            if args.exe:
                if not binary.is_file():
                    parser.error(f"binary does not exist: {binary}")
            else:
                build_binary(binary)

            fixtures = temp / "desktop-fixtures"
            subprocess.run([sys.executable, str(FIXTURE_GENERATOR), "--output-dir", str(fixtures)], cwd=ROOT, check=True)
            data_dir = temp / "app-data"
            port = reserve_port()
            base_url = f"http://127.0.0.1:{port}"
            log_path = output / "lile-server.log"
            with log_path.open("wb") as log:
                env = os.environ.copy()
                env["LILE_DATA_DIR"] = str(data_dir)
                process = subprocess.Popen(
                    [str(binary), "serve", "--port", str(port)],
                    cwd=ROOT,
                    env=env,
                    stdin=subprocess.DEVNULL,
                    stdout=log,
                    stderr=subprocess.STDOUT,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
                try:
                    wait_server(base_url, process, log_path)
                    token_path = data_dir / "local.token"
                    deadline = time.monotonic() + 5
                    while not token_path.is_file() and time.monotonic() < deadline:
                        time.sleep(0.05)
                    token = token_path.read_text(encoding="utf-8").strip()
                    if not token:
                        raise RuntimeError("local bearer token was not created")
                    state = api_json(base_url, "/api/state", token)
                    # Short-lived browser credential. This route is intentionally distinct
                    # from the persistent CLI bearer and is provided by the local host.
                    bootstrap = api_json(base_url, "/api/bootstrap", token, {})
                    ephemeral = bootstrap.get("token")
                    if not ephemeral:
                        raise RuntimeError("POST /api/bootstrap did not return a browser token")
                    report.update({"port": port, "workspace": "added only after empty-home screenshots", "state": {"local": state.get("local"), "skills": len(state.get("skills", [])), "key_configured": state.get("ready")}})
                    report.update(run_ui(base_url, ephemeral, token, fixtures, output))
                    if report.get("failures"):
                        report["error"] = "; ".join(report["failures"])
                    else:
                        report["result"] = "passed"
                finally:
                    process.terminate()
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=5)
    except Exception as error:
        report["error"] = f"{type(error).__name__}: {error}"

    result_path = output / "qa-result.json"
    result_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps({"result": report["result"], "screenshots": len(list(output.glob("*.png"))), "report": str(result_path)}, indent=2))
    return 0 if report["result"] == "passed" else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print(f"desktop QA failed: {error}", file=sys.stderr)
        raise
