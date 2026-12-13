"""Opt-in installed language/upgrade check with a disposable Windows profile.

Run --seed with the previous executable, then run again without --seed on
the same directory after upgrade. Use --previous-package for the signed 0.2.1
Ordering package; omit it for the 0.2.0 baseline. Preset verification can incur
charges. Only synthetic data is used. No report analysis or supplier calls.
"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import shutil

from playwright.sync_api import sync_playwright, expect
import desktop
import ordering
import weekly


def check(exe, root, profile, seed, previous_package=None):
    data, home, docs = (root / name for name in ("data", "home", "weekly-docs"))
    snapshot = root / "snapshot.json"
    if seed:
        root.mkdir()
        for folder in (data, home, docs):
            folder.mkdir()
        shutil.copyfile(profile / "openrouter.dpapi", data / "openrouter.dpapi")
        from docx import Document
        doc = Document()
        doc.add_paragraph("Riverbend 订货")
        doc.save(docs / "saved.docx")
        previous = {"port": ordering.reserve_port()}
    else:
        previous = json.loads(snapshot.read_text())
    port = previous["port"]
    base = f"http://127.0.0.1:{port}"
    process = ordering.start_host(exe, data, port, root / "host.log", home, installed_only=True)
    cli = None
    try:
        ordering.wait_ready(base, process, data)
        cli = ordering.read_local_bearer(data)
        if seed:
            desktop.api_json(base, "/api/workspaces", cli, {"path": str(docs)})
            if previous_package is not None:
                old_manifest = ordering.install_package(base, cli, previous_package)
                assert old_manifest.get("version") == "0.2.1", (
                    "--previous-package must be the signed Ordering 0.2.1 package"
                )
        if not seed:
            # A new host must not start an old installed Ordering package. It
            # becomes available only after the replacement signed package lands.
            status, _, _ = ordering.browser_api(base, cli).call("GET", "/api/ordering/state")
            assert status == 404, f"legacy Ordering was served before package update (HTTP {status})"
            updated_manifest = ordering.install_package(base, cli, Path("installer/dist/Ordering.lileapp"))
            assert updated_manifest.get("version") == "0.3.1", (
                "upgrade did not install Ordering 0.3.1"
            )
        api = ordering.browser_api(base, cli)

        def request(endpoint, payload=None):
            return ordering.api_json(api, "POST" if payload is not None else "GET", "/api/ordering/" + endpoint, payload)

        state = request("state")
        if seed:
            assert state["workspaceReady"] is False
        else:
            assert state["workspaceReady"] and not state["providerConnected"]
        assert "@preset/auto" in request("agent/provider/models", {})["models"]
        connected = request("agent/provider", {"provider": "badlands", "model": "@preset/auto"})
        assert connected["workspaceReady" if seed else "providerConnected"]
        settings = {"store": weekly.STORE, "settings": request("state")["defaults"]}
        if seed:
            request("preferences", {"language": "en"})
            weekly.import_payload(api, weekly.payload_for(1, datetime.now(timezone.utc).date()))
            target = next(row for row in request("calculate", settings)["rows"] if row["sku"] == weekly.TARGET_SKU)
            request("decision", {**settings, "id": target["id"], "decision": {
                "action": "buy", "cases": 2, "donor": "", "note": "Riverbend 两箱"}})
        status, csv, _ = api.call("POST", "/api/ordering/export", settings)
        assert status == 200 and "Riverbend 两箱" in csv.decode("utf-8-sig")
        saved = {"port": port, "csv": hashlib.sha256(csv).hexdigest(),
                 "doc": hashlib.sha256((docs / "saved.docx").read_bytes()).hexdigest(),
                 "credential": hashlib.sha256((data / "openrouter.dpapi").read_bytes()).hexdigest()}
        if not seed:
            assert previous == saved, "Upgrade changed a credential, reviewed order or saved document"

        with sync_playwright() as pw:
            def launch():
                context = pw.chromium.launch_persistent_context(root / "edge", channel="msedge", headless=True,
                    locale="en-US", viewport={"width": 1120, "height": 740})
                page = context.pages[0]
                token = desktop.api_json(base, "/api/bootstrap", cli, {})["token"]
                entry = "/" if seed and previous_package is None else "/api/desktop"
                page.goto(f"{base}{entry}#local={token}", wait_until="networkidle")
                return context, page

            context, page = launch()
            if seed:
                if page.locator("html").get_attribute("lang") != "zh-CN":
                    page.locator(".lang-button").click()
                page.evaluate("localStorage.setItem('cellar.language', 'en')")
            expect(page.locator("html")).to_have_attribute("lang", "zh-CN")
            assert page.evaluate("localStorage.getItem('lile-lang')") == "zh"
            page.screenshot(path=str(root / ("before.png" if seed else "upgraded.png")))
            if not seed:
                page.get_by_test_id("miniapps-nav").click()
                with page.expect_response(lambda r: r.request.resource_type == "document" and
                                          r.url.endswith("/miniapps/ordering/")) as response:
                    page.get_by_test_id("open-miniapp-ordering").click()
                assert response.value.ok and not response.value.from_service_worker, "Stale desktop cache intercepted mini app"
                frame = page.frame_locator("iframe.internal-panel-frame")
                expect(frame.locator("html")).to_have_attribute("lang", "zh-CN")
                expect(frame.locator(".language-control")).to_have_count(0)
                page.get_by_test_id("miniapp-menu").click()
                page.get_by_test_id("open-settings").click()
                expect(page.get_by_test_id("language-zh")).to_have_attribute("aria-pressed", "true")
                page.screenshot(path=str(root / "settings-zh.png"))
                page.get_by_test_id("language-en").click()
                expect(frame.locator("html")).to_have_attribute("lang", "en")
                page.screenshot(path=str(root / "settings-en.png"))
                context.close()
                context, page = launch()
                expect(page.locator("html")).to_have_attribute("lang", "en")
                page.locator(".lang-button").click()
                expect(page.locator("html")).to_have_attribute("lang", "zh-CN")
                context.close()
                context, page = launch()
                expect(page.locator("html")).to_have_attribute("lang", "zh-CN")
                assert page.evaluate("localStorage.getItem('cellar.language')") == "en"
                page.goto(base + "/ordering/", wait_until="networkidle")
                expect(page.locator("html")).to_have_attribute("lang", "en")
                expect(page.locator(".language-control select").first).to_have_value("en")
            context.close()
        assert request("state")["language"] == "en"
        if seed:
            snapshot.write_text(json.dumps(saved))
        print("PASS", "baseline recorded" if seed else "upgrade, credentials, document, CSV, mini app and repeated cold starts")
    finally:
        try:
            if cli:
                desktop.api_json(base, "/api/stop", cli, {})
        finally:
            ordering.wait_stopped(process)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seed", action="store_true")
    for arg in ("exe", "root", "profile"):
        parser.add_argument("--" + arg, type=Path, required=True)
    parser.add_argument("--previous-package", type=Path,
                        help="signed Ordering 0.2.1 package to install before seeding")
    args = parser.parse_args()
    if args.previous_package is not None and not args.seed:
        parser.error("--previous-package is only valid with --seed")
    check(args.exe.resolve(), args.root.resolve(), args.profile.resolve(), args.seed,
          args.previous_package.resolve() if args.previous_package else None)
