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
from contextlib import nullcontext
from pathlib import Path
import shutil
import tempfile
import time

from desktop import api_json, sync_playwright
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


def assert_provider_settings_surface(page, lang: str) -> None:
    workspace_title = "Workspace settings" if lang == "en" else "工作区设置"
    ai_title = "AI services" if lang == "en" else "AI 服务"
    previous_service_label = "AI service" if lang == "en" else "AI 服务"
    provider_label = "Provider" if lang == "en" else "服务提供商"
    assert page.get_by_text(workspace_title, exact=True).count() == 1
    assert page.locator(".settings-eyebrow").count() == 0, "the duplicate workspace eyebrow remains"
    assert page.get_by_role("heading", name=ai_title, exact=True).count() == 1
    provider = page.get_by_test_id("provider-settings")
    assert provider.get_by_text(previous_service_label, exact=True).count() == 0, (
        "the redundant AI service heading remains in provider settings"
    )
    assert page.get_by_role("group", name=provider_label, exact=True).count() == 1, (
        f"the provider selector is not accessible as {provider_label!r}"
    )
    assert page.get_by_test_id("save-settings").count() == 1, "the save action is missing"


def navigation_colors(button, expected: dict | None = None, timeout_ms: int = 8_000) -> dict:
    """Return navigation colours once they are settled, opaque and stable.

    The navigation colours animate for 120ms, so an immediate read can catch a
    transparent or half interpolated value. The style is sampled again on every
    animation frame until the colours stop changing, no transition is still
    running, both colours are fully opaque and the expectation holds.
    """
    return button.evaluate(
        """(element, options) => new Promise((resolve, reject) => {
          const parse = value => {
            const parts = value.match(/[\\d.]+/g);
            if (!parts || parts.length < 3) return null;
            const values = parts.slice(0, 3).map(Number);
            return {
              values,
              channels: values.map(value => {
                const channel = value / 255;
                return channel <= 0.04045
                  ? channel / 12.92
                  : ((channel + 0.055) / 1.055) ** 2.4;
              }),
              alpha: parts.length > 3 ? Number(parts[3]) : 1,
            };
          };
          const toHex = values => "#" + values.map(value =>
            Math.round(value).toString(16).padStart(2, "0")).join("");
          const luminance = channels =>
            0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
          const read = () => {
            const style = getComputedStyle(element);
            const foreground = parse(style.color);
            const background = parse(style.backgroundColor);
            if (!foreground || !background) return null;
            return { style, foreground, background };
          };
          const started = performance.now();
          let previous = null;
          let last = null;
          let watchdog = null;
          const fail = reason => {
            if (watchdog !== null) clearTimeout(watchdog);
            reject(new Error(reason + "; last sample " + JSON.stringify(last)));
          };
          watchdog = setTimeout(
            () => fail("navigation colours did not settle in time"),
            options.timeout + 500,
          );
          const step = () => {
            const current = read();
            if (!current) {
              requestAnimationFrame(step);
              return;
            }
            last = {
              foreground: current.style.color,
              background: current.style.backgroundColor,
              foregroundHex: toHex(current.foreground.values),
              backgroundHex: toHex(current.background.values),
              foregroundAlpha: current.foreground.alpha,
              backgroundAlpha: current.background.alpha,
            };
            const opaque = current.foreground.alpha === 1 && current.background.alpha === 1;
            const stable = previous
              && previous.foreground === current.style.color
              && previous.background === current.style.backgroundColor;
            previous = last;
            const animating = typeof element.getAnimations === "function"
              && element.getAnimations().some(animation => animation.playState === "running");
            const elapsed = performance.now() - started;
            const expectation = options.expected;
            const matches = !expectation
              || (last.foregroundHex === expectation.foreground
                && last.backgroundHex === expectation.background);
            if (opaque && stable && matches && !animating && elapsed >= options.settle) {
              const foregroundLuminance = luminance(current.foreground.channels);
              const backgroundLuminance = luminance(current.background.channels);
              const lighter = Math.max(foregroundLuminance, backgroundLuminance);
              const darker = Math.min(foregroundLuminance, backgroundLuminance);
              clearTimeout(watchdog);
              resolve({
                foreground: current.style.color,
                background: current.style.backgroundColor,
                foregroundHex: last.foregroundHex,
                backgroundHex: last.backgroundHex,
                foregroundAlpha: current.foreground.alpha,
                backgroundAlpha: current.background.alpha,
                contrast: (lighter + 0.05) / (darker + 0.05),
              });
              return;
            }
            if (elapsed > options.timeout) {
              fail("navigation colours did not settle");
              return;
            }
            requestAnimationFrame(step);
          };
          requestAnimationFrame(step);
        })""",
        {"expected": expected, "timeout": timeout_ms, "settle": 160},
    )


