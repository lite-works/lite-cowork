"""Exercise the local credential import with a synthetic key and an empty profile."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from desktop import api_json, reserve_port, sync_playwright, wait_server

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "admin"))
from encrypt import encrypt


def check(exe, data):
    port = reserve_port()
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "LILE_DATA_DIR": str(data)}
    env.pop("OPENROUTER_API_KEY", None)
    proc = subprocess.Popen([exe, "serve", "--port", str(port)], env=env,
                            creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        wait_server(url, proc, data / "host.log")
        cli = (data / "local.token").read_text().strip()
        token = api_json(url, "/api/bootstrap", cli, {})["token"]
        raw = "sk-or-v1-" + "ed" * 32
        password = "temporary-" + os.urandom(12).hex()
        cipher, recovery = encrypt(raw, password)
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel="msedge", headless=True)
            page = browser.new_page(viewport={"width": 1350, "height": 900})
            page.set_default_timeout(18000)
            page.goto(url + "/#local=" + token)
            page.get_by_test_id("open-settings").click()
            page.locator(".key-import summary").click()
            form = page.locator(".key-import-body")
            field = form.locator('input[placeholder^="sk-bar-"]')
            field.fill(raw)
            form.locator("input[type=file]").set_input_files({
                "name": "demo.recovery.json", "mimeType": "application/json",
                "buffer": json.dumps(recovery).encode()})
            form.get_by_text("demo.recovery.json", exact=True).wait_for()
            button = form.locator("button").last
            sent = []
            page.on("request", lambda r: sent.append(r.url) if r.url.endswith("/api/settings") else None)
            if button.is_enabled():
                button.click()
                page.wait_for_timeout(250)
            assert not sent and form.is_visible(), "plaintext key reached the network"
            assert not (data / "openrouter.dpapi").exists()
            field.fill(cipher)
            for attempt, valid in [("wrong", False), (password, True)]:
                form.locator('input[type=password]').fill(attempt)
                with page.expect_response(url + "/api/settings") as event:
                    button.click()
                assert event.value.ok == valid
                diagnostic_state = api_json(url, "/api/state?diagnostics=1", cli)
                assert diagnostic_state["ready"] == valid, f"vault readiness mismatch after {'valid' if valid else 'invalid'} import"
            form.wait_for(state="hidden")
            cache = (data / "openrouter.dpapi").read_bytes()
            assert cache and raw.encode() not in cache
            stored = page.evaluate("JSON.stringify([localStorage,sessionStorage])")
            assert all(value not in stored for value in (raw, cipher, password))
            browser.close()
        print("PASS encrypted import, wrong password, protected cache and browser storage")
    finally:
        try:
            api_json(url, "/api/stop", cli, {})
        except Exception:
            proc.terminate()
        proc.wait(timeout=15)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", required=True, type=Path)
    with tempfile.TemporaryDirectory(prefix="lile-key-test-") as temp:
        check(parser.parse_args().exe.resolve(strict=True), Path(temp))
