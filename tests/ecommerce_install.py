"""Installed Mini App integration check for Ecommerce and News.

Runs against a disposable host data directory and isolated profile. The signed
package inputs are never modified; the tampered Ecommerce archive is written
under the temporary directory and changes a payload member while retaining a
valid ZIP structure and the original signature.
"""

from __future__ import annotations

import argparse
import io
import json
from pathlib import Path
import tempfile
import zipfile

import ordering


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_ECOMMERCE = ROOT / "installer" / "dist" / "Ecommerce.lileapp"
DEFAULT_NEWS = ROOT / "installer" / "dist" / "News.lileapp"
STORAGE_KEY = "ecommerce-install-integration"
STORAGE_VALUE = {"marker": "synthetic-install-check", "count": 42}


def _call(base_url: str, method: str, path: str, bearer: str, payload=None, body=None):
    import http.client
    from urllib.parse import urlsplit

    parsed = urlsplit(base_url)
    conn = http.client.HTTPConnection(parsed.netloc, timeout=60)
    headers = {"Authorization": f"Bearer {bearer}"}
    if payload is not None:
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        headers["Content-Type"] = "application/json"
    elif body is not None:
        headers["Content-Type"] = "application/octet-stream"
    try:
        conn.request(method, path, body=body, headers=headers)
        response = conn.getresponse()
        return response.status, response.read()
    finally:
        conn.close()


def _install(base_url: str, bearer: str, package: Path):
    status, raw = _call(base_url, "POST", "/api/miniapps", bearer, body=package.read_bytes())
    if status != 200:
        raise RuntimeError(f"Installing {package.name} failed with HTTP {status}")
    try:
        result = json.loads(raw)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise RuntimeError("Mini App install returned invalid JSON") from exc
    if not isinstance(result, dict) or not isinstance(result.get("id"), str):
        raise RuntimeError("Mini App install response omitted the app ID")
    return result


def _bridge(base_url: str, bearer: str, app_id: str, payload, expected=200):
    status, raw = _call(base_url, "POST", f"/api/app-bridge/{app_id}", bearer, payload=payload)
    if status != expected:
        raise RuntimeError(f"App bridge for {app_id} expected HTTP {expected}, received {status}")
    if expected != 200:
        return None
    try:
        return json.loads(raw)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"App bridge for {app_id} returned invalid JSON") from exc


def _tamper_payload(source: Path, destination: Path) -> None:
    """Change one non-signature ZIP member while keeping a readable archive."""
    with zipfile.ZipFile(source, "r") as original:
        members = [(info, original.read(info.filename)) for info in original.infolist()]
    candidates = [i for i, (info, _) in enumerate(members)
                  if not info.is_dir() and info.filename not in ("manifest.json", "signature.ed25519")]
    if not candidates:
        raise RuntimeError("Ecommerce package has no payload member to tamper")
    index = candidates[0]
    info, content = members[index]
    members[index] = (info, content + b"\n tampered integration fixture\n")
    with zipfile.ZipFile(destination, "w") as changed:
        for info, content in members:
            changed.writestr(info, content)
    with zipfile.ZipFile(destination, "r") as check:
        if check.testzip() is not None:
            raise RuntimeError("Tampered test package is not a structurally valid ZIP")


def _assert_value(base_url: str, bearer: str, app_id: str, phase: str) -> None:
    result = _bridge(base_url, bearer, app_id, {"method": "storage.get", "key": STORAGE_KEY})
    if result.get("value") != {**STORAGE_VALUE, "app": app_id}:
        raise RuntimeError(f"{app_id} storage did not persist {phase}")


def _stop_host(base_url: str, bearer: str, process) -> None:
    status, _ = _call(base_url, "POST", "/api/stop", bearer, payload={})
    if status != 200:
        raise RuntimeError(f"Authenticated host stop failed with HTTP {status}")
    try:
        process.wait(timeout=10)
    except Exception as exc:
        raise RuntimeError("Host did not exit after the authenticated stop request") from exc
    if process.returncode != 0:
        raise RuntimeError(f"Host exited after stop with code {process.returncode}")


