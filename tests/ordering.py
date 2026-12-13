"""Opt-in Windows ordering parity check. Uses synthetic fixtures and a paid AI service verification.

Run with --exe PATH --live. The disposable profile receives only the existing
DPAPI-protected credential cache; the local bearer and browser session stay in
memory and are never printed. AI service verification performs a short connection check. No report data is sent to the model.
"""

import argparse
import base64
from contextlib import closing
import csv
import datetime as dt
import http.client
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
from http.cookies import SimpleCookie
from urllib.parse import urlsplit


UPSTREAM = Path(__file__).resolve().parent / "ordering"
DEFAULT_PACKAGE = Path(__file__).resolve().parents[1] / "installer" / "dist" / "Ordering.lileapp"
FIXTURES = (
    ("SYNTHETIC_Reorder_Riverbend.csv", "reorder"),
    ("SYNTHETIC_Other_Stores.csv", "reference"),
    ("SYNTHETIC_Current_Prices.csv", "current"),
    ("SYNTHETIC_Future_Prices.csv", "future"),
)
EXPECTED_PARITY = {
    "store": "Riverbend",
    "sku": "100101",
    "suggested_action": "transfer",
    "suggested_cases": 4,
    "reviewed_action": "buy",
    "reviewed_cases": 2,
}


class API:
    def __init__(self, base_url, cookie):
        parsed = urlsplit(base_url)
        self.host = parsed.netloc
        self.cookie = cookie
        self.origin = base_url

    def call(self, method, path, payload=None, content_type="application/json"):
        body = None if payload is None else (
            payload if isinstance(payload, bytes) else json.dumps(payload).encode("utf-8")
        )
        headers = {
            "Accept": "application/json",
            "Origin": self.origin,
            "Cookie": self.cookie,
        }
        if getattr(self,"csrf",None):
            headers["X-Cellar-Token"] = self.csrf
        if body is not None:
            headers["Content-Type"] = content_type
        conn = http.client.HTTPConnection(self.host, timeout=100)
        try:
            conn.request(method, path, body=body, headers=headers)
            response = conn.getresponse()
            return response.status, response.read(), response.getheaders()
        finally:
            conn.close()


def api_json(api, method, path, payload=None, expected=200):
    status, raw, _ = api.call(method, path, payload)
    if status != expected:
        raise RuntimeError(f"{method} {path}: expected HTTP {expected}, received {status} {raw[:130]!r}")
    try:
        result = json.loads(raw)
        if path == "/api/ordering/state":
            api.csrf = result["token"]
        return result
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"{method} {path}: response was not JSON") from exc


def reserve_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def wait_ready(base_url, process, data_dir):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError("Lile host exited before becoming ready")
        if (data_dir / "local.token").is_file():
            try:
                with closing(http.client.HTTPConnection("127.0.0.1", int(urlsplit(base_url).port), timeout=1)) as conn:
                    conn.request("GET", "/")
                    response = conn.getresponse()
                    response.read()
                    if response.status < 500:
                        return
            except OSError:
                pass
        time.sleep(0.1)
    raise RuntimeError("Lile host did not become ready")


def read_local_bearer(data_dir):
    # Kept only in memory for POST /api/bootstrap; never include it in an error.
    value = (data_dir / "local.token").read_text(encoding="utf-8").strip()
    if not value:
        raise RuntimeError("temporary local bearer was empty")
    return value


def install_package(base_url: str, local_bearer: str, package_path: Path) -> dict:
    """Install a signed Mini App with the host's authenticated local API."""
    package_path = Path(package_path).resolve(strict=True)
    parsed = urlsplit(base_url)
    body = package_path.read_bytes()
    conn = http.client.HTTPConnection(parsed.netloc, timeout=60)
    try:
        conn.request(
            "POST", "/api/miniapps", body=body,
            headers={
                "Authorization": f"Bearer {local_bearer}",
                "Content-Type": "application/octet-stream",
            },
        )
        response = conn.getresponse()
        raw = response.read()
        if response.status != 200:
            raise RuntimeError(f"POST /api/miniapps failed with HTTP {response.status}")
        try:
            manifest = json.loads(raw)
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise RuntimeError("POST /api/miniapps returned invalid JSON") from exc
        if not isinstance(manifest, dict) or manifest.get("id") != "ordering":
            raise RuntimeError("installed Mini App package did not identify as Ordering")
        return manifest
    finally:
        conn.close()


