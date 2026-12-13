"""Deterministic, offline Playwright coverage for the signed News mini app."""

import argparse
import json
from pathlib import Path
import tempfile

from docx import Document
from playwright.sync_api import expect, sync_playwright

import desktop
import ordering


ROOT = Path(__file__).resolve().parents[1]
FIXTURE = Path(__file__).with_name("news_fixture.json")
DEFAULT_PACKAGE = ROOT / "installer" / "dist" / "News.lileapp"


def feed_xml(items):
    def escape(value):
        return (str(value).replace("&", "&amp;").replace("<", "&lt;")
                .replace(">", "&gt;").replace('"', "&quot;"))

    entries = []
    for item in items:
        entries.append(
            "<item><title>{}</title><link>{}</link><description>{}</description>"
            "<pubDate>{}</pubDate></item>".format(
                escape(item["title"]), escape(item["url"]), escape(item["summary"]),
                escape(item["publishedAt"]),
            )
        )
    return "<?xml version='1.0'?><rss version='2.0'><channel>{}</channel></rss>".format("".join(entries))


def article_html(item):
    return (
        "<!doctype html><html><head><meta property='article:published_time' content='{}T12:00:00Z'>"
        "</head><body><article><h1>{}</h1><p>{}</p></article></body></html>"
    ).format(item["publishedAt"], item["title"], item["body"])


def install_news(page, package):
    page.get_by_test_id("miniapps-nav").click()
    page.get_by_test_id("miniapp-file").set_input_files(package)
    page.get_by_test_id("install-miniapp").click()
    launch = page.get_by_test_id("open-miniapp-news")
    expect(launch).to_be_visible()
    return launch


