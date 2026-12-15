"""Exercise the credential lifecycle of the local provider settings.

A key is typed once in the settings modal. This check proves that a key kept
for the current session only never reaches the disk, that the destination
itself stays known after a restart, that a remembered key survives a restart
of the host and that removing the saved key removes it everywhere. A service
that needs no credential is usable without one. Every credential is synthetic
and no provider endpoint is called.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile
import traceback

from desktop import sync_playwright
from settings_probe import (
    OPENROUTER_KEY,
    Host,
    fill_settings,
    launch_browser,
    open_settings,
    save_settings,
    saved_config,
    wait_for_state,
)

# The destination metadata that is kept on this computer even when no
# credential is stored.
METADATA_MARKER = '"provider": "openrouter"'


def secret_in_files(root: Path, secret: str) -> list:
    """Return the files under root that hold the credential."""
    hits = []
    if not root.exists():
        return hits
    for path in root.rglob("*"):
        if not path.is_file():
            continue
        try:
            data = path.read_bytes()
        except OSError:
            continue
        if secret.encode("utf-8") in data:
            hits.append(str(path))
    return hits


def metadata_in_files(root: Path, marker: str) -> list:
    """Return the files under root that hold the destination metadata."""
    hits = []
    if not root.exists():
        return hits
    for path in root.rglob("*"):
        if not path.is_file():
            continue
        try:
            data = path.read_bytes()
        except OSError:
            continue
        if marker.encode("utf-8") in data:
            hits.append(str(path))
    return hits


def doctor(exe: Path, data: Path, port: int) -> dict:
    """Ask the command how this computer sees the provider settings."""
    env = os.environ.copy()
    env["LILE_DATA_DIR"] = str(data)
    env["LILE_PORT"] = str(port)
    for name in ("OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"):
        env.pop(name, None)
    result = subprocess.run(
        [str(exe), "doctor", "--json"],
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    if result.returncode != 0:
        raise AssertionError(f"doctor failed with {result.returncode}: {result.stderr.strip()}")
    return json.loads(result.stdout)


def clear_the_key(page) -> None:
    """Remove the saved key through the settings modal."""
    with page.expect_response(
        lambda response: response.url.endswith("/api/settings")
        and response.request.method == "DELETE",
        timeout=20_000,
    ) as event:
        page.get_by_test_id("clear-key").click()
        try:
            page.get_by_test_id("clear-key-confirm-yes").wait_for(state="visible", timeout=3_000)
            page.get_by_test_id("clear-key-confirm-yes").click()
        except Exception:
            # The request was already sent without a confirmation.
            pass
    assert event.value.ok, f"clearing the key failed with HTTP {event.value.status}"


def run(exe: Path, output: Path) -> dict:
    report = {"result": "failed", "scope": "synthetic key; isolated host/profile; localhost only; no provider calls"}
    output.mkdir(parents=True, exist_ok=True)
    host = None
    try:
        with tempfile.TemporaryDirectory(prefix="lile-credential-ui-") as temporary:
            root = Path(temporary)
            data = root / "data"
            home = root / "profile"
            data.mkdir()
            home.mkdir()
            host = Host(exe, data, home, root / "host.log")
            try:
                base = host.start()
                bearer = host.bearer
                with sync_playwright() as playwright:
                    browser, browser_name = launch_browser(playwright)
                    report["browser"] = browser_name
                    context = browser.new_context(viewport={"width": 1400, "height": 950})
                    context.add_init_script("localStorage.setItem('lile-lang','en')")
                    page = context.new_page()
                    page.set_default_timeout(20_000)
                    open_settings(page, base, host.token())

                    # A key kept for this session only is never written to disk.
                    fill_settings(page, provider="openrouter", model="@preset/auto",
                                  key=OPENROUTER_KEY, remember=False)
                    save_settings(page, base)
                    payload = wait_for_state(base, bearer, lambda state: state.get("ready") is True)
                    config = saved_config(payload)
                    assert config.get("provider") == "openrouter", config
                    assert "key" not in config, f"the state exposed the credential: {config}"
                    assert OPENROUTER_KEY not in repr(payload), "the state exposed the credential"
                    assert not secret_in_files(data, OPENROUTER_KEY), (
                        "a session only key reached the data directory")
                    assert not secret_in_files(home, OPENROUTER_KEY), (
                        "a session only key reached the user profile")
                    stored = page.evaluate("JSON.stringify([localStorage,sessionStorage])")
                    assert OPENROUTER_KEY not in stored, "the key reached the browser storage"
                    # The legacy cache is inert. Its notice is welcome but not required.
                    report["legacy_notice"] = page.get_by_test_id("legacy-key-notice").count() > 0
                    state = doctor(exe, data, host.port)
                    assert state.get("persisted") is False, state
                    assert state.get("session") is True, state
                    assert state.get("key") is True, state
                    assert state.get("configured") is True, state
                    report["session_only"] = "the key is held in memory only"

                    # A restart keeps the destination but drops the key that was
                    # not remembered.
                    base = host.restart()
                    bearer = host.bearer
                    payload = wait_for_state(base, bearer, lambda state: state.get("ready") is False)
                    config = saved_config(payload)
                    assert config.get("provider") == "openrouter", config
                    assert config.get("model") == "@preset/auto", config
                    assert "key" not in config, f"the state exposed the credential: {config}"
                    assert OPENROUTER_KEY not in repr(payload), "the state exposed the credential"
                    assert not secret_in_files(data, OPENROUTER_KEY), (
                        "a session only key survived the restart on disk")
                    # The destination is kept on this computer, the key is not.
                    assert metadata_in_files(data, METADATA_MARKER), (
                        "the destination was not kept after the restart")
                    state = doctor(exe, data, host.port)
                    assert state.get("persisted") is False, state
                    assert state.get("session") is False, state
                    assert state.get("key") is False, state
                    assert state.get("configured") is True, state
                    report["session_only_restart"] = "the destination stays, the key is gone"

                    # A remembered key is still there after the restart.
                    open_settings(page, base, host.token())
                    fill_settings(page, provider="openrouter", model="@preset/auto",
                                  key=OPENROUTER_KEY, remember=True)
                    save_settings(page, base)
                    payload = wait_for_state(base, bearer, lambda state: state.get("ready") is True)
                    assert saved_config(payload).get("remember") is True, saved_config(payload)
                    base = host.restart()
                    bearer = host.bearer
                    payload = wait_for_state(base, bearer, lambda state: state.get("ready") is True)
                    config = saved_config(payload)
                    assert config.get("provider") == "openrouter", config
                    assert config.get("model") == "@preset/auto", config
                    assert config.get("remember") is True, config
                    assert "key" not in config, f"the state exposed the credential: {config}"
                    assert OPENROUTER_KEY not in repr(payload), "the state exposed the credential"
                    assert secret_in_files(data, OPENROUTER_KEY), (
                        "a remembered key was not stored on this computer")
                    state = doctor(exe, data, host.port)
                    assert state.get("persisted") is True, state
                    assert state.get("session") is True, state
                    assert state.get("key") is True, state
                    report["remembered"] = "the remembered settings survive the restart"

                    # Removing the saved key removes it everywhere.
                    open_settings(page, base, host.token())
                    clear_the_key(page)
                    payload = wait_for_state(base, bearer, lambda state: state.get("ready") is False)
                    assert OPENROUTER_KEY not in repr(payload), "the state exposed the credential"
                    assert not secret_in_files(data, OPENROUTER_KEY), (
                        "the removed key is still stored in the data directory")
                    assert not secret_in_files(home, OPENROUTER_KEY), (
                        "the removed key is still stored in the user profile")
                    assert not metadata_in_files(data, METADATA_MARKER), (
                        "the removed destination is still stored in the data directory")
                    state = doctor(exe, data, host.port)
                    assert state.get("persisted") is False, state
                    assert state.get("session") is False, state
                    assert state.get("configured") is False, state
                    report["cleared"] = "the saved key and its destination are gone"

                    # A service that needs no credential is usable without one.
                    open_settings(page, base, host.token())
                    fill_settings(page, provider="openai", base_url="http://127.0.0.1:11434/v1",
                                  model="local-model", no_auth=True, remember=False)
                    # A new destination never keeps the remembered credential, and
                    # a service without a credential cannot be remembered at all.
                    remember = page.get_by_test_id("provider-remember")
                    assert not remember.is_checked(), (
                        "the new destination kept the remembered credential")
                    assert remember.is_disabled(), (
                        "a service without a credential can still be remembered")
                    save_settings(page, base)
                    payload = wait_for_state(base, bearer,
                                             lambda state: (saved_config(state) or {}).get("noAuth") is True)
                    config = saved_config(payload)
                    assert payload.get("ready") is True, payload
                    assert config.get("provider") == "openai", config
                    assert config.get("noAuth") is True, config
                    assert "key" not in config, f"the state exposed the credential: {config}"
                    state = doctor(exe, data, host.port)
                    assert state.get("key") is False, state
                    assert state.get("persisted") is False, state
                    assert state.get("session") is True, state
                    report["no_auth"] = "the service is usable without a credential"

                    page.screenshot(path=str(output / "credential-settings.png"), full_page=True)
                    context.close()
                    browser.close()
            finally:
                # The host holds its data files open, so it stops before the
                # temporary profile is removed.
                host.stop()
            report["result"] = "passed"
    except Exception as error:
        report["result"] = "failed"
        report["error"] = f"{type(error).__name__}: {error}"
        report["traceback"] = traceback.format_exc()
    finally:
        if host is not None:
            host.stop()
    (output / "credential-ui-result.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", required=True, type=Path)
    parser.add_argument("--output-dir", type=Path, default=Path("build/credential-ui"))
    args = parser.parse_args()
    report = run(args.exe.resolve(strict=True), args.output_dir.resolve())
    print(json.dumps({"result": report["result"],
                      "report": str(args.output_dir / "credential-ui-result.json")}, indent=2))
    return 0 if report["result"] == "passed" and not report.get("error") else 1


if __name__ == "__main__":
    raise SystemExit(main())
