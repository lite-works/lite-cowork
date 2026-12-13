"""Opt-in paid acceptance. Run with --exe PATH --live using a provisioned Windows profile.
Only the existing OS-protected credential is copied into a temporary test profile.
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


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", required=True, type=Path)
    parser.add_argument("--live", action="store_true", required=True)
    args = parser.parse_args()
    exe = args.exe.resolve(strict=True)
    profile = Path(os.environ.get("LILE_DATA_DIR", Path(os.environ["LOCALAPPDATA"]) / "lile" / "data"))
    with tempfile.TemporaryDirectory(prefix="lile-live-") as tmp:
        data = Path(tmp) / "profile"
        data.mkdir()
        shutil.copyfile(profile / "openrouter.dpapi", data / "openrouter.dpapi")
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

        for engine in ("claude", "codex"):
            workspace = Path(tmp) / engine
            workspace.mkdir()
            source = workspace / "sales.csv"
            shutil.copyfile(ROOT / "demo" / "sales.csv", source)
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
