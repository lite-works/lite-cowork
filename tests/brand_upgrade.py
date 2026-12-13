"""Check signed apps and a legacy task across the actual Windows installer upgrade.

Run seed from installed-beta.ps1's BeforeUpgrade callback, then verify using the
same isolated installation. Never point this fixture at a normal user profile.
"""
import argparse
import hashlib
import json
from pathlib import Path
import sqlite3
import uuid

import ecommerce_install as apps
import ordering


PACKAGES = ("Counter", "News", "Ecommerce", "Ordering")


def install_all(url, token, packages):
    for name in PACKAGES:
        path = packages / (name + ".lileapp")
        actual = hashlib.sha256(path.read_bytes()).hexdigest()
        assert actual == Path(str(path) + ".sha256").read_text(encoding="utf-8-sig").split()[0].lower()
        assert apps._install(url, token, path)["id"] == name.lower()
        print(f"{path.name} {actual}")


def check(session, packages, seed):
    marker = json.loads((session / ".lile-installed-beta.json").read_text(encoding="utf-8-sig"))
    data = session / "data"
    exe = session / "install" / "lile.exe"
    if Path(marker["Data"]) != data or Path(marker["Install"]) != exe.parent:
        raise ValueError("Session ownership mismatch")
    home = session / "test-home"
    home.mkdir(exist_ok=True)
    port = ordering.reserve_port()
    base = f"http://127.0.0.1:{port}"
    proc = ordering.start_host(exe, data, port, session / "upgrade.log", home, installed_only=True)
    token = None
    try:
        ordering.wait_ready(base, proc, data)
        token = ordering.read_local_bearer(data)
        installed = {app["id"] for app in ordering.installed_packages(base, token)}
        if seed:
            assert not installed, "Expected a fresh installed-beta session"
            install_all(base, token, packages)
            for app in ("news", "ecommerce"):
                apps._bridge(base, token, app, {"method": "storage.set", "key": apps.STORAGE_KEY,
                                             "value": {**apps.STORAGE_VALUE, "app": app}})
        else:
            assert installed == {name.lower() for name in PACKAGES}, installed
            task = json.loads((session / "legacy.json").read_text())
            status, body = apps._call(base, "GET", "/api/tasks/" + task["id"], token)
            assert status == 200 and json.loads(body) == task, "Legacy task changed across rebrand"
            for app in ("news", "ecommerce"):
                apps._assert_value(base, token, app, "after host upgrade")
            install_all(base, token, packages)
        for app in ("news", "ecommerce"):
            apps._assert_value(base, token, app, "after package installation")
    finally:
        if token:
            apps._stop_host(base, token, proc)
        else:
            ordering.wait_stopped(proc)

    if seed:
        # Synthetic historical record, written only after the legacy host is stopped.
        project, tid = str(uuid.uuid4()), str(uuid.uuid4())
        task = dict(id=tid, workspace=project, engine="codex", prompt="Synthetic legacy task",
                    created="2026-01-01T00:00:00Z", status="applied", changes=[])
        with sqlite3.connect(data / "lile.sqlite") as db:
            db.execute("INSERT INTO projects(id,root) VALUES(?,?)", (project, str(home)))
            db.execute("INSERT INTO tasks(id,info) VALUES(?,?)", (tid, json.dumps(task)))
        db.close()
        (session / "legacy.json").write_text(json.dumps(task))
    print("PASS seeded previous host" if seed else "PASS legacy task, four signed apps and stored data survived upgrade")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=["seed", "verify"])
    parser.add_argument("--session", type=Path, required=True)
    parser.add_argument("--packages", type=Path, required=True)
    args = parser.parse_args()
    check(args.session.resolve(strict=True), args.packages.resolve(strict=True), args.phase == "seed")
