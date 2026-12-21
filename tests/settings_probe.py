"""Shared helpers for the provider settings checks.

The settings modal is the only place where a credential is typed. These
helpers open it, fill it, save it and read the saved state back from the
local host. Every credential used here is synthetic and no provider endpoint
is ever contacted.
"""
from __future__ import annotations

import shutil
import time
from pathlib import Path

from core_host import local_bearer, reserve_port, start_host, stop_host, wait_ready
from desktop import api_json

# Synthetic credentials. They are not valid anywhere and are never sent out.
OPENROUTER_KEY = "sk-or-v1-" + "ed" * 32
CUSTOM_KEY = "sk-test-" + "ab" * 16


def launch_browser(playwright):
    """Start a headless browser, preferring Playwright Chromium."""
    try:
        return playwright.chromium.launch(headless=True), "Playwright Chromium"
    except Exception:
        candidates = [shutil.which("msedge"),
                      r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                      r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                      shutil.which("chrome")]
        executable = next((Path(item) for item in candidates if item and Path(item).is_file()), None)
        if executable is None:
            raise RuntimeError("Playwright Chromium and local Edge/Chrome are unavailable")
        return playwright.chromium.launch(headless=True, executable_path=str(executable)), str(executable)


class Host:
    """A disposable local host with its own data directory and user profile."""

    def __init__(self, exe: Path, data: Path, home: Path, log: Path):
        self.exe = exe
        self.data = data
        self.home = home
        self.log = log
        self.process = None
        self.base = ""
        self.port = 0

    def start(self) -> str:
        self.port = reserve_port()
        self.base = f"http://127.0.0.1:{self.port}"
        self.process = start_host(self.exe, self.data, self.port, self.log, self.home)
        wait_ready(self.base, self.process, self.data)
        return self.base

    def stop(self) -> None:
        if self.process is not None:
            stop_host(self.process)
            self.process = None

    def restart(self) -> str:
        self.stop()
        return self.start()

    @property
    def bearer(self) -> str:
        return local_bearer(self.data)

    def token(self) -> str:
        return api_json(self.base, "/api/bootstrap", self.bearer, {})["token"]

    def state(self) -> dict:
        return api_json(self.base, "/api/state?diagnostics=1", self.bearer)

    def data_files(self) -> list[Path]:
        return [path for path in self.data.rglob("*") if path.is_file()]


def saved_config(payload: dict) -> dict:
    """Return the saved provider configuration from a state payload."""
    settings = payload.get("settings")
    if not isinstance(settings, dict):
        return {}
    config = settings.get("config")
    if isinstance(config, dict):
        return config
    return {key: value for key, value in settings.items() if key != "legacyKey"}


def legacy_key(payload: dict) -> bool:
    settings = payload.get("settings")
    if isinstance(settings, dict) and settings.get("legacyKey") is True:
        return True
    return payload.get("legacyKey") is True


def open_settings(page, base: str, token: str) -> None:
    page.goto(f"{base}/#local={token}", wait_until="domcontentloaded", timeout=20_000)
    page.locator(".app-shell").wait_for(state="visible", timeout=20_000)
    # The modal may still be open from an earlier step.
    if not page.get_by_test_id("provider-settings").count():
        page.get_by_test_id("open-settings").click()
    page.get_by_test_id("provider-settings").wait_for(state="visible", timeout=15_000)


def toggle(page, test_id: str, wanted: bool) -> None:
    """Set a checkbox. A control that is disabled is never clicked."""
    box = page.get_by_test_id(test_id)
    box.wait_for(state="visible", timeout=10_000)
    if box.is_disabled():
        # A disabled control keeps its state, so it is only accepted when it
        # already holds the wanted value.
        if box.is_checked() == wanted:
            return
        raise AssertionError(f"{test_id} is disabled and cannot be set to {wanted}")
    if box.is_checked() != wanted:
        box.click()
    if box.is_checked() != wanted:
        raise AssertionError(f"{test_id} did not become {wanted}")


def fill_settings(page, provider=None, base_url=None, model=None, protocol=None,
                  auth=None, key=None, remember=None, no_auth=None) -> None:
    """Fill the provider settings form without saving it."""
    if provider is not None:
        page.get_by_test_id(f"provider-{provider}").click()
    if base_url is not None:
        page.get_by_test_id("provider-base-url").fill(base_url)
    if model is not None:
        page.get_by_test_id("provider-model").fill(model)
    if protocol is not None:
        page.get_by_test_id("provider-protocol").select_option(protocol)
    if auth is not None:
        page.get_by_test_id("provider-auth").select_option(auth)
    if no_auth is not None:
        toggle(page, "provider-no-auth", no_auth)
    if remember is not None:
        toggle(page, "provider-remember", remember)
    if key is not None:
        page.get_by_test_id("provider-key").fill(key)


def problems(page) -> str:
    listing = page.get_by_test_id("provider-problems")
    if not listing.count():
        return ""
    return listing.inner_text().strip()


def save_settings(page, base: str) -> None:
    """Save the settings form and wait for the local host to accept it."""
    button = page.get_by_test_id("save-settings")
    button.wait_for(state="visible", timeout=10_000)
    if button.is_disabled():
        raise AssertionError(f"the save button is disabled: {problems(page)}")
    with page.expect_response(
        lambda response: response.url.endswith("/api/settings")
        and response.request.method == "POST",
        timeout=20_000,
    ) as event:
        button.click()
    response = event.value
    if not response.ok:
        raise AssertionError(f"saving the settings failed with HTTP {response.status}")


def wait_for_state(base: str, bearer: str, predicate, timeout: float = 15.0) -> dict:
    """Wait until the host reports a state that satisfies the predicate."""
    deadline = time.monotonic() + timeout
    payload = {}
    while time.monotonic() < deadline:
        payload = api_json(base, "/api/state?diagnostics=1", bearer)
        if predicate(payload):
            return payload
        time.sleep(0.2)
    raise AssertionError(f"the host state never satisfied the expectation: {payload}")


def contains_secret(payload, secret: str) -> bool:
    return secret in repr(payload)
