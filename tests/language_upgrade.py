"""Check core language preference across a host upgrade and cold browser start.

Run once with --seed-exe for the baseline, then with --exe for the upgraded
host and the same --root. Only an isolated host profile and browser profile are
used; this does not install mini apps or call external services.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from core_host import local_bearer, reserve_port, start_host, stop_host, wait_ready
from desktop import api_json


def launch(pw, profile: Path):
    return pw.chromium.launch_persistent_context(
        profile, channel="msedge", headless=True,
        locale="en-US", viewport={"width": 1120, "height": 740},
    )


def check(exe: Path, root: Path, seed: bool) -> None:
    data, home, browser_profile = (root / name for name in ("data", "home", "edge"))
    snapshot = root / "snapshot.json"
    if seed:
        root.mkdir(parents=True, exist_ok=True)
        data.mkdir(exist_ok=True)
        home.mkdir(exist_ok=True)
        previous = {"port": reserve_port()}
        snapshot.write_text(json.dumps(previous), encoding="utf-8")
    else:
        previous = json.loads(snapshot.read_text(encoding="utf-8"))
    port = previous["port"]
    base = f"http://127.0.0.1:{port}"
    process = start_host(exe, data, port, root / "host.log", home, installed_only=True)
    try:
        wait_ready(base, process, data)
        bearer = local_bearer(data)
        token = api_json(base, "/api/bootstrap", bearer, {})["token"]
        with sync_playwright() as pw:
            context = launch(pw, browser_profile)
            page = context.pages[0]
            page.goto(f"{base}/#local={token}", wait_until="domcontentloaded", timeout=30_000)
            page.get_by_test_id("open-native-file").first.wait_for(timeout=15_000)
            if seed:
                if page.locator("html").get_attribute("lang") != "en":
                    # The language control lives in the settings modal now.
                    page.get_by_test_id("open-settings").click()
                    page.get_by_test_id("language-en").click()
                    page.locator(".modal-card .modal-head button").click()
                expect(page.locator("html")).to_have_attribute("lang", "en")
                page.screenshot(path=str(root / "language-before-upgrade.png"))
                print("PASS baseline language preference saved")
            else:
                expect(page.locator("html")).to_have_attribute("lang", "en")
                page.screenshot(path=str(root / "language-after-upgrade.png"))
                page.reload(wait_until="domcontentloaded")
                expect(page.locator("html")).to_have_attribute("lang", "en")
                print("PASS core language preference survived host upgrade and cold reload")
            context.close()
    finally:
        stop_host(process)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, required=True, help="baseline host with --seed; upgraded host otherwise")
    parser.add_argument("--root", type=Path, required=True, help="same disposable profile directory for both phases")
    parser.add_argument("--seed", action="store_true", help="create the baseline local/browser profile")
    args = parser.parse_args()
    check(args.exe.resolve(strict=True), args.root.resolve(), args.seed)