def installed_packages(base_url: str, local_bearer: str) -> list[dict]:
    """List installed Mini Apps through the authenticated local API."""
    parsed = urlsplit(base_url)
    conn = http.client.HTTPConnection(parsed.netloc, timeout=15)
    try:
        conn.request("GET", "/api/miniapps", headers={"Authorization": f"Bearer {local_bearer}"})
        response = conn.getresponse()
        raw = response.read()
        if response.status != 200:
            raise RuntimeError(f"GET /api/miniapps failed with HTTP {response.status}")
        try:
            apps = json.loads(raw).get("apps")
        except (UnicodeDecodeError, json.JSONDecodeError, AttributeError) as exc:
            raise RuntimeError("GET /api/miniapps returned invalid JSON") from exc
        if not isinstance(apps, list):
            raise RuntimeError("GET /api/miniapps omitted its app list")
        return apps
    finally:
        conn.close()


def browser_api(base_url, local_bearer):
    # Bootstrap uses the disposable CLI bearer. The one-use token is exchanged
    # immediately for a local browser session, matching the installed UI path.
    parsed = urlsplit(base_url)
    conn = http.client.HTTPConnection(parsed.netloc, timeout=15)
    try:
        conn.request(
            "POST", "/api/bootstrap", body=b"{}",
            headers={"Authorization": f"Bearer {local_bearer}", "Content-Type": "application/json"},
        )
        response = conn.getresponse()
        payload = json.loads(response.read())
        if response.status != 200 or not isinstance(payload.get("token"), str):
            raise RuntimeError(f"POST /api/bootstrap failed with HTTP {response.status}")
        bootstrap = payload["token"]
        conn.request(
            "POST", "/api/auth/local", body=json.dumps({"token": bootstrap}).encode("utf-8"),
            headers={
                "Origin": base_url,
                "Content-Type": "application/json",
            },
        )
        response = conn.getresponse()
        response.read()
        if response.status != 200:
            raise RuntimeError(f"POST /api/auth/local failed with HTTP {response.status}")
        cookie_header = next(
            (value for name, value in response.getheaders() if name.lower() == "set-cookie"),
            "",
        )
        cookies = SimpleCookie()
        cookies.load(cookie_header)
        session = cookies.get("lile_session")
        if not session:
            raise RuntimeError("local browser session cookie was not issued")
        return API(base_url, f"lile_session={session.value}")
    finally:
        conn.close()


def fresh_content(path):
    today = dt.date.today()
    content = path.read_text(encoding="utf-8-sig")
    # Match the upstream helper: retain date offsets while moving the fixed
    # synthetic pack's 2026-10-06 anchor to today.
    anchor = dt.date(2026, 10, 6)
    offset = (today - anchor).days
    import re

    def shift(match):
        date = dt.date.fromisoformat(match.group(0))
        return (date + dt.timedelta(days=offset)).isoformat()

    return re.sub(r"\b2026-\d{2}-\d{2}\b", shift, content)


def import_reports(api, fixture_dir):
    files = []
    for name, kind in FIXTURES:
        source = fixture_dir / name
        if not source.is_file():
            raise RuntimeError(f"upstream synthetic fixture is missing: {name}")
        content = fresh_content(source).encode("utf-8")
        files.append({"name": name, "kind": kind, "content": base64.b64encode(content).decode("ascii")})
    result = api_json(api, "POST", "/api/ordering/import", {"files": files})
    if not result.get("dataset"):
        raise RuntimeError("synthetic report import did not activate a dataset")


def assert_locked(state, phase):
    """Keep the legacy helper name while checking that AI stays disconnected."""
    if state.get("providerConnected") is not False or state.get("liveEnabled") is not False:
        raise RuntimeError(f"AI provider was unexpectedly connected {phase}")
    if state.get("allowUploadedReports") is not False:
        raise RuntimeError(f"uploaded-report permission was not off {phase}")


