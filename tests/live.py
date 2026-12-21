"""Opt-in paid acceptance. Run with --exe PATH --live using a provisioned Windows profile.
Only the saved OpenRouter provider settings are copied into a temporary test profile.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]

# The host keeps the destination and its credential in this file. It is the
# only file that is ever copied from a profile.
SETTINGS_FILE = "provider.json"

# The only destination this acceptance uses.
INTENDED_PROVIDER = "openrouter"


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def saved_settings(profile: Path) -> Path:
    """Return the saved settings of the profile when they hold a credential.

    Only the intended OpenRouter destination is accepted. The credential
    itself is never reported.
    """
    path = profile / SETTINGS_FILE
    if not path.is_file():
        raise RuntimeError(f"the test profile has no saved {SETTINGS_FILE}")
    try:
        saved = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise RuntimeError(f"the saved {SETTINGS_FILE} of the test profile is not readable")
    if not isinstance(saved, dict):
        raise RuntimeError(f"the saved {SETTINGS_FILE} of the test profile is not readable")
    config = saved.get("config")
    config = config if isinstance(config, dict) else {}
    key = saved.get("key")
    if not isinstance(key, str) or not key.strip():
        raise RuntimeError(f"the test profile holds no credential in {SETTINGS_FILE}")
    if config.get("provider") != INTENDED_PROVIDER:
        raise RuntimeError("the test profile does not hold the intended OpenRouter destination")
    if config.get("noAuth"):
        raise RuntimeError("the test profile holds no credential to use")
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", required=True, type=Path)
    parser.add_argument("--live", action="store_true", required=True)
    args = parser.parse_args()
    exe = args.exe.resolve(strict=True)
    if not os.environ.get("LILE_LIVE_TEST_PROFILE"):
        parser.error("Set LILE_LIVE_TEST_PROFILE to a dedicated, provisioned test profile.")
    profile = Path(os.environ["LILE_LIVE_TEST_PROFILE"]).resolve(strict=True)
    if profile == (Path(os.environ["LOCALAPPDATA"]) / "lile" / "data").resolve():
        parser.error("Refusing to copy a personal profile. Provision a dedicated test key.")
    with tempfile.TemporaryDirectory(prefix="lile-live-") as tmp:
        data = Path(tmp) / "profile"
        data.mkdir()
        # Only the saved provider settings are copied. No other file of the
        # profile is read or copied.
        settings = saved_settings(profile)
        shutil.copyfile(settings, data / SETTINGS_FILE)
        env = {**os.environ, "LILE_DATA_DIR": str(data)}
        env.pop("OPENROUTER_API_KEY", None)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = str(sock.getsockname()[1])

        def call(*argv):
            result = subprocess.run([exe, *argv, "--port", port], env=env,
                                    stdout=subprocess.PIPE, text=True, encoding="utf-8",
                                    check=False, timeout=1020, creationflags=subprocess.CREATE_NO_WINDOW)
            if result.returncode:
                raise RuntimeError(f"{argv[0]} failed: {result.stdout[:600]}")
            return result.stdout

        doctor = json.loads(call("doctor", "--json"))
        if not doctor.get("key"):
            raise RuntimeError("the copied profile has no usable credential")
        # Only the safe fields are reported, so no credential can reach the
        # output of this check.
        summary = {field: doctor.get(field) for field in
                   ("provider", "model", "baseUrl", "key", "configured",
                    "persisted", "session", "legacyKey")}
        print(json.dumps(dict(doctor=summary)), flush=True)

        for engine in ("claude", "codex"):
            workspace = Path(tmp) / engine
            workspace.mkdir()
            source = workspace / "data.csv"
            shutil.copyfile(ROOT / "demo" / "data.csv", source)
            original = sha(source)
            start = time.monotonic()
            task = json.loads(call("run", "--workspace", workspace, "--skill", "report",
                                   "--engine", engine, "--prompt", "total", "--json"))
            report = workspace / "report.md"
            assert not report.exists() and original == sha(source)
            assert task["status"] == "done" and [c["path"] for c in task["changes"]] == ["report.md"], task
            tid = task["id"]
            preview = call("preview", "--id", tid, "--path", "report.md")
            for value in ["A01", "B02", "30"]:
                assert value in preview, preview
            db = sqlite3.connect(data / "lile.sqlite")
            try:
                events = [r[0] for r in db.execute("SELECT text FROM events WHERE task=? AND type='tool' ORDER BY seq", (tid,))]
            finally:
                db.close()
            assert any("SKILL_REPORT_VERIFIED" in event for event in events), "missing test marker"
            assert "model calls" in events[-1]
            assert json.loads(call("apply", "--id", tid))["status"] == "applied"
            first = report.stat().st_mtime_ns
            assert json.loads(call("apply", "--id", tid))["status"] == "applied"
            assert first == report.stat().st_mtime_ns
            assert sha(report) == task["changes"][0]["newHash"] and sha(source) == original
            assert preview == report.read_text(encoding="utf-8")
            print(json.dumps(dict(engine=engine, id=tid, hash=sha(report), summary=events[-1],
                                  seconds=round(time.monotonic()-start, 2))), flush=True)


if __name__ == "__main__":
    main()
