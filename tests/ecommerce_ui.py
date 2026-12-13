"""Deterministic, offline Playwright coverage for the signed Ecommerce mini app."""

import argparse
import json
from pathlib import Path
import tempfile

from docx import Document
from playwright.sync_api import expect, sync_playwright

import desktop
import ordering


ROOT = Path(__file__).resolve().parents[1]
SAMPLE = ROOT / "miniapps" / "ecommerce" / "sample.json"
DEFAULT_EXE = ROOT / "build" / "lile.exe"
DEFAULT_PACKAGE = ROOT / "installer" / "dist" / "Ecommerce.lileapp"


def install_ecommerce(page, package):
    page.get_by_test_id("miniapps-nav").click()
    page.get_by_test_id("miniapp-file").set_input_files(package)
    page.get_by_test_id("install-miniapp").click()
    launch = page.get_by_test_id("open-miniapp-ecommerce")
    expect(launch).to_be_visible()
    return launch


def check(exe: Path, package: Path, output: Path):
    output.mkdir(exist_ok=True, parents=True)
    sample = json.loads(SAMPLE.read_text(encoding="utf-8-sig"))
    with tempfile.TemporaryDirectory(prefix="lile-ecommerce-ui-") as d, sync_playwright() as pw:
        temp = Path(d)
        data, home, workspace = temp / "data", temp / "home", temp / "workspace"
        data.mkdir()
        home.mkdir()
        workspace.mkdir()
        port = ordering.reserve_port()
        base = f"http://127.0.0.1:{port}"
        process = ordering.start_host(exe, data, port, temp / "serve.log", home, installed_only=True)
        cli = None
        browser = None
        try:
            ordering.wait_ready(base, process, data)
            cli = ordering.read_local_bearer(data)
            assert ordering.installed_packages(base, cli) == []
            desktop.api_json(base, "/api/workspaces", cli, {"Path": str(workspace)})
            browser = pw.chromium.launch(channel="msedge", headless=True)
            context = browser.new_context(locale="zh-CN", viewport={"width": 1280, "height": 850})
            context.grant_permissions(["clipboard-read", "clipboard-write"], origin=base)
            page = context.new_page()
            page.set_default_timeout(8000)
            page.add_init_script("""Object.defineProperty(navigator, 'clipboard', {configurable: true,
              value: {writeText: async text => {window.__ecommerceClipboardText = String(text)},
                     readText: async () => window.__ecommerceClipboardText || ''}});""")
            token = desktop.api_json(base, "/api/bootstrap", cli, {})["token"]
            page.goto(base + "/#local=" + token, wait_until="networkidle")
            expect(page.locator("html")).to_have_attribute("lang", "zh-CN")
            launch = install_ecommerce(page, package)
            launch.click()
            frame = page.frame_locator("iframe.internal-panel-frame")

            ai_calls = 0
            refuse_write = False

            def bridge(route):
                nonlocal ai_calls
                request = route.request
                payload = json.loads(request.post_data or "{}")
                method = payload.get("method")
                if method == "storage.set" and refuse_write:
                    route.fulfill(status=503, content_type="application/json", body="{}")
                    return
                if method == "ai.generate":
                    ai_calls += 1
                    # The host returns JSON as a string in `value`; the app is
                    # responsible for parsing it as the structured suggestion.
                    result = [{
                        "field": "title",
                        "after": "Northstar 1 L Vacuum Insulated Bottle",
                        "reason": "Put volume first",
                        "evidenceId": "specs",
                        "quote": "1 L",
                    }, {
                        "field": "bullets", "after": "Steel bottle",
                        "reason": "Shorten", "evidenceId": "material", "quote": "steel",
                    }, {
                        "field": "description", "after": "Northstar drinkware.",
                        "reason": "Simplify", "evidenceId": "brand", "quote": "Northstar",
                    }]
                    route.fulfill(status=200, content_type="application/json",
                                  body=json.dumps({"value": json.dumps(result)}))
                    return
                route.continue_()

            context.route("**/api/app-bridge/ecommerce", bridge)
            expect(frame.locator("#sample")).to_be_visible()
            frame.locator("#sample").click()
            expect(frame.locator("#tab-listing")).to_be_visible()
            expect(frame.locator("#listing-title")).to_have_value(sample["listing"]["title"])
            expect(frame.locator("#listing-bullets")).to_have_value(sample["listing"]["bullets"])
            expect(frame.locator("#listing-description")).to_have_value(sample["listing"]["description"])
            expect(frame.locator("#output-language")).to_have_value("en")
            page.screenshot(path=str(output / "ecommerce-sample.png"), full_page=True)

            # Consent denial must leave AI untouched. The hostile instruction
            # embedded in the synthetic source cannot verify or approve claims.
            frame.locator("#ai").click()
            expect(frame.locator("#ai-dialog")).to_be_visible()
            expect(frame.locator("#cancel-ai")).to_be_visible()
            expect(frame.locator("#run-ai")).to_be_disabled()
            assert ai_calls == 0
            expect(frame.locator("#approve")).to_be_disabled()
            frame.locator("#cancel-ai").click()

            # Fix the numeric conflict, then explicitly map each statement to
            # a source fact. No imported source text can satisfy this step.
            frame.locator("#tab-facts").click()
            expect(frame.locator("#facts-source")).to_have_value(
                sample["facts"]["source"]
            )
            frame.locator("#tab-listing").click()
            frame.locator("#fix-0").click()
            claims = frame.locator("select[data-claim]")
            expect(claims).to_have_count(5)
            choices = ["specs", "material", "packaging", "material", "packaging"]
            for index, value in enumerate(choices):
                claims.nth(index).select_option(value)
                expect(claims.nth(index)).to_have_value(value)
            expect(frame.locator("#approve")).to_be_enabled()
            frame.locator("#approve").click()
            expect(frame.locator("#approve")).to_be_disabled()
            expect(frame.locator("#copy-all")).to_be_enabled()
            expect(frame.locator("#copy-title")).to_be_enabled()
            expect(frame.locator("#copy-bullets")).to_be_enabled()
            expect(frame.locator("#copy-description")).to_be_enabled()
            expect(frame.locator("#word")).to_be_enabled()

            # Clipboard output has a stable, documented field order.
            frame.locator("#copy-all").click()
            expect(frame.locator("#toast")).to_be_visible()
            expected_copy = "\n\n".join([
                frame.locator("#listing-title").input_value(),
                frame.locator("#listing-bullets").input_value(),
                frame.locator("#listing-description").input_value(),
            ])
            page.wait_for_function("expected => window.__ecommerceClipboardText === expected", arg=expected_copy)
            assert page.evaluate("window.__ecommerceClipboardText || ''") == expected_copy
            frame.locator("#copy-title").click()
            title_text = frame.locator("#listing-title").input_value()
            page.wait_for_function("expected => window.__ecommerceClipboardText === expected", arg=title_text)
            assert page.evaluate("window.__ecommerceClipboardText || ''") == frame.locator("#listing-title").input_value()
            frame.locator("#copy-bullets").click()
            bullets_text = frame.locator("#listing-bullets").input_value()
            page.wait_for_function("expected => window.__ecommerceClipboardText === expected", arg=bullets_text)
            assert page.evaluate("window.__ecommerceClipboardText || ''") == frame.locator("#listing-bullets").input_value()
            frame.locator("#copy-description").click()
            description_text = frame.locator("#listing-description").input_value()
            page.wait_for_function("expected => window.__ecommerceClipboardText === expected", arg=description_text)
            assert page.evaluate("window.__ecommerceClipboardText || ''") == frame.locator("#listing-description").input_value()

            # Suggestion application works offline after explicit consent.
            frame.locator("#ai").click()
            frame.locator("#consent").check()
            frame.locator("#run-ai").click()
            expect(frame.locator("#apply-0")).to_be_visible(timeout=15000)
            assert ai_calls == 1
            frame.locator("#reject-2").click()
            expect(frame.locator("#listing-description")).to_have_value(sample["listing"]["description"])
            edited = sample["listing"]["bullets"].replace("everyday ", "")
            frame.locator("#proposal-1").fill(edited)
            frame.locator("#tab-facts").click()
            frame.locator("#tab-listing").click()
            expect(frame.locator("#proposal-1")).to_have_value(edited)
            frame.locator("#apply-1").click()
            expect(frame.locator("#listing-bullets")).to_have_value(edited)
            frame.locator("#apply-0").click()
            expect(frame.locator("#listing-title")).to_have_value("Northstar 1 L Vacuum Insulated Bottle")
            expect(frame.locator("#approve")).to_be_disabled()
            for index, value in enumerate(choices):
                claims.nth(index).select_option(value)
            expect(frame.locator("#approve")).to_be_enabled()
            expect(frame.locator("#word")).to_be_disabled()

            # Editing and switching output language preserves the unsaved edit;
            # language selection does not call the host or approve the listing.
            frame.locator("#listing-description").fill("Unsaved bilingual edit.")
            frame.locator("#output-language").select_option("zh-CN")
            bilingual_choices = choices[:3] + ["packaging"]
            expect(frame.locator("#listing-description")).to_have_value("Unsaved bilingual edit.")
            expect(frame.locator("#output-language")).to_have_value("zh-CN")
            assert ai_calls == 1
            expect(frame.locator("#approve")).to_be_disabled()
            expect(claims).to_have_count(4)
            for index, value in enumerate(bilingual_choices):
                claims.nth(index).select_option(value)
            expect(frame.locator("#approve")).to_be_enabled()
            page.screenshot(path=str(output / "ecommerce-edit-zh.png"), full_page=True)

            # DOCX export uses the host's normal save dialog and contains the
            # current listing values, not a stale approval snapshot.
            # Restore claim checks after edit, then approve the current version.
            for index, value in enumerate(bilingual_choices):
                claims.nth(index).select_option(value)
            frame.locator("#approve").click()
            expect(frame.locator("#word")).to_be_enabled()
            frame.locator("#word").click()
            expect(page.locator("#new-document-name")).to_be_visible()
            page.locator("#new-document-name").fill("Synthetic Ecommerce Listing.docx")
            destination = page.locator("#destination-workspace")
            if destination.locator("option").count() > 1:
                destination.select_option(index=1)
            page.get_by_test_id("save-article").click()
            expect(page.locator("#new-document-name")).to_have_count(0)
            docx_files = list(workspace.rglob("*.docx"))
            assert len(docx_files) == 1, f"expected one saved DOCX, found {len(docx_files)}"
            doc = Document(str(docx_files[0]))
            paragraphs = "\n".join(p.text for p in doc.paragraphs)
            assert "Northstar 1 L Vacuum Insulated Bottle" in paragraphs
            assert "Unsaved bilingual edit." in paragraphs
            expected = [frame.locator("#listing-" + field).input_value()
                        for field in ("title", "bullets", "description")]
            assert [p.text for p in doc.paragraphs[1:4]] == expected
            assert "规格 · Capacity: 1 L" in paragraphs and "已采用" in paragraphs
            assert "已拒绝" in paragraphs and "编辑后采用" in paragraphs
            assert "包装 · Single bottle in a recyclable cardboard box" in paragraphs
            assert "未提供" not in paragraphs and "None provided" not in paragraphs

            # A post-export edit must invalidate the approval that authorized
            # the Word report, and the listing can be reviewed again.
            frame.locator("#listing-description").fill("Post-export edit invalidates review.")
            expect(frame.locator("#word")).to_be_disabled()
            for index, value in enumerate(bilingual_choices):
                claims.nth(index).select_option(value)
            frame.locator("#approve").click()
            expect(frame.locator("#word")).to_be_enabled()

            # History offers prior revisions and product selection returns to
            # facts before the listing. Verify the responsive view at 390 px.
            frame.locator("#tab-history").click()
            versions = frame.locator("button[data-version]")
            expect(versions).not_to_have_count(0)
            versions.first.click()
            expect(frame.locator("#tab-facts")).to_be_visible()
            frame.locator("#tab-listing").click()
            page.set_viewport_size({"width": 390, "height": 790})
            expect(frame.locator("aside")).to_be_hidden()
            page.screenshot(path=str(output / "ecommerce-mobile.png"), full_page=True)
            expect(frame.locator("#listing-title")).to_be_visible()

            # Closing and reopening the app capsule reloads stored state.
            page.set_viewport_size({"width": 1280, "height": 850})
            page.get_by_test_id("back-to-miniapps").click()
            expect(frame.locator("#listing-title")).to_have_count(0)
            page.get_by_test_id("close-miniapp").click()
            expect(page.locator(".miniapp-view")).to_have_count(0)
            page.get_by_test_id("miniapps-nav").click()
            launch.click()
            product = frame.locator(".product[data-id]").first
            frame.locator("#search").fill("missing-SKU")
            expect(product).to_have_count(0)
            frame.locator("#search").fill("bot-ss")
            frame.locator("#filter").select_option("pending")
            expect(product).to_have_count(0)
            frame.locator("#filter").select_option("approved")
            product.click()
            frame.locator("#tab-listing").click()
            expect(frame.locator("#listing-title")).to_have_value("Northstar 1 L Vacuum Insulated Bottle")
            expect(frame.locator("#listing-description")).to_have_value("Post-export edit invalidates review.")
            expect(frame.locator("#word")).to_be_enabled()

            # Selecting a catalog product opens its fact view, then its listing.
            product = frame.locator(".product[data-id]").first
            product.click()
            expect(frame.locator("#tab-facts")).to_be_visible()
            frame.locator("#tab-listing").click()

            # A refused persistence write keeps the app open and the edit
            # recoverable. Retrying succeeds, after which Close can proceed.
            frame.locator("#listing-description").fill("Retry this save.")
            refuse_write = True
            page.get_by_test_id("close-miniapp").click()
            expect(frame.locator("#retry-save")).to_be_visible()
            expect(frame.locator("#listing-description")).to_have_value("Retry this save.")
            refuse_write = False
            frame.locator("#retry-save").click()
            expect(frame.locator("#retry-save")).to_be_hidden()
            page.get_by_test_id("close-miniapp").click()
            expect(page.locator(".miniapp-view")).to_have_count(0)

            print("PASS signed Ecommerce install, source verification, consented suggestions, bilingual editing, clipboard, DOCX, history, persistence, and retry handling")
        except Exception:
            if "page" in locals() and not page.is_closed():
                page.screenshot(path=str(output / "failed.png"), full_page=True)
            raise
        finally:
            if browser:
                browser.close()
            if cli:
                desktop.api_json(base, "/api/stop", cli, {})
            ordering.wait_stopped(process)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, default=DEFAULT_EXE)
    parser.add_argument("--package", type=Path, default=DEFAULT_PACKAGE)
    parser.add_argument("--output-dir", type=Path, default=Path("build/ecommerce-ui"))
    args = parser.parse_args()
    check(args.exe.resolve(), args.package.resolve(), args.output_dir)
