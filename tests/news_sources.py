"""Opt-in live news check. Fetch all index pages and at most one detail per host.
Only counts leave the temporary test profile. No model calls or personal data.
"""
import argparse
from collections import Counter
import json
from pathlib import Path
import re
import tempfile
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

import desktop
import ordering
from news_ui import DEFAULT_PACKAGE, ROOT, install_news


def check(exe, package):
    source_file = ROOT / "miniapps/news/src/sources.ts"
    listings = set(re.findall(r'url:\s*"(https://[^"]+)"', source_file.read_text(encoding="utf-8")))
    assert len(listings) == 23
    with tempfile.TemporaryDirectory(prefix="lile-feeds-") as folder, sync_playwright() as pw:
        temp = Path(folder)
        data, home = temp / "data", temp / "home"
        data.mkdir()
        home.mkdir()
        port = ordering.reserve_port()
        base = f"http://127.0.0.1:{port}"
        process = ordering.start_host(exe, data, port, temp / "serve.log", home, installed_only=True)
        cli = browser = None
        try:
            ordering.wait_ready(base, process, data)
            cli = ordering.read_local_bearer(data)
            browser = pw.chromium.launch(channel="msedge", headless=True)
            page = browser.new_page(locale="zh-CN")
            token = desktop.api_json(base, "/api/bootstrap", cli, {})["token"]
            page.goto(base + "/#local=" + token, wait_until="networkidle")
            launch = install_news(page, package)
            visited, details, unexpected = set(), set(), []
            offline = False

            def sample(route):
                payload = route.request.post_data_json
                if payload.get("method") == "request":
                    url = payload["url"]
                    host = urlsplit(url).hostname
                    if offline:
                        unexpected.append(host)
                        return route.abort()
                    if url in listings:
                        visited.add(url)
                    elif host in details:
                        return route.abort()
                    else:
                        details.add(host)
                elif payload.get("method") == "ai.generate":
                    unexpected.append("ai")
                    return route.abort()
                route.continue_()

            page.route("**/api/app-bridge/news", sample)
            launch.click()
            frame = page.frame_locator("iframe.internal-panel-frame")
            refresh = frame.locator("#refresh-sources")
            refresh.click()
            expect(refresh).to_be_enabled(timeout=150000)
            page.get_by_test_id("close-miniapp").click()
            page.get_by_test_id("miniapps-nav").click()
            expect(launch).to_be_visible()
            state = desktop.api_json(base, "/api/app-bridge/news", cli,
                                     {"method": "storage.get", "key": "newsroom:v2:cache"})["value"]
            articles = state["articles"]
            counts = Counter(a["sourceId"] for a in articles)
            status = state["statuses"]
            print(json.dumps({"indexes": len(visited), "detailHosts": len(details),
                              "retained": len(articles), "withBody": sum(bool(a["body"]) for a in articles),
                              "contributing": len(counts),
                              "results": {k: [v["state"], v.get("count"), counts[k]] for k, v in status.items()}}))
            assert visited == listings and articles
            offline = True
            launch.click()
            query = frame.locator("#search-query")
            query.fill(articles[0]["title"][:20])
            expect(frame.locator("#article-list")).to_contain_text(articles[0]["title"][:20])
            assert not unexpected
            print("PASS offline search after reopening signed app")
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
    args = parser.parse_args()
    check(args.exe.resolve(), args.package.resolve())
