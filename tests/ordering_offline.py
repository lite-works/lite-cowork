"""Offline upgrade and fresh install acceptance for Ordering 0.3.1.

All fixtures are synthetic. The harness runs only against an owned
installed-beta session and uses loopback APIs; provider credentials and
external requests are excluded.
"""
import argparse
import csv
import hashlib
import json
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tempfile
import time
import uuid

import ordering


NODE_SHA256 = "ba4e6d110e8c1592a1ecd390f6b05f3da124b13871a5be62b341a07a853c6c32"
SKU = "100101"
SETTINGS = {"coverage": 14, "lead": 7, "safety": 7, "recentWeight": 0.65,
            "uplift": 1.25, "maxAge": 7}


def _owned(session: Path):
    marker = json.loads((session / ".lile-installed-beta.json").read_text(encoding="utf-8-sig"))
    install, data = session / "install", session / "data"
    if Path(marker["Install"]).resolve() != install.resolve() or Path(marker["Data"]).resolve() != data.resolve():
        raise RuntimeError("installed-beta ownership marker does not match session paths")
    return install, data


def _state_seed(data: Path):
    """Write the legacy JSON workspace accepted and migrated by Ordering 0.3.0."""
    root = data / "ordering"
    root.mkdir(parents=True, exist_ok=True)
    dataset_id = str(uuid.uuid5(uuid.NAMESPACE_URL, "lile-offline-upgrade-fixture-v1"))
    now = time.strftime("%Y-%m-%d")
    fixture = ordering.UPSTREAM / "fixtures" / "SYNTHETIC_Reorder_Riverbend.csv"
    with fixture.open(encoding="utf-8-sig", newline="") as stream:
        source_rows = list(csv.DictReader(line for line in stream if line.strip()))
    source = next((r for r in source_rows if r["Product ID"] == "100101" and r["Store"] == "Riverbend"), None)
    if not source:
        raise RuntimeError("fixture is missing the Riverbend SKU 100101 regression record")
    dataset = {
        # 0.3.0 intentionally quarantines demo-only synthetic workspaces. The
        # records remain wholly synthetic, but mark the imported workspace as
        # an operator dataset so the historical persistence path is exercised.
        "id": dataset_id, "synthetic": False,
        "stocks": [{"sku": source["Product ID"], "name": source["Product Name"],
                    "category": source["Department"], "store": source["Store"],
                    "onHand": int(source["Inventory"]), "inTransit": int(source["On Order"]),
                    "sales14": int(source["2 Week Sales"]), "sales90": int(source["3 Month Sales"]),
                    "casePack": int(source["Units Per Case"]), "moq": int(source["Minimum Cases"]),
                    "increment": int(source["Case Increment"]), "asOf": now}],
        "current": [{"sku": SKU, "price": 30, "promo": None, "start": None, "end": None, "asOf": now}],
        "future": [], "history": [], "sources": [
            {"name": fixture.name, "kind": "reorder", "rows": 1,
             "uploadedAt": now + "T12:00:00.000Z"}], "warnings": [],
    }
    # A durable human-reviewed decision is deliberately seeded under the
    # synthetic fixture key; no service, provider, or network call is needed.
    payload = {"dataset": dataset, "decisions": {
        "offline-seeded-decision": {"action": "buy", "cases": 3, "donor": "",
                                    "note": "Synthetic offline upgrade review", "updatedAt": now + "T12:01:00.000Z"}}}
    (root / "state.json").write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    print("PASS seeded app-compatible legacy workspace JSON (synthetic dataset and reviewed decision)")


def _start(exe: Path, data: Path, home: Path, log: Path):
    home.mkdir(parents=True, exist_ok=True)
    port = ordering.reserve_port()
    base = f"http://127.0.0.1:{port}"
    proc = ordering.start_host(exe, data, port, log, home, installed_only=True)
    ordering.wait_ready(base, proc, data)
    bearer = ordering.read_local_bearer(data)
    return proc, base, bearer