def start_host(exe, data_dir, port, log_path, isolated_home, *, installed_only=False):
    env = os.environ.copy()
    if installed_only:
        env["PATH"] = os.path.join(env["SYSTEMROOT"], "System32")
        env.pop("NODE_PATH", None)
        env.pop("NODE_OPTIONS", None)
    env["LILE_DATA_DIR"] = str(data_dir)
    env["LILE_PORT"] = str(port)
    env["USERPROFILE"] = str(isolated_home)
    env["HOME"] = str(isolated_home)
    env.pop("OPENROUTER_API_KEY", None)
    env.pop("BADLANDS_API_KEY", None)
    env.pop("OPENAI_API_KEY", None)
    env.pop("ANTHROPIC_API_KEY", None)
    env.pop("ANTHROPIC_AUTH_TOKEN", None)
    with log_path.open("ab") as log:
        return subprocess.Popen(
            [str(exe), "serve", "--port", str(port)],
            cwd=exe.parent if installed_only else None,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
            env=env,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )


def wait_stopped(process):
    try:
        process.wait(timeout=10)
    except subprocess.TimeoutExpired:
        process.terminate()
        process.wait(timeout=5)


def ordering_check(exe, source_profile, fixture_dir, analyze, package_path):
    with tempfile.TemporaryDirectory(prefix="lile-ordering-live-") as temporary:
        temp = Path(temporary)
        data_dir = temp / "profile"
        isolated_home = temp / "home"
        data_dir.mkdir()
        isolated_home.mkdir()
        log_path = temp / "host.log"
        port = reserve_port()
        base_url = f"http://127.0.0.1:{port}"
        process = start_host(exe, data_dir, port, log_path, isolated_home)
        try:
            wait_ready(base_url, process, data_dir)
            local_bearer = read_local_bearer(data_dir)
            package_manifest = install_package(base_url, local_bearer, package_path)
            api = browser_api(base_url, local_bearer)
            locked = api_json(api, "GET", "/api/ordering/state")
            assert_locked(locked, "before provider verification")
            if locked.get("workspaceReady") is not True:
                raise RuntimeError("local Ordering workspace was not ready before provider verification")
            if locked.get("dataset") is not None or locked.get("decisions") not in ({}, None):
                raise RuntimeError("fresh offline state was not empty")

            state = api_json(api, "GET", "/api/ordering/state")
            if state.get("allowUploadedReports") is not False:
                raise RuntimeError("uploaded-report permission was enabled by default")
            import_reports(api, fixture_dir)
            state = api_json(api, "GET", "/api/ordering/state")
            if state.get("allowUploadedReports") is not False:
                raise RuntimeError("import changed the default uploaded-report permission")
            settings = state.get("defaults")
            if not isinstance(settings, dict):
                raise RuntimeError("ordering state omitted calculation defaults")
            calculated = api_json(api, "POST", "/api/ordering/calculate", {
                "store": EXPECTED_PARITY["store"], "settings": settings,
            })
            rows = calculated.get("rows")
            if not isinstance(rows, list):
                raise RuntimeError("calculate response omitted rows")
            suggestion = next((row for row in rows if row.get("sku") == EXPECTED_PARITY["sku"]), None)
            if not suggestion or suggestion.get("action") != EXPECTED_PARITY["suggested_action"] or suggestion.get("cases") != EXPECTED_PARITY["suggested_cases"]:
                raise RuntimeError("upstream parity failed for Riverbend SKU 100101")

            api_json(api, "POST", "/api/ordering/decision", {
                "store": EXPECTED_PARITY["store"],
                "settings": settings,
                "id": suggestion["id"],
                "decision": {
                    "action": EXPECTED_PARITY["reviewed_action"],
                    "cases": EXPECTED_PARITY["reviewed_cases"],
                    "donor": "",
                    "note": "Synthetic parity review: buy two instead of transferring four.",
                },
            })
            saved = api_json(api, "GET", "/api/ordering/state")
            decision = (saved.get("decisions") or {}).get(suggestion["id"])
            if not decision or decision.get("action") != "buy" or decision.get("cases") != 2:
                raise RuntimeError("explicit human draft decision was not saved")
            if saved.get("allowUploadedReports") is not False:
                raise RuntimeError("saving a draft changed uploaded-report permission")

            status, raw_csv, _ = api.call("POST", "/api/ordering/export", {
                "store": EXPECTED_PARITY["store"], "settings": settings,
            })
            if status != 200:
                raise RuntimeError(f"draft export failed with HTTP {status}")
            records = list(csv.DictReader(raw_csv.decode("utf-8-sig").splitlines()))
            exported = next((row for row in records if row.get("Product ID") == EXPECTED_PARITY["sku"]), None)
            if not exported or exported.get("Action") != "buy" or exported.get("Cases") != "2" or exported.get("Suggested cases") != "4" or exported.get("Evidence ID") != suggestion["id"]:
                raise RuntimeError("exported draft did not preserve reviewed and suggested quantities")
            if exported.get("Review status") != "Human-reviewed draft; no supplier submission":
                raise RuntimeError("export did not identify the result as a draft")

            # Before a provider exists, even consent changes and AI requests are
            # rejected without contacting the configured provider.
            analysis_request = {
                "mode": "live", "store": EXPECTED_PARITY["store"], "settings": settings,
                "list": "regular", "question": "Summarize the synthetic reorder.",
                "threadId": None, "language": "en",
            }
            for path in ("/api/ordering/agent", "/api/ordering/agent/", "/api/ordering/diagnostics", "/api/ordering/diagnostics/"):
                payload = analysis_request if "/agent" in path else {
                    "store": EXPECTED_PARITY["store"], "settings": settings,
                    "list": "regular", "language": "en",
                }
                status, raw, _ = api.call("POST", path, payload)
                if status != 403 or "ai_provider_required" not in raw.decode("utf-8", errors="replace").lower():
                    raise RuntimeError(f"AI analysis route was not denied before provider verification: {path}")
            for path in ("/api/ordering/agent/permissions", "/api/ordering/agent/permissions/"):
                status, raw, _ = api.call("POST", path, {"allowUploadedReports": True})
                if status != 403 or "ai_provider_required" not in raw.decode("utf-8", errors="replace").lower():
                    raise RuntimeError(f"uploaded-report consent was enabled before provider verification: {path}")
            assert_locked(api_json(api, "GET", "/api/ordering/state"), "after denied consent")

            api_json(api, "POST", "/api/stop", {})
            wait_stopped(process)
            process = start_host(exe, data_dir, port, log_path, isolated_home)
            wait_ready(base_url, process, data_dir)
            local_bearer = read_local_bearer(data_dir)
            installed = installed_packages(base_url, local_bearer)
            if not any(item.get("id") == package_manifest["id"] for item in installed):
                raise RuntimeError("installed Ordering package did not persist after process restart")
            api = browser_api(base_url, local_bearer)
            after_restart = api_json(api, "GET", "/api/ordering/state")
            assert_locked(after_restart, "after process restart")
            persisted_offline = (after_restart.get("decisions") or {}).get(suggestion["id"])
            if not after_restart.get("dataset") or not persisted_offline or persisted_offline.get("action") != "buy" or persisted_offline.get("cases") != 2:
                raise RuntimeError("offline report and draft did not reopen after process restart")

            # Add the encrypted credential only after the no-credential local
            # workflow and restart have succeeded. Connection remains an
            # explicit verification request.
            shutil.copyfile(source_profile / "openrouter.dpapi", data_dir / "openrouter.dpapi")
            catalog = api_json(api, "POST", "/api/ordering/agent/provider/models", {})
            if "@preset/auto" not in catalog.get("models", []):
                raise RuntimeError("verified model catalog was unavailable after restart")
            connected = api_json(api, "POST", "/api/ordering/agent/provider", {
                "provider": "badlands", "model": "@preset/auto",
            })
            if connected.get("providerConnected") is not True:
                raise RuntimeError("AI provider was not marked connected after verification")
            reopened = api_json(api, "GET", "/api/ordering/state")
            persisted = (reopened.get("decisions") or {}).get(suggestion["id"])
            if not reopened.get("dataset") or not persisted or persisted.get("action") != "buy" or persisted.get("cases") != 2:
                raise RuntimeError("saved report draft did not reopen after process restart")
            if reopened.get("allowUploadedReports") is not False:
                raise RuntimeError("uploaded-report permission was not off after restart")
            # Once connected, uploaded customer data still needs a separate
            # explicit consent action before analysis can read it.
            status, raw, _ = api.call("POST", "/api/ordering/agent", {
                "mode": "live", "store": EXPECTED_PARITY["store"], "settings": settings,
                "list": "regular", "question": "Summarize the synthetic reorder.",
                "threadId": None, "language": "en",
            })
            if status not in (400, 403, 422) or "data_approval_required" not in raw.decode("utf-8", errors="replace").lower():
                raise RuntimeError("agent analysis was not denied for missing upload consent")
            tools = []
            if analyze:
                if fixture_dir != (UPSTREAM / "fixtures").resolve():
                    raise RuntimeError("paid analysis accepts bundled synthetic fixtures only")
                api_json(api, "POST", "/api/ordering/agent/permissions", {"allowUploadedReports": True})
                result = api_json(api, "POST", "/api/ordering/agent", {
                    "mode": "live", "store": EXPECTED_PARITY["store"], "settings": settings,
                    "list": "regular", "question": "Check the source for SKU 100101 and return a short evidence-based recommendation.",
                    "threadId": None, "language": "en",
                })
                tools = result["toolCalls"]
                assert result["validated"] and "calculate_order" in tools
                for item in result["answer"]["recommendations"]:
                    row = next(r for r in rows if r["id"] == item["evidenceId"])
                    assert all(item[k] == row[k] for k in ["sku", "action", "cases"])
                api_json(api, "POST", "/api/ordering/agent/permissions", {"allowUploadedReports": False})
            return {
                "result": "passed",
                "verified_tools": tools,
                "fixture_source": "synthetic upstream fixture set",
                "parity": "Riverbend SKU 100101: transfer 4 -> reviewed buy 2",
                "draft_export": "human-reviewed draft; no supplier submission",
                "consent": "agent request rejected; uploaded-report permission remained off",
                "restart": "saved report and draft reopened offline before provider reconnect",
                "miniapp_restart": "signed Ordering package remained installed after process restart",
                "provider_calls": "preset checks + synthetic analysis" if analyze else "preset checks only",
            }
        finally:
            if process.poll() is None:
                try:
                    api_json(api, "POST", "/api/stop", {})
                except Exception:
                    pass
                wait_stopped(process)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", required=True, type=Path)
    parser.add_argument("--live", action="store_true", required=True)
    parser.add_argument("--fixtures", type=Path, default=UPSTREAM / "fixtures")
    parser.add_argument("--package", type=Path, default=DEFAULT_PACKAGE, help="signed Ordering.lileapp package")
    parser.add_argument("--analyze", action="store_true", help="Send synthetic evidence to the configured AI service for a paid analysis")
    args = parser.parse_args()
    exe = args.exe.resolve(strict=True)
    fixture_dir = args.fixtures.resolve(strict=True)
    package_path = args.package.resolve(strict=True)
    configured_data = os.environ.get("LILE_DATA_DIR")
    if configured_data:
        source_profile = Path(configured_data)
    else:
        local_app_data = os.environ.get("LOCALAPPDATA")
        if not local_app_data:
            parser.error("LOCALAPPDATA is required to locate the existing DPAPI cache")
        source_profile = Path(local_app_data) / "lile" / "data"
    if not (source_profile / "openrouter.dpapi").is_file():
        parser.error("existing protected credential cache was not found")
    result = ordering_check(exe, source_profile, fixture_dir, args.analyze, package_path)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"FAIL {type(error).__name__}: {str(error)[:240]}")
        raise SystemExit(1)
