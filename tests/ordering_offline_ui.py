"""Drive a local-only signed Ordering installation in a throwaway profile."""
import argparse
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

import desktop
import ecommerce_install
import ordering


def check(exe, package, output):
    output.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(prefix="ordering-ui-") as folder, sync_playwright() as pw:
        home, data = Path(folder) / "home", Path(folder) / "data"
        home.mkdir()
        data.mkdir()
        port = ordering.reserve_port()
        base = f"http://127.0.0.1:{port}"
        proc = ordering.start_host(exe, data, port, output / "server.log", home, installed_only=True)
        bearer = None
        try:
            ordering.wait_ready(base, proc, data)
            bearer = ordering.read_local_bearer(data)
            token = desktop.api_json(base, "/api/bootstrap", bearer, {})["token"]
            browser = pw.chromium.launch(channel="msedge", headless=True)
            context = browser.new_context(viewport={"width": 1440, "height": 1000}, service_workers="block")
            context.add_init_script("if (window === top) localStorage.setItem('lile-lang','en')")
            unexpected = []

            def local_only(route):
                url = urlsplit(route.request.url)
                if url.netloc == f"127.0.0.1:{port}" and not url.path.startswith("/api/ordering/agent"):
                    return route.continue_()
                unexpected.append((url.hostname, url.path))
                route.abort()

            context.route("**/*", local_only)
            page = context.new_page()
            page.set_default_timeout(15000)
            page.goto(base + "/#local=" + token, wait_until="networkidle")
            try:
                page.get_by_test_id("miniapps-nav").click()
                page.get_by_test_id("miniapp-file").set_input_files(package)
                page.get_by_test_id("install-miniapp").click()
                page.get_by_test_id("open-miniapp-ordering").click(timeout=45000)
                frame = page.frame_locator("iframe.internal-panel-frame")
                frame.get_by_role("button", name="Reports & data").click()
                frame.get_by_test_id("sample-reports").click()
                frame.get_by_text("All report types found", exact=True).wait_for(timeout=30000)
                frame.get_by_role("button", name="Import checked reports").click()
                frame.get_by_label("Selected store").select_option(label="Riverbend")
                frame.get_by_role("button", name="Regular replenishment").click()
                row = frame.locator("tbody tr").filter(has_text="100101").first
                row.locator(".product-cell").click()
                detail = frame.locator(".decision-form")
                detail.get_by_role("button", name="Buy", exact=True).click()
                detail.get_by_label("Override cases").fill("2")
                detail.get_by_label("Decision note").fill("Offline local draft verification")
                detail.get_by_role("button", name="Save draft decision").click()
                frame.get_by_role("button", name="Reviewed draft").click()
                expect(row.get_by_text("Buy", exact=True)).to_be_visible()
                page.screenshot(path=output / "reviewed.png")
                assert not unexpected, unexpected
            except Exception:
                page.screenshot(path=output / "failure.png")
                raise
            finally:
                browser.close()
        finally:
            if bearer:
                ecommerce_install._stop_host(base, bearer, proc)
            else:
                ordering.wait_stopped(proc)
    print("PASS offline UI installed full package, imported samples and reviewed SKU 100101 without AI or external browser requests")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--package", type=Path, default=Path("installer/dist/Ordering.lileapp"))
    parser.add_argument("--output-dir", type=Path, default=Path("build/ordering-offline-ui"))
    args = parser.parse_args()
    check(args.exe.resolve(strict=True), args.package.resolve(strict=True), args.output_dir)