def _stop(base: str, bearer: str, proc):
    if proc.poll() is not None:
        return
    try:
        ordering.api_json(ordering.browser_api(base, bearer), "POST", "/api/stop", {})
        proc.wait(timeout=10)
    except Exception:
        ordering.wait_stopped(proc)


def _assert_installed_version(base: str, bearer: str):
    apps = {item.get("id"): item for item in ordering.installed_packages(base, bearer)}
    if apps.get("ordering", {}).get("version") != "0.3.1":
        raise RuntimeError("installed Ordering manifest version is not 0.3.1")


def _assert_node(exe: Path, data: Path, home: Path, log: Path, expected_root: Path):
    proc, base, bearer = _start(exe, data, home, log)
    try:
        # Static mount or API call forces the on-demand Ordering child to start.
        api = ordering.browser_api(base, bearer)
        ordering.api_json(api, "GET", "/api/ordering/state")
        deadline = time.monotonic() + 8
        found = None
        while time.monotonic() < deadline:
            query = (f"Get-CimInstance Win32_Process -Filter \"ParentProcessId = {proc.pid} AND Name = 'node.exe'\" "
                     "| Select-Object -First 1 -ExpandProperty ExecutablePath")
            ps = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", query],
                capture_output=True, text=True, timeout=10,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            paths = [line.strip() for line in ps.stdout.splitlines() if line.strip()]
            if paths:
                found = Path(paths[0]).resolve()
                break
            time.sleep(0.15)
        node = (expected_root / "runtime" / "node.exe").resolve()
        if found != node:
            raise RuntimeError(f"Ordering child executable mismatch: expected {node}, observed {found}")
        digest = hashlib.sha256(node.read_bytes()).hexdigest()
        print(f"Observed Ordering child {node} sha256={digest}")
        if digest != NODE_SHA256:
            raise RuntimeError("Ordering child Node.js hash differs from pinned runtime")
    finally:
        _stop(base, bearer, proc)


def _assert_offline_workflow(exe: Path, data: Path, home: Path, log: Path, *, prior_workspace=False):
    proc, base, bearer = _start(exe, data, home, log)
    try:
        api = ordering.browser_api(base, bearer)
        # Confirm local capability is available without selecting a provider.
        state = ordering.api_json(api, "GET", "/api/ordering/state")
        if state.get("workspaceReady") is not True:
            raise RuntimeError("offline Ordering workspace did not open")
        dataset = state.get("dataset")
        if prior_workspace and not dataset:
            raise RuntimeError("synthetic prior dataset was not restored")
        if prior_workspace and state.get("decisions", {}).get("offline-seeded-decision", {}).get("cases") != 3:
            raise RuntimeError("prior saved decision was not restored from the 0.3.0 workspace")
        # Exercise the actual offline import API using the shared synthetic
        # regression pack, then use the known calculation parity case.
        ordering.import_reports(api, ordering.UPSTREAM / "fixtures")
        state = ordering.api_json(api, "GET", "/api/ordering/state")
        settings = state.get("defaults") or SETTINGS
        calc = ordering.api_json(api, "POST", "/api/ordering/calculate", {
            "store": ordering.EXPECTED_PARITY["store"], "settings": settings})
        row = next((item for item in calc.get("rows", [])
                    if item.get("sku") == ordering.EXPECTED_PARITY["sku"]), None)
        if not row:
            raise RuntimeError("local calculation omitted the seeded synthetic SKU")
        if (row.get("action") != ordering.EXPECTED_PARITY["suggested_action"] or
                row.get("cases") != ordering.EXPECTED_PARITY["suggested_cases"]):
            raise RuntimeError("offline synthetic calculation parity mismatch")
        status, raw, _ = api.call("POST", "/api/ordering/agent", {
            "mode": "live", "store": ordering.EXPECTED_PARITY["store"], "settings": settings, "list": "regular",
            "question": "Summarize this synthetic order.", "threadId": None, "language": "en"})
        if status != 403:
            raise RuntimeError(f"AI route was not blocked while offline: HTTP {status}")
        detail = raw.decode("utf-8", "replace").lower()
        if "ai_provider_required" not in detail:
            raise RuntimeError("AI route did not return the expected AI_PROVIDER_REQUIRED denial")
        status, _, _ = api.call("POST", "/api/ordering/agent/permissions", {"allowUploadedReports": True})
        if status != 403 or state.get("allowUploadedReports") or state.get("providerConnected"):
            raise RuntimeError("provider consent enabled without a verified connection")
        # Save a real decision against a current evidence ID, then restart and
        # verify both imported data and decision are loaded from durable state.
        decision = {"action": ordering.EXPECTED_PARITY["reviewed_action"],
                    "cases": ordering.EXPECTED_PARITY["reviewed_cases"], "donor": "",
                    "note": "Synthetic offline regression review"}
        ordering.api_json(api, "POST", "/api/ordering/decision", {
            "store": ordering.EXPECTED_PARITY["store"], "settings": settings,
            "id": row["id"], "decision": decision})
        status, raw, _ = api.call("POST", "/api/ordering/export", {
            "store": ordering.EXPECTED_PARITY["store"], "settings": settings})
        records = csv.DictReader(raw.decode("utf-8-sig").splitlines())
        exported = next((r for r in records if r["Product ID"] == SKU), None)
        if (status != 200 or not exported or exported["Cases"] != "2" or
                exported["Suggested cases"] != "4" or exported["Evidence ID"] != row["id"]):
            raise RuntimeError("offline export lost the suggestion or the reviewed draft")
        ordering.api_json(api, "POST", "/api/stop", {})
        ordering.wait_stopped(proc)
        proc, base, bearer = _start(exe, data, home, log)
        api = ordering.browser_api(base, bearer)
        reopened = ordering.api_json(api, "GET", "/api/ordering/state")
        saved = (reopened.get("decisions") or {}).get(row["id"])
        if not reopened.get("dataset") or not saved or saved.get("action") != "buy" or saved.get("cases") != 2:
            raise RuntimeError("synthetic dataset or saved decision did not survive restart")
    finally:
        _stop(base, bearer, proc)


