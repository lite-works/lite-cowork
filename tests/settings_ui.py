"""Acceptance of the provider settings surface in the desktop UI.

The settings modal is the only place where a credential is typed. This check
saves a raw key for the standard destination, exercises the destination
selectors of a custom service, checks the engine restrictions of each
destination and verifies that the connection check never leaves this machine.
Every credential is synthetic and no provider endpoint is contacted.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import tempfile
import time

from desktop import sync_playwright
from settings_probe import (
    CUSTOM_KEY,
    OPENROUTER_KEY,
    Host,
    fill_settings,
    launch_browser,
    open_settings,
    save_settings,
    saved_config,
    wait_for_state,
)


def engine_ids(page) -> set:
    return {name for name in ("engine-claude", "engine-codex")
            if page.get_by_test_id(name).count()}


def key_value(page) -> str:
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        value = page.get_by_test_id("provider-key").input_value()
        if not value:
            return value
        time.sleep(0.05)
    return page.get_by_test_id("provider-key").input_value()


def run(exe: Path, output: Path) -> dict:
    report = {"result": "failed", "scope": "synthetic settings; isolated host/profile; localhost only; no provider calls"}
    output.mkdir(parents=True, exist_ok=True)
    host = None
    try:
        with tempfile.TemporaryDirectory(prefix="lile-settings-ui-") as temporary:
            root = Path(temporary)
            data = root / "data"
            home = root / "profile"
            data.mkdir()
            home.mkdir()
            host = Host(exe, data, home, root / "host.log")
            base = host.start()
            bearer = host.bearer
            token = host.token()
            external: list[str] = []
            with sync_playwright() as playwright:
                browser, browser_name = launch_browser(playwright)
                report["browser"] = browser_name
                context = browser.new_context(viewport={"width": 1400, "height": 950})
                context.add_init_script("localStorage.setItem('lile-lang','en')")
                page = context.new_page()
                page.set_default_timeout(20_000)
                page.on("request", lambda request: external.append(request.url)
                        if not request.url.startswith(("http://127.0.0.1", "http://localhost", "data:", "blob:"))
                        else None)
                open_settings(page, base, token)

                # The standard destination saves with a raw key and never
                # reports the credential back to the client.
                fill_settings(page, provider="openrouter", model="@preset/auto",
                              key=OPENROUTER_KEY, remember=True)
                save_settings(page, base)
                payload = wait_for_state(base, bearer, lambda state: state.get("ready") is True)
                config = saved_config(payload)
                assert config.get("provider") == "openrouter", config
                assert config.get("model") == "@preset/auto", config
                assert "key" not in config, f"the state exposed the credential: {config}"
                assert OPENROUTER_KEY not in repr(payload), "the state exposed the credential"
                report["default_destination"] = config

                # Every destination restricts the agents it can serve.
                assert engine_ids(page) == {"engine-claude", "engine-codex"}, engine_ids(page)
                page.get_by_test_id("provider-openai").click()
                assert engine_ids(page) == {"engine-codex"}, engine_ids(page)
                # A new destination never keeps the remembered credential.
                assert not page.get_by_test_id("provider-remember").is_checked(), (
                    "the new destination kept the remembered credential")
                page.get_by_test_id("provider-anthropic").click()
                assert engine_ids(page) == {"engine-claude"}, engine_ids(page)
                page.get_by_test_id("provider-openrouter").click()
                assert engine_ids(page) == {"engine-claude", "engine-codex"}, engine_ids(page)
                report["engine_restrictions"] = "openrouter serves both agents, openai only codex, anthropic only claude"

                # A custom destination offers the protocol and authentication
                # selectors that belong to it.
                page.get_by_test_id("provider-openai").click()
                assert page.get_by_test_id("provider-protocol").count() == 1, "the protocol selector is missing"
                assert page.get_by_test_id("provider-auth").count() == 0, "an unexpected authentication selector is shown"
                page.get_by_test_id("provider-anthropic").click()
                assert page.get_by_test_id("provider-auth").count() == 1, "the authentication selector is missing"
                assert page.get_by_test_id("provider-protocol").count() == 0, "an unexpected protocol selector is shown"

                # A key belongs to one destination only.
                fill_settings(page, provider="openai", base_url="https://api.openai.com/v1",
                              model="gpt-4o-mini", key=CUSTOM_KEY)
                assert key_value(page) == CUSTOM_KEY, "the typed key was dropped"
                page.get_by_test_id("provider-anthropic").click()
                assert key_value(page) == "", "the key survived a destination change"
                assert page.get_by_test_id("destination-changed").count() == 1, "the destination change is not reported"

                # A different version of the address is another destination.
                # The typed key never carries over to it.
                page.get_by_test_id("provider-openai").click()
                page.get_by_test_id("provider-base-url").fill("https://example.invalid/v1")
                page.get_by_test_id("provider-key").fill(CUSTOM_KEY)
                assert key_value(page) == CUSTOM_KEY, "the typed key was dropped"
                page.get_by_test_id("provider-base-url").fill("https://example.invalid/v2")
                assert key_value(page) == "", "the key survived a version change"
                assert not page.get_by_test_id("provider-remember").is_checked(), (
                    "the new destination kept the remembered credential")

                # Authentication can only be turned off for a local service.
                page.get_by_test_id("provider-openai").click()
                page.get_by_test_id("provider-base-url").fill("https://api.openai.com/v1")
                assert page.get_by_test_id("provider-no-auth").is_disabled(), (
                    "authentication could be turned off for a remote address")
                page.get_by_test_id("provider-base-url").fill("http://127.0.0.1:11434/v1")
                assert not page.get_by_test_id("provider-no-auth").is_disabled(), (
                    "authentication cannot be turned off for a local address")
                fill_settings(page, model="local-model", no_auth=True, remember=False)
                # A service without a credential cannot be remembered at all.
                assert page.get_by_test_id("provider-remember").is_disabled(), (
                    "a service without a credential can still be remembered")
                save_settings(page, base)
                payload = wait_for_state(base, bearer,
                                         lambda state: (saved_config(state) or {}).get("noAuth") is True)
                config = saved_config(payload)
                assert config.get("baseUrl", "").startswith("http://127.0.0.1:11434"), config
                assert config.get("model") == "local-model", config
                assert "key" not in config, f"the state exposed the credential: {config}"
                report["custom_destination"] = config

                # The connection check is answered by the local host only.
                page.route("**/api/check", lambda route: route.fulfill(status=200, json={"ok": True}))
                page.get_by_test_id("check-connection").click()
                page.get_by_test_id("provider-status").wait_for(state="visible", timeout=20_000)
                status = page.get_by_test_id("provider-status").inner_text().strip()
                assert status and "fail" not in status.lower(), f"unexpected check result: {status!r}"
                page.unroute("**/api/check")
                report["connection_check"] = status

                assert not external, f"the browser left this machine: {external}"
                page.screenshot(path=str(output / "provider-settings.png"), full_page=True)
                context.close()
                browser.close()
            # The host holds its data files open, so it stops before the
            # temporary profile is removed.
            host.stop()
            report["result"] = "passed"
    except Exception as error:
        report["result"] = "failed"
        report["error"] = f"{type(error).__name__}: {error}"
    finally:
        if host is not None:
            host.stop()
    (output / "settings-ui-result.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", required=True, type=Path)
    parser.add_argument("--output-dir", type=Path, default=Path("build/settings-ui"))
    args = parser.parse_args()
    report = run(args.exe.resolve(strict=True), args.output_dir.resolve())
    print(json.dumps({"result": report["result"], "report": str(args.output_dir / "settings-ui-result.json")}, indent=2))
    return 0 if report["result"] == "passed" and not report.get("error") else 1


if __name__ == "__main__":
    raise SystemExit(main())