def check(exe: Path, package: Path, output: Path):
    output.mkdir(exist_ok=True, parents=True)
    fixture = json.loads(FIXTURE.read_text(encoding="utf-8-sig"))
    all_items = [item for items in fixture["feeds"].values() for item in items]
    item_by_url = {item["url"]: item for item in all_items}

    with tempfile.TemporaryDirectory(prefix="lile-news-") as d, sync_playwright() as pw:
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
            context = browser.new_context(locale="zh-CN", viewport={"width": 1180, "height": 820})
            context.grant_permissions(["clipboard-read", "clipboard-write"], origin=base)
            page = context.new_page()
            page.set_default_timeout(8000)
            page.add_init_script("""Object.defineProperty(navigator, 'clipboard', {configurable: true,
              value: {writeText: async text => {window.__newsClipboardText = String(text)},
                     readText: async () => window.__newsClipboardText || ''}});""")
            token = desktop.api_json(base, "/api/bootstrap", cli, {})["token"]
            page.goto(base + "/#local=" + token, wait_until="networkidle")
            expect(page.locator("html")).to_have_attribute("lang", "zh-CN")
            launch = install_news(page, package)
            launch.click()
            frame = page.frame_locator("iframe.internal-panel-frame")

            # All collection goes through the host bridge, but deterministic
            # fixtures replace both upstream retrieval and model generation.
            bridge_calls = {"request": 0, "ai.generate": 0}
            online = {"enabled": True}

            refuse_write = False

            def bridge(route):
                request = route.request
                payload = json.loads(request.post_data or "{}")
                method = payload.get("method")
                if method == "storage.set" and refuse_write:
                    route.fulfill(status=503, content_type="application/json", body="{}")
                    return
                if method == "request":
                    bridge_calls["request"] += 1
                    if not online["enabled"]:
                        route.abort()
                        return
                    url = payload.get("url", "")
                    item = item_by_url.get(url)
                    if item:
                        value = article_html(item)
                    else:
                        if url in fixture.get("pages", []):
                            links = "".join(
                                '<a href="{}">{}</a>'.format(item["url"], item["title"])
                                for item in fixture["feeds"].get(url, [])
                            )
                            value = "<!doctype html><html><body>" + links + "</body></html>"
                        else:
                            value = feed_xml(fixture["feeds"].get(url, []))
                    route.fulfill(status=200, content_type="application/json", body=json.dumps({"value": value}))
                    return
                if method == "ai.generate":
                    bridge_calls["ai.generate"] += 1
                    prompt = payload.get("prompt", "")
                    assert "Synthetic" in prompt or "合成" in prompt
                    language = "Simplified Chinese" if bridge_calls["ai.generate"] == 1 else "English"
                    assert f"Output language: {language}." in prompt
                    value = "Synthetic Canada budget opens new transit fund\n\n合成新闻稿：虚构的测试资料显示，社区项目将于明年春季启动。\n\n本文只依据已收集的合成来源。"
                    if language == "English":
                        value = "Synthetic housing report\n\nThis is an English test draft."
                    route.fulfill(status=200, content_type="application/json", body=json.dumps({"value": value}))
                    return
                route.continue_()

            context.route("**/api/app-bridge/news", bridge)
            expect(frame.locator("#refresh-sources")).to_be_visible()
            frame.locator("#refresh-sources").click()
            expect(frame.locator("#refresh-sources")).to_be_enabled(timeout=60000)
            expect(frame.get_by_role("button", name="Synthetic Calgary housing report highlights new apartments")).to_be_visible(timeout=20000)
            expect(frame.get_by_role("button", name="Synthetic Canada budget opens new transit fund")).to_be_visible()
            expect(frame.get_by_role("button", name="合成温哥华社区发布公共空间计划")).to_be_visible()
            assert bridge_calls["request"] >= 3
            requests_after_refresh = bridge_calls["request"]
            page.screenshot(path=str(output / "news-collected.png"), full_page=True)

            # Search and region/date filters operate on persisted offline data.
            online["enabled"] = False
            frame.locator("#search-query").fill("transit fund")
            expect(frame.get_by_role("button", name="Synthetic Canada budget opens new transit fund")).to_be_visible()
            expect(frame.locator("#article-list").get_by_role("button")).to_have_count(1)
            frame.locator("#search-query").fill("")
            frame.locator("#filter-region").select_option("calgary")
            expect(frame.locator("#article-list").get_by_role("button")).to_have_count(1)
            expect(frame.get_by_role("button", name="Synthetic Calgary housing report highlights new apartments")).to_be_visible()
            expect(frame.get_by_role("button", name="Synthetic Canada budget opens new transit fund")).to_have_count(0)
            expect(frame.get_by_role("button", name="合成温哥华社区发布公共空间计划")).to_have_count(0)
            frame.locator("#filter-region").select_option("")
            frame.locator("#filter-date-from").fill("2026-12-12")
            frame.locator("#filter-date-to").fill("2026-12-12")
            expect(frame.locator("#article-list").get_by_role("button")).to_have_count(1)
            expect(frame.get_by_role("button", name="Synthetic Canada budget opens new transit fund")).to_be_visible()
            expect(frame.get_by_role("button", name="Synthetic Calgary housing report highlights new apartments")).to_have_count(0)
            expect(frame.get_by_role("button", name="合成温哥华社区发布公共空间计划")).to_have_count(0)
            assert bridge_calls["request"] == requests_after_refresh, "offline search unexpectedly fetched more source data"

            # Article IDs use a stable URL hash, so locate the CBC item by title.
            story = frame.locator("button[data-testid^='article-']").filter(has_text="Synthetic Canada budget opens new transit fund")
            story.click()
            expect(frame.locator("#article-detail")).to_be_visible()
            expect(frame.locator("#view-original")).to_be_visible()

            frame.locator("#create-draft").click()
            expect(frame.locator("#ai-consent-dialog")).to_be_visible()
            frame.locator("#confirm-ai-consent").click()
            expect(frame.locator("#ai-consent-dialog")).to_be_visible()
            assert bridge_calls["ai.generate"] == 0
            frame.locator("#ai-consent").check()
            frame.locator("#confirm-ai-consent").click()
            expect(frame.locator("#draft-editor")).to_be_visible(timeout=15000)
            expect(frame.locator("#draft-language")).to_have_value("zh-CN")
            expect(frame.locator("#draft-body")).to_have_value(
                "合成新闻稿：虚构的测试资料显示，社区项目将于明年春季启动。\n\n本文只依据已收集的合成来源。"
            )
            expect(frame.locator("#source-compare")).to_contain_text("fictional federal government")
            assert bridge_calls["ai.generate"] == 1
            frame.locator("#draft-body").fill("手工编辑：合成社区项目将在 2027 年春季启动。\n\n来源仅供核验。")
            frame.locator("#approve-draft").click()
            expect(frame.locator("#approval-status")).to_be_visible()

            # Saving again after editing an approved body must clear approval.
            frame.locator("#draft-body").fill("手工编辑二次修订：项目将在 2027 年春季启动。\n\n来源仅供核验。")
            expect(frame.locator("#approval-status")).to_have_count(0)
            expect(frame.locator("#approve-draft")).to_be_enabled()
            frame.locator("#approve-draft").click()
            expect(frame.locator("#approval-status")).to_be_visible()
            frame.locator("#draft-language").select_option("en")
            expect(frame.locator("#draft-language")).to_have_value("en")
            expect(frame.locator("#approval-status")).to_have_count(0)
            frame.locator("#approve-draft").click()
            expect(frame.locator("#approval-status")).to_be_visible()
            expect(frame.locator("#draft-body")).to_have_value("手工编辑二次修订：项目将在 2027 年春季启动。\n\n来源仅供核验。")
            assert bridge_calls["ai.generate"] == 1, "changing the manuscript language should not make another AI call"
            page.screenshot(path=str(output / "news-draft-approved.png"), full_page=True)

            # Copy the reviewed body through the host clipboard capability.
            page.get_by_test_id("miniapp-menu").click()
            page.locator(".miniapp-options .lang-button").click()
            expect(page.locator("html")).to_have_attribute("lang", "en")
            frame.locator("#copy-body").click()
            expect(frame.locator(".toast")).to_contain_text("Draft body copied.")
            assert "手工编辑二次修订" in page.evaluate("window.__newsClipboardText || ''")

            frame.locator("#export-docx").click()
            expect(page.locator("#new-document-name")).to_be_visible()
            page.locator("#new-document-name").fill("Synthetic News Article.docx")
            destination = page.locator("#destination-workspace")
            if destination.locator("option").count() > 1:
                destination.select_option(index=1)
            page.get_by_test_id("save-article").click()
            expect(page.locator("#new-document-name")).to_have_count(0)
            expect(frame.locator("#draft-editor")).to_be_visible()

            # The selected workspace is inside the temporary test profile.
            docx_files = list(workspace.rglob("*.docx"))
            assert len(docx_files) == 1, f"expected one saved DOCX, found {len(docx_files)}"
            doc = Document(str(docx_files[0]))
            paragraphs = "\n".join(p.text for p in doc.paragraphs)
            assert "Synthetic Canada budget opens new transit fund" in paragraphs
            assert "手工编辑二次修订" in paragraphs
            assert "https://www.cbc.ca/news/canada/calgary/synthetic-transit-fund-1234567.1" in paragraphs

            # Exercise English UI, compact host navigation, and storage-backed
            # persistence across closing and reopening the app frame.
            expect(page.locator("html")).to_have_attribute("lang", "en")
            page.set_viewport_size({"width": 390, "height": 780})
            page.get_by_test_id("back-to-miniapps").click()
            expect(frame.locator("#draft-editor")).to_have_count(0)
            page.get_by_test_id("close-miniapp").click()
            expect(page.locator(".miniapp-view")).to_have_count(0)
            page.set_viewport_size({"width": 1180, "height": 820})
            page.get_by_test_id("miniapps-nav").click()
            expect(launch).to_be_visible()
            launch.click()
            expect(frame.locator("#article-list")).to_be_visible()
            frame.locator("[data-testid='tab-approved']").click()
            expect(frame.locator("#article-list")).to_contain_text("Synthetic Canada budget opens new transit fund")
            frame.locator("button[data-testid^='article-']").filter(has_text="Synthetic Canada budget opens new transit fund").click()
            expect(frame.locator("#draft-editor")).to_be_visible()
            expect(frame.locator("#draft-body")).to_have_value("手工编辑二次修订：项目将在 2027 年春季启动。\n\n来源仅供核验。")
            assert bridge_calls["ai.generate"] == 1
            page.screenshot(path=str(output / "news-persisted-en.png"), full_page=True)
            # A correction to the same URL invalidates the review without
            # overwriting the draft or changing the snapshot under the editor.
            expect(frame.locator("#approval-status")).to_be_visible()
            online["enabled"] = True
            item_by_url["https://www.cbc.ca/news/canada/calgary/synthetic-transit-fund-1234567.1"]["body"] += " Corrected on Friday."
            frame.locator("#refresh-sources").click()
            expect(frame.locator("#refresh-sources")).to_be_enabled(timeout=20000)
            expect(frame.locator("#approval-status")).to_have_count(0)
            expect(frame.locator("#source-compare")).not_to_contain_text("Corrected on Friday.")
            expect(frame.locator("#draft-body")).to_have_value("手工编辑二次修订：项目将在 2027 年春季启动。\n\n来源仅供核验。")
            frame.locator("#update-source-snapshot").click()
            expect(frame.locator("#source-compare")).to_contain_text("Corrected on Friday.")
            expect(frame.locator("#approval-status")).to_have_count(0)
            # A refused write must keep the editor open, even on Close.
            refuse_write = True
            frame.locator("#draft-body").fill("Unsaved review edit")
            page.get_by_test_id("close-miniapp").click()
            expect(frame.locator("#retry-storage")).to_be_visible()
            expect(frame.locator("#draft-body")).to_have_value("Unsaved review edit")
            refuse_write = False
            frame.locator("#retry-storage").click()
            expect(frame.locator("#retry-storage")).to_have_count(0)
            page.get_by_test_id("close-miniapp").click()
            expect(page.locator(".miniapp-view")).to_have_count(0)
            page.get_by_test_id("miniapps-nav").click()
            launch.click()
            expect(frame.locator("#article-list")).to_contain_text("Synthetic Canada")
            story.click()
            frame.locator("#edit-draft").click()
            expect(frame.locator("#draft-body")).to_have_value("Unsaved review edit")
            expect(frame.locator("#approval-status")).to_have_count(0)
            page.get_by_test_id("back-to-miniapps").click()
            frame.get_by_role("button", name="Synthetic Calgary housing report highlights new apartments").click()
            frame.locator("#create-draft").click()
            expect(frame.locator("#consent-language")).to_have_value("zh-CN")
            frame.locator("#consent-language").select_option("en")
            frame.locator("#ai-consent").check()
            frame.locator("#confirm-ai-consent").click()
            expect(frame.locator("#draft-body")).to_have_value("This is an English test draft.")
            expect(frame.locator("#draft-language")).to_have_value("en")
            assert bridge_calls["ai.generate"] == 2

            print("PASS signed News install, deterministic refresh, offline search and filters, consented draft, edit-review persistence, clipboard and parsed DOCX")
        except Exception:
            if 'page' in locals() and not page.is_closed():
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
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--package", type=Path, default=DEFAULT_PACKAGE)
    parser.add_argument("--output-dir", type=Path, default=Path("build/news-ui"))
    args = parser.parse_args()
    check(args.exe.resolve(), args.package.resolve(), args.output_dir)