def _assert_corrupt_runtime_rejected(exe: Path, data: Path, home: Path, log: Path, node_root: Path):
    """Corrupt only a disposable copied profile/install, then prove data stayed intact."""
    with tempfile.TemporaryDirectory(prefix="lile-ordering-corrupt-") as temp_name:
        temp = Path(temp_name)
        clone_install = temp / "install"
        clone_data = temp / "data"
        clone_home = temp / "home"
        clone_log = temp / "host.log"
        shutil.copytree(exe.parent, clone_install)
        shutil.copytree(data, clone_data)
        clone_home.mkdir()
        relative_node = node_root.resolve().relative_to((data if node_root.is_relative_to(data) else exe.parent).resolve())
        clone_node = (clone_data if node_root.is_relative_to(data) else clone_install) / relative_node / "runtime" / "node.exe"
        if not clone_node.is_file():
            raise RuntimeError(f"isolated corrupt-runtime fixture missing: {clone_node}")
        original = clone_node.read_bytes()
        clone_node.write_bytes(original[:64] + bytes([original[64] ^ 0x01]) + original[65:])
        before = _tree_hash(clone_data / "ordering")
        proc, base, bearer = _start(clone_install / "lile.exe", clone_data, clone_home, clone_log)
        try:
            api = ordering.browser_api(base, bearer)
            status, raw, _ = api.call("GET", "/api/ordering/state")
            detail = raw.decode("utf-8", "replace").lower()
            if status != 400 or "runtime" not in detail:
                raise RuntimeError("corrupt pinned Node runtime was not rejected by the host")
            if _tree_hash(clone_data / "ordering") != before:
                raise RuntimeError("corrupt-runtime rejection modified copied Ordering user state")
        finally:
            _stop(base, bearer, proc)