def check(exe: Path, ecommerce: Path = DEFAULT_ECOMMERCE, news: Path = DEFAULT_NEWS) -> None:
    for package in (ecommerce, news):
        if not package.is_file():
            raise FileNotFoundError(f"Required signed package is missing: {package}")
    if not exe.is_file():
        raise FileNotFoundError(f"Lile executable is missing: {exe}")

    with tempfile.TemporaryDirectory(prefix="lile-ecommerce-install-") as directory:
        temp = Path(directory)
        data, home = temp / "data", temp / "home"
        data.mkdir()
        home.mkdir()
        port = ordering.reserve_port()
        base_url = f"http://127.0.0.1:{port}"
        process = ordering.start_host(exe, data, port, temp / "host.log", home, installed_only=True)
        bearer = None
        try:
            ordering.wait_ready(base_url, process, data)
            bearer = ordering.read_local_bearer(data)
            if ordering.installed_packages(base_url, bearer):
                raise RuntimeError("Disposable host did not start with an empty Mini App list")

            ecommerce_manifest = _install(base_url, bearer, ecommerce)
            news_manifest = _install(base_url, bearer, news)
            ecommerce_id, news_id = ecommerce_manifest["id"], news_manifest["id"]
            if ecommerce_id != "ecommerce" or news_id != "news":
                raise RuntimeError("Signed package IDs did not match Ecommerce and News")
            for app_id, manifest in ((ecommerce_id, ecommerce_manifest), (news_id, news_manifest)):
                if "storage" not in manifest.get("permissions", []):
                    raise RuntimeError(f"{app_id} package does not declare storage permission")
                result = _bridge(base_url, bearer, app_id, {
                    "method": "storage.set", "key": STORAGE_KEY, "value": {**STORAGE_VALUE, "app": app_id},
                })
                if result.get("value") is not True:
                    raise RuntimeError(f"{app_id} storage.set did not succeed")
                _assert_value(base_url, bearer, app_id, "after fresh install")

            _install(base_url, bearer, ecommerce)
            for app_id in (ecommerce_id, news_id):
                _assert_value(base_url, bearer, app_id, "after same-version update")

            # Choose a permissioned operation absent from the package, proving
            # the host denies a valid but unauthorized capability call.
            for app_id, manifest in ((ecommerce_id, ecommerce_manifest), (news_id, news_manifest)):
                perms = set(manifest.get("permissions", []))
                denied = "ai.generate" if "ai" not in perms else "request" if "request" not in perms else None
                if denied:
                    payload = {"method": denied, "prompt": "synthetic"} if denied == "ai.generate" else {
                        "method": "request", "url": "https://example.invalid/"
                    }
                    _bridge(base_url, bearer, app_id, payload, expected=403)
                    break
            else:
                raise RuntimeError("Both packages grant every capability selected for the denied-request check")

            tampered = temp / "tampered-ecommerce.lileapp"
            _tamper_payload(ecommerce, tampered)
            status, _ = _call(base_url, "POST", "/api/miniapps", bearer, body=tampered.read_bytes())
            if status == 200:
                raise RuntimeError("Host accepted the payload-tampered Ecommerce package")
            current = {entry["id"]: entry for entry in ordering.installed_packages(base_url, bearer)}
            if current.get(ecommerce_id, {}).get("version") != ecommerce_manifest.get("version"):
                raise RuntimeError("Rejected tampered update replaced the installed Ecommerce version")
            _assert_value(base_url, bearer, ecommerce_id, "after rejected tampered package")

            _stop_host(base_url, bearer, process)
            process = ordering.start_host(exe, data, port, temp / "host.log", home, installed_only=True)
            ordering.wait_ready(base_url, process, data)
            bearer = ordering.read_local_bearer(data)
            for app_id in (ecommerce_id, news_id):
                _assert_value(base_url, bearer, app_id, "after real host restart")

            status, _ = _call(base_url, "DELETE", f"/api/miniapps/{ecommerce_id}", bearer)
            if status != 200:
                raise RuntimeError(f"Uninstalling {ecommerce_id} failed with HTTP {status}")
            _bridge(base_url, bearer, ecommerce_id, {"method": "storage.get", "key": STORAGE_KEY}, expected=404)
            _install(base_url, bearer, ecommerce)
            _assert_value(base_url, bearer, ecommerce_id, "after remove and reinstall")
            _assert_value(base_url, bearer, news_id, "after Ecommerce remove and reinstall")
            print("PASS fresh Ecommerce and News install, signature tamper rejection with prior version preserved, denied and uninstalled bridge calls, real restart, and remove/reinstall storage persistence")
        finally:
            if bearer:
                try:
                    _stop_host(base_url, bearer, process)
                except Exception:
                    if process.poll() is None:
                        process.terminate()
                        process.wait(timeout=5)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--ecommerce-package", type=Path, default=DEFAULT_ECOMMERCE)
    parser.add_argument("--news-package", type=Path, default=DEFAULT_NEWS)
    args = parser.parse_args()
    check(args.exe.resolve(), args.ecommerce_package.resolve(), args.news_package.resolve())
