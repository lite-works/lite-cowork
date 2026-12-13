"""Offline test of a clean platform with a separately signed non-Ordering app."""
import argparse
from pathlib import Path
import tempfile

from playwright.sync_api import expect, sync_playwright
import desktop
import ordering


def check(exe: Path, package: Path, output: Path, probes=False):
    output.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(prefix="lile-platform-") as d, sync_playwright() as pw:
        temp = Path(d)
        data, home = temp / "data", temp / "home"
        data.mkdir()
        home.mkdir()
        port = ordering.reserve_port()
        base = f"http://127.0.0.1:{port}"
        process = ordering.start_host(exe, data, port, temp / "serve.log", home, installed_only=True)
        cli = None
        try:
            ordering.wait_ready(base, process, data)
            cli = ordering.read_local_bearer(data)
            assert ordering.installed_packages(base, cli) == []
            browser = pw.chromium.launch(channel="msedge", headless=True)
            for index, (locale, system, saved, expected) in enumerate([
                ("en-US", "zh-CN", None, "zh-CN"), ("zh-CN", "en", None, "en"),
                ("fr-FR", None, "bad", "en"), ("zh-CN", None, None, "zh-CN"),
                ("zh-CN", "zh-CN", "en", "en")
            ]):
                context = browser.new_context(locale=locale, viewport={"width": 1120, "height": 740})
                if saved:
                    context.add_init_script(f"if(window===top) localStorage.setItem('lile-lang','{saved}')")
                if system:
                    context.add_init_script(f"if(window===top) window.lileSystemLanguage='{system}'")
                page = context.new_page()
                page.set_default_timeout(7000)
                token = desktop.api_json(base, "/api/bootstrap", cli, {})["token"]
                page.goto(base + "/#local=" + token, wait_until="networkidle")
                expect(page.locator("html")).to_have_attribute("lang", expected)
                expect(page.get_by_test_id("miniapps-nav")).to_be_visible()
                expect(page.get_by_test_id("open-documents")).to_have_count(1)
                expect(page.get_by_test_id("sales-report-action")).to_have_count(1)
                expect(page.locator(".start-actions")).to_have_count(0)
                # Engine, skills, and Second Brain are grouped under settings.
                page.get_by_test_id("open-settings").click()
                expect(page.get_by_test_id("engine-claude")).to_be_visible()
                expect(page.get_by_test_id("engine-codex")).to_be_visible()
                expect(page.get_by_test_id("manage-skills")).to_be_visible()
                expect(page.get_by_test_id("manage-memory")).to_be_visible()
                page.keyboard.press("Escape")
                if index < 4:
                    context.close()
            page.screenshot(path=str(output / "home.png"))
            assert page.locator(".brand-lockup img").evaluate("(img) => img.complete && img.naturalWidth > 0")
            assert "Ordering" not in page.locator("body").inner_text()
            page.locator("textarea").first.fill("Keep this workspace text")
            page.get_by_test_id("miniapps-nav").click()
            expect(page.get_by_text("No mini apps installed")).to_be_visible()
            page.screenshot(path=str(output / "empty.png"))
            for url in ("/ordering/", "/miniapps/ordering/", "/api/desktop/miniapps/ordering/", "/api/ordering/state"):
                assert page.evaluate("url => fetch(url).then(r => r.status)", url) == 404, url

            def install(path):
                page.get_by_test_id("miniapp-file").set_input_files(path)
                page.get_by_test_id("install-miniapp").click()

            if probes:
                for name, result in (("permitted", "roundtrip"), ("denied", "denied")):
                    install(Path("build", name+".lileapp").resolve())
                    start = page.get_by_test_id("open-miniapp-probe")
                    start.click()
                    probe = page.frame_locator("iframe.internal-panel-frame")
                    expect(page.locator(".sidebar, .topbar")).to_have_count(0)
                    probe.get_by_text("Next").click()
                    expect(probe.locator("output")).to_have_text(result)
                    page.get_by_test_id("back-to-miniapps").click()
                    expect(probe.get_by_text("Next")).to_be_visible()
                    page.get_by_test_id("back-to-miniapps").click()
                    start.click()
                    probe.get_by_text("Next").click()
                    expect(probe.locator("output")).to_have_text(result)
                    page.get_by_test_id("close-miniapp").click()
                    expect(page.locator("textarea").first).to_have_value("Keep this workspace text")
                    page.get_by_test_id("miniapps-nav").click()
                    page.once("dialog", lambda dialog: dialog.accept())
                    page.get_by_test_id("remove-miniapp-probe").click()
                    expect(start).to_have_count(0)
                print("PASS signed two-page capsule and allowed/denied storage")

            install(package)
            launch = page.get_by_test_id("open-miniapp-counter")
            expect(launch).to_be_visible()
            bad = temp / "bad.lileapp"
            bad.write_bytes(package.read_bytes()[:100])
            install(bad)
            expect(page.get_by_role("alert")).to_be_visible()
            expect(launch).to_be_visible()
            page.get_by_role("button", name="Cancel", exact=True).click()
            page.screenshot(path=str(output / "library.png"))
            launch.click()
            frame = page.frame_locator("iframe.internal-panel-frame")
            frame.get_by_test_id("increment").click()
            expect(frame.get_by_test_id("count")).to_have_text("1")
            page.get_by_test_id("miniapp-menu").click()
            page.get_by_test_id("open-settings").click()
            page.get_by_test_id("language-zh").click()
            expect(frame.get_by_test_id("increment")).to_have_text("加一")
            page.screenshot(path=str(output / "settings-zh.png"))
            page.keyboard.press("Escape")
            expect(frame.get_by_test_id("count")).to_have_text("1")
            page.screenshot(path=str(output / "counter-zh.png"))
            expect(page.locator(".breadcrumbs")).to_contain_text("计数器")
            expect(page.locator(".miniapp-view header")).to_have_count(0)
            page.get_by_test_id("back-to-miniapps").click()
            page.once("dialog", lambda dialog: dialog.accept())
            page.get_by_test_id("remove-miniapp-counter").click()
            expect(launch).to_have_count(0)
            assert ordering.installed_packages(base, cli) == []
            install(package)
            launch.click()
            expect(frame.get_by_test_id("count")).to_have_text("1")
            page.get_by_test_id("miniapp-menu").click()
            page.locator(".lang-button").click()
            expect(frame.get_by_test_id("increment")).to_have_text("Add one")
            frame.get_by_test_id("reset").click()
            expect(frame.get_by_test_id("count")).to_have_text("0")
            browser.close()
            print("PASS fresh language precedence, no built-in Ordering, signed install, corrupted update rejected, live switch, removal, reinstall and persisted counter")
        except Exception:
            if 'page' in locals() and not page.is_closed():
                page.screenshot(path=str(output / "failed.png"))
            raise
        finally:
            if cli:
                desktop.api_json(base, "/api/stop", cli, {})
            ordering.wait_stopped(process)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--package", type=Path, default=Path("installer/dist/Counter.lileapp"))
    parser.add_argument("--output-dir", type=Path, default=Path("build/miniapps-ui"))
    parser.add_argument("--probes", action="store_true")
    args = parser.parse_args()
    check(args.exe.resolve(), args.package.resolve(), args.output_dir, args.probes)