def run(exe: Path, output: Path) -> dict:
    report = {"result": "failed", "scope": "synthetic settings; isolated host/profile; localhost only; no provider calls"}
    output.mkdir(parents=True, exist_ok=True)
    root = Path(tempfile.mkdtemp(prefix="lile-settings-ui-"))
    host = None
    external: list[str] = []

    def track_page(page) -> None:
        page.on("request", lambda request: external.append(request.url)
                if not request.url.startswith(("http://127.0.0.1", "http://localhost", "data:", "blob:"))
                else None)

    try:
        with nullcontext(str(root)) as temporary:
            root = Path(temporary)
            data = root / "data"
            home = root / "profile"
            data.mkdir()
            home.mkdir()
            host = Host(exe, data, home, root / "host.log")
            base = host.start()
            bearer = host.bearer
            token = host.token()
            fixture_dir = root / "fixture-workspace"
            fixture_dir.mkdir()
            (fixture_dir / "fixture.txt").write_text("settings UI fixture", encoding="utf-8")
            fixture_workspace = api_json(base, "/api/workspaces", bearer, {"path": str(fixture_dir)})
            fixture_workspace_id = fixture_workspace.get("id")
            assert fixture_workspace_id, f"fixture workspace was not created: {fixture_workspace}"
            with sync_playwright() as playwright:
                browser, browser_name = launch_browser(playwright)
                report["browser"] = browser_name
                context = browser.new_context(viewport={"width": 1400, "height": 950})
                context.add_init_script("localStorage.setItem('lile-lang','en')")
                page = context.new_page()
                page.set_default_timeout(20_000)
                track_page(page)
                open_settings(page, base, token)
                page.get_by_test_id("settings-section-ai").click()
                assert_provider_settings_surface(page, "en")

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
                assert fixture_workspace_id in {item.get("id") for item in payload.get("workspaces", [])}, (
                    "fixture workspace was not present after settings save")
                provider_file = host.data / "provider.json"
                assert OPENROUTER_KEY in provider_file.read_text(encoding="utf-8"), (
                    "Remember did not persist the synthetic key in the isolated profile")

                context.close()
                base = host.restart()
                bearer = host.bearer
                context = browser.new_context(viewport={"width": 1400, "height": 950})
                context.add_init_script("localStorage.setItem('lile-lang','en')")
                page = context.new_page()
                page.set_default_timeout(20_000)
                track_page(page)
                open_settings(page, base, host.token())
                payload = wait_for_state(
                    base,
                    bearer,
                    lambda state: (saved_config(state) or {}).get("provider") == "openrouter"
                    and fixture_workspace_id in {item.get("id") for item in state.get("workspaces", [])},
                )
                config = saved_config(payload)
                assert config.get("model") == "@preset/auto", config
                assert config.get("remember") is True, config
                assert "key" not in config and OPENROUTER_KEY not in repr(payload), (
                    "reopened state exposed the synthetic key")
                assert page.get_by_test_id("provider-model").input_value() == "@preset/auto"
                assert page.get_by_test_id("provider-remember").is_checked()
                assert page.get_by_test_id("provider-key").input_value() == "", (
                    "the saved key was returned to the browser after reopen")
                report["save_reopen"] = {
                    "provider": config.get("provider"),
                    "model": config.get("model"),
                    "remember": config.get("remember"),
                    "key_returned": False,
                    "fixture_workspace_persisted": True,
                }

                check_calls: list[str] = []
                key_check_count = 0

                def mock_check(route) -> None:
                    nonlocal key_check_count
                    url = route.request.url
                    query = url.split("?", 1)[1] if "?" in url else ""
                    check_calls.append(query)
                    if query == "mode=key":
                        key_check_count += 1
                        if key_check_count == 1:
                            route.fulfill(status=401, json={"error": "key rejected", "code": "unauthorized"})
                        else:
                            route.fulfill(status=200, json={"ok": True})
                    else:
                        route.fulfill(
                            status=400,
                            json={"error": "model rejected", "code": "model", "upstreamStatus": 400},
                        )

                page.route("**/api/check*", mock_check)
                with page.expect_response(lambda response: response.url.endswith("/api/check?mode=key")):
                    page.get_by_test_id("check-connection").click()
                page.wait_for_function(
                    "expected => document.querySelector('[data-testid=provider-status]')?.textContent?.includes(expected) === true",
                    arg="The API key was rejected",
                )
                key_error = page.get_by_test_id("provider-status").inner_text()
                assert "model test failed" not in key_error.lower(), key_error

                with page.expect_response(lambda response: response.url.endswith("/api/check")):
                    page.get_by_test_id("test-model").click()
                page.wait_for_function(
                    "expected => document.querySelector('[data-testid=provider-status]')?.textContent?.includes(expected) === true",
                    arg="The model test failed",
                )
                model_error = page.get_by_test_id("provider-status").inner_text()
                assert "API key was rejected" not in model_error, model_error

                with page.expect_response(lambda response: response.url.endswith("/api/check?mode=key")):
                    page.get_by_test_id("check-connection").click()
                page.wait_for_function(
                    "expected => document.querySelector('[data-testid=provider-status]')?.textContent?.includes(expected) === true",
                    arg="API key verified; no model was called.",
                )
                assert check_calls == ["mode=key", "", "mode=key"], check_calls
                assert OPENROUTER_KEY in provider_file.read_text(encoding="utf-8"), (
                    "saving before key verification discarded the remembered key")
                report["verification_checks"] = {
                    "requests": check_calls,
                    "key_error": key_error,
                    "model_error": model_error,
                    "key_success": page.get_by_test_id("provider-status").inner_text(),
                }
                page.unroute("**/api/check*", mock_check)

                # Every destination restricts the agents it can serve.
                page.get_by_test_id("settings-section-general").click()
                assert engine_ids(page) == {"engine-claude", "engine-codex"}, engine_ids(page)
                page.get_by_test_id("settings-section-ai").click()
                page.get_by_test_id("provider-openai").click()
                page.get_by_test_id("settings-section-general").click()
                assert engine_ids(page) == {"engine-codex"}, engine_ids(page)
                # A new destination never keeps the remembered credential.
                page.get_by_test_id("settings-section-ai").click()
                assert not page.get_by_test_id("provider-remember").is_checked(), (
                    "the new destination kept the remembered credential")
                page.get_by_test_id("provider-anthropic").click()
                page.get_by_test_id("settings-section-general").click()
                assert engine_ids(page) == {"engine-claude"}, engine_ids(page)
                page.get_by_test_id("settings-section-ai").click()
                page.get_by_test_id("provider-openrouter").click()
                page.get_by_test_id("settings-section-general").click()
                assert engine_ids(page) == {"engine-claude", "engine-codex"}, engine_ids(page)
                page.get_by_test_id("settings-section-ai").click()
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
                page.route("**/api/check*", lambda route: route.fulfill(status=200, json={"ok": True}))
                page.get_by_test_id("check-connection").click()
                page.get_by_test_id("provider-status").wait_for(state="visible", timeout=20_000)
                status = page.get_by_test_id("provider-status").inner_text().strip()
                assert status and "fail" not in status.lower(), f"unexpected check result: {status!r}"
                page.unroute("**/api/check*")
                report["connection_check"] = status

                fill_settings(page, provider="openrouter", model="@preset/auto",
                              key=OPENROUTER_KEY, remember=True)
                save_settings(page, base)
                payload = wait_for_state(
                    base,
                    bearer,
                    lambda state: (saved_config(state) or {}).get("provider") == "openrouter"
                    and (saved_config(state) or {}).get("model") == "@preset/auto",
                )

                context_zh = browser.new_context(
                    viewport={"width": 1280, "height": 900}, device_scale_factor=1.5,
                )
                context_zh.add_init_script(
                    "localStorage.setItem('lile-lang','zh'); localStorage.setItem('lile-theme','light')"
                )
                page_zh = context_zh.new_page()
                page_zh.set_default_timeout(20_000)
                track_page(page_zh)
                open_settings(page_zh, base, host.token())
                page_zh.get_by_test_id("settings-section-ai").click()
                assert_provider_settings_surface(page_zh, "zh")
                assert page_zh.evaluate("window.devicePixelRatio") == 1.5
                assert page_zh.get_by_test_id("provider-model").input_value() == "@preset/auto"
                page_zh.screenshot(path=str(output / "settings-zh-150.png"), full_page=True)
                light_background = page_zh.locator(".app-shell").evaluate(
                    "element => getComputedStyle(element).getPropertyValue('--bg').trim()"
                )
                page_zh.set_viewport_size({"width": 390, "height": 844})
                page_zh.wait_for_timeout(150)
                narrow_overflow = page_zh.locator(".provider-settings").evaluate(
                    "element => element.scrollWidth > element.clientWidth"
                )
                page_zh.screenshot(path=str(output / "settings-zh-narrow.png"), full_page=True)
                assert not narrow_overflow, "narrow Chinese provider settings overflow horizontally"

                page.get_by_test_id("settings-section-general").click()
                page.get_by_test_id("language-en").click()
                page.get_by_role("button", name="Dark").click()
                page.get_by_test_id("settings-section-ai").click()
                dark_background = page.locator(".app-shell").evaluate(
                    "element => getComputedStyle(element).getPropertyValue('--bg').trim()"
                )
                assert dark_background and dark_background != light_background, (
                    f"English dark theme did not change the app background: {dark_background!r}"
                )
                page.mouse.move(0, 0)
                selected_nav = page.locator('.settings-nav button[aria-current="page"]')
                selected_colors = navigation_colors(selected_nav)
                assert selected_nav.get_attribute("data-testid") == "settings-section-ai"
                assert selected_colors["contrast"] >= 4.5, (
                    f"dark selected navigation contrast is low: {selected_colors!r}"
                )
                assert selected_colors["foregroundAlpha"] == 1 and selected_colors["backgroundAlpha"] == 1, (
                    f"dark selected navigation colours are not opaque: {selected_colors!r}"
                )
                page.screenshot(path=str(output / "settings-en-dark.png"), full_page=True)
                page.get_by_test_id("settings-section-general").hover()
                hover_nav = page.get_by_test_id("settings-section-general")
                assert hover_nav.evaluate("element => element.matches(':hover')")
                hover_colors = navigation_colors(
                    hover_nav,
                    expected={"foreground": "#f5f7fa", "background": "#242a33"},
                )
                assert page.get_by_test_id("settings-section-ai").get_attribute("aria-current") == "page"
                assert hover_colors["contrast"] >= 4.5, (
                    f"dark hovered navigation contrast is low: {hover_colors!r}"
                )
                nav_background = page.locator(".settings-nav").evaluate(
                    "element => getComputedStyle(element).backgroundColor"
                )
                assert hover_colors["background"] != nav_background, (
                    "dark hover background does not distinguish the navigation item"
                )
                page.screenshot(path=str(output / "settings-en-dark-hover.png"), full_page=True)
                report["dark_navigation"] = {
                    "selected": selected_colors,
                    "hover": hover_colors,
                }
                report["screenshots"] = [
                    str(output / "settings-zh-150.png"),
                    str(output / "settings-zh-narrow.png"),
                    str(output / "settings-en-dark.png"),
                    str(output / "settings-en-dark-hover.png"),
                ]

                assert not external, f"the browser left this machine: {external}"
                page.screenshot(path=str(output / "provider-settings.png"), full_page=True)
            report["result"] = "passed"
    except Exception as error:
        report["result"] = "failed"
        report["error"] = f"{type(error).__name__}: {error}"
    finally:
        if host is not None:
            try:
                host.stop()
            except Exception as error:
                report["result"] = "failed"
                report["stop_error"] = f"{type(error).__name__}: {error}"
            report["host_stop_history"] = list(host.stop_history)
        safe_to_clean = host is None or (
            host.process is None
            and host.stop_mode in ("not_started", "graceful")
            and all(item.get("mode") == "graceful" for item in host.stop_history)
        )
        if safe_to_clean:
            try:
                target = root.resolve()
                temp_base = Path(tempfile.gettempdir()).resolve()
                if target.parent != temp_base or not target.name.startswith("lile-settings-ui-"):
                    raise RuntimeError(f"refusing to clean unexpected temp profile: {target}")
                shutil.rmtree(target)
                report["temp_profile_cleaned"] = True
            except Exception as error:
                report["result"] = "failed"
                report["cleanup_error"] = f"{type(error).__name__}: {error}"
                report["retained_temp_dir"] = str(root)
        else:
            report["result"] = "failed"
            report["retained_temp_dir"] = str(root)
            report["cleanup_error"] = "host shutdown was not proven graceful"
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