def _tree_hash(root: Path) -> str:
    digest = hashlib.sha256()
    for path in sorted(p for p in root.rglob("*") if p.is_file()):
        digest.update(path.relative_to(root).as_posix().encode("utf-8"))
        digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def run(phase: str, session: Path, packages: Path):
    install, data = _owned(session)
    exe = install / "lile.exe"
    if phase == "seed":
        installed_manifest = json.loads((data / "miniapps" / "ordering" / ".lile-manifest.json").read_text(encoding="utf-8-sig"))
        if installed_manifest.get("version") != "0.3.0":
            raise RuntimeError("seed phase must start from installed Ordering 0.3.0")
        if any((data / "ordering" / name).exists() for name in ("state.json", "history.sqlite")):
            raise RuntimeError("refusing to overwrite an existing Ordering workspace")
        # Seed then start the installed 0.3.0 host once: its actual startup
        # migration converts this legacy serialization into history.sqlite.
        _state_seed(data)
        with open(session / "offline-seed.log", "ab"):
            proc, base, bearer = _start(exe, data, session / "test-home", session / "offline-seed.log")
            try:
                installed = {item.get("id"): item for item in ordering.installed_packages(base, bearer)}
                if installed.get("ordering", {}).get("version") != "0.3.0":
                    raise RuntimeError("seed phase must run against installed Ordering 0.3.0")
                ordering.api_json(ordering.browser_api(base, bearer), "GET", "/api/ordering/state")
            finally:
                _stop(base, bearer, proc)
        db_path = data / "ordering" / "history.sqlite"
        with sqlite3.connect(db_path) as db:
            saved = db.execute("SELECT dataset_id, dataset_json, decisions_json FROM workspace_state WHERE singleton=1").fetchone()
        if not saved or not saved[0] or "offline-seeded-decision" not in saved[2]:
            raise RuntimeError("0.3.0 did not migrate the seeded dataset and decision to history.sqlite")
        print("PASS 0.3.0 migrated fixture-backed workspace and saved decision to history.sqlite")
        return
    if phase == "upgrade":
        # Do not supply any package from the new distribution. Setup and
        # the existing local application must suffice, even without media.
        proc, base, bearer = _start(exe, data, session / "test-home", session / "offline-upgrade.log")
        try:
            _assert_installed_version(base, bearer)
            if (data / "miniapps" / "ordering" / "runtime").exists():
                raise RuntimeError("upgrade added an unexpected second Node runtime")
        finally:
            _stop(base, bearer, proc)
        _assert_node(exe, data, session / "test-home", session / "offline-upgrade.log", install)
        _assert_corrupt_runtime_rejected(exe, data, session / "test-home", session / "offline-upgrade.log", install)
        _assert_offline_workflow(exe, data, session / "test-home", session / "offline-upgrade.log", prior_workspace=True)
        print("PASS offline upgrade retained prior workspace, local calculate/decision/reopen, AI denial, pinned child")
    elif phase == "fresh":
        with open(session / "offline-fresh.log", "ab") as log:
            proc, base, bearer = _start(exe, data, session / "test-home", session / "offline-fresh.log")
            try:
                if any(app.get("id") == "ordering" for app in ordering.installed_packages(base, bearer)):
                    raise RuntimeError("fresh phase requires a session with no installed Ordering app")
                ordering.install_package(base, bearer, packages / "Ordering.lileapp")
                _assert_installed_version(base, bearer)
            finally:
                _stop(base, bearer, proc)
        _assert_node(exe, data, session / "test-home", session / "offline-fresh.log", data / "miniapps" / "ordering")
        _assert_corrupt_runtime_rejected(exe, data, session / "test-home", session / "offline-fresh.log", data / "miniapps" / "ordering")
        _assert_offline_workflow(exe, data, session / "test-home", session / "offline-fresh.log")
        print("PASS fresh signed install, offline import/calculate/decision/reopen, AI denial, and pinned child")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=["seed", "upgrade", "fresh"])
    parser.add_argument("--session", type=Path, required=True)
    parser.add_argument("--packages", type=Path, default=Path(__file__).resolve().parents[1] / "installer" / "dist")
    args = parser.parse_args()
    run(args.phase, args.session.resolve(strict=True), args.packages.resolve())
