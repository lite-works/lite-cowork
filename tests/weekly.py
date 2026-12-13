"""Installed Cellar weekly comparator acceptance.

Run on Windows with ``py -B tests/weekly.py --exe PATH --profile DIR``. The
profile must contain the existing ``openrouter.dpapi`` credential cache. The
test copies only that protected cache into a disposable profile and performs
provider catalog/preset verification, which may incur charges. No report data is sent to the provider.
"""

from __future__ import annotations

import argparse
import base64
import csv
import datetime as dt
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from datetime import timezone
from openpyxl import Workbook

import ordering as helpers


REFERENCE = Path(__file__).resolve().parent / "ordering" / "reference" / "calculate.ts"
UPSTREAM = Path(__file__).resolve().parents[2] / "liquor-ordering-poc"
STORE = "Riverbend"
TARGET_SKU = "100101"



def fixture_bytes(name: str, date: dt.date, inventory: int | None = None) -> bytes:
    source = UPSTREAM / "fixtures" / name
    # Date-bearing columns in every report move by exactly the same offset.
    # Week one is the prior snapshot; week two is current. This makes the
    # first report exactly maxAge days old while keeping all related dates in
    # lockstep and avoiding a future-dated second snapshot.
    import re

    content = source.read_text(encoding="utf-8-sig")
    dates = re.findall(r"\b2026-\d{2}-\d{2}\b", content)
    if dates:
        anchor = dt.date(2026, 10, 6)
        delta = date - anchor
        content = re.sub(
            r"\b2026-\d{2}-\d{2}\b",
            lambda match: (dt.date.fromisoformat(match.group(0)) + delta).isoformat(),
            content,
        )
    if inventory is not None and name == "SYNTHETIC_Reorder_Riverbend.csv":
        rows = [row for row in csv.reader(io.StringIO(content.lstrip("\ufeff"))) if any(cell.strip() for cell in row)]
        headers = rows[0]
        sku_column, inventory_column = headers.index("Product ID"), headers.index("Inventory")
        for row in rows[1:]:
            if row[sku_column] == TARGET_SKU:
                row[inventory_column] = str(inventory)
        output = io.StringIO(newline="")
        writer = csv.writer(output, lineterminator="\n")
        writer.writerows(rows)
        content = output.getvalue()
    return content.encode("utf-8")


def xlsx_bytes(csv_content: bytes) -> bytes:
    book = Workbook()
    for row in csv.reader(io.StringIO(csv_content.decode("utf-8-sig"))):
        book.active.append(row)
    out = io.BytesIO()
    book.save(out)
    return out.getvalue()


def payload_for(week: int, date: dt.date, xlsx: bool = False):
    files = []
    for name, kind in helpers.FIXTURES:
        content = fixture_bytes(name, date, 80 if week == 2 and kind == "reorder" else None)
        if xlsx:
            content = xlsx_bytes(content)
            name = name.removesuffix(".csv") + ".xlsx"
        files.append({"name": name, "kind": kind, "content": base64.b64encode(content).decode("ascii")})
    return files


def reference_rows(reference_files, date: dt.date):
    tsx = UPSTREAM / "node_modules" / ".bin" / "tsx.cmd"
    request = json.dumps({"files": reference_files, "store": STORE, "date": date.isoformat()}).encode("utf-8")
    if tsx.is_file():
        proc = subprocess.run([str(tsx), str(REFERENCE)], cwd=UPSTREAM, input=request, capture_output=True, timeout=120)
    else:
        # The original checkout is intentionally source-only. Bundle that
        # pinned source with the already-installed esbuild, leaving packages
        # external so Node resolves them from Lile's test-only dependencies.
        esbuild = Path(__file__).resolve().parents[1] / "ordering" / "node_modules" / "@esbuild" / "win32-x64" / "esbuild.exe"
        node = shutil.which("node")
        if not esbuild.is_file() or not node:
            raise RuntimeError("original reference requires Node.js and the local esbuild test dependency")
        bundle = Path(__file__).resolve().parents[1] / "ordering" / f".weekly-reference-{os.getpid()}.mjs"
        try:
            build = subprocess.run(
                [str(esbuild), str(REFERENCE), "--bundle", "--packages=external", "--platform=node", "--format=esm", f"--outfile={bundle}"],
                cwd=UPSTREAM, capture_output=True, timeout=120,
            )
            if build.returncode:
                raise RuntimeError(f"original reference bundling failed: {build.stderr.decode(errors='replace')[-500:]}")
            proc = subprocess.run([node, str(bundle)], cwd=UPSTREAM, input=request, capture_output=True, timeout=120)
        finally:
            bundle.unlink(missing_ok=True)
    if proc.returncode:
        raise RuntimeError(f"original reference calculation failed: {proc.stderr.decode(errors='replace')[-500:]}")
    return json.loads(proc.stdout)


def assert_suggestions(rows, reference, label):
    actual = [
        {
            "id": row.get("id"), "sku": row.get("sku"), "list": row.get("list"),
            "action": row.get("action"), "cases": row.get("cases"),
            "donors": [
                {key: donor.get(key) for key in ("store", "cases", "available", "reserve")}
                for donor in row.get("donors", [])
            ],
        }
        for row in rows
    ]
    if len(reference["rows"]) != 31 or reference["count"] != 31:
        raise RuntimeError(f"{label}: original fixture baseline expected 31 ordered products, found {reference['count']}")
    if actual != reference["rows"]:
        expected = {row["sku"]: row for row in reference["rows"]}
        observed = {row["sku"]: row for row in actual}
        mismatches = [sku for sku in sorted(set(expected) | set(observed)) if expected.get(sku) != observed.get(sku)]
        details = [(sku, expected.get(sku), observed.get(sku)) for sku in mismatches[:3]]
        raise RuntimeError(f"{label}: Cellar differs from original comparator: {details}")
    if len(actual) != 31:
        raise RuntimeError(f"{label}: installed API returned {len(actual)} product results, expected 31")


def import_payload(api, files, expected=200):
    return helpers.api_json(api, "POST", "/api/ordering/import", {"files": files}, expected=expected)


def weekly_check(exe: Path, profile: Path, package_path: Path):
    with tempfile.TemporaryDirectory(prefix="cellar-weekly-") as temp_name:
        temp = Path(temp_name)
        profile_copy = temp / "profile"
        home = temp / "home"
        profile_copy.mkdir()
        home.mkdir()
        shutil.copyfile(profile / "openrouter.dpapi", profile_copy / "openrouter.dpapi")
        data_dir = profile_copy
        port = helpers.reserve_port()
        base_url = f"http://127.0.0.1:{port}"
        process = helpers.start_host(exe, data_dir, port, temp / "host.log", home, installed_only=True)
        api = None
        try:
            helpers.wait_ready(base_url, process, data_dir)
            local_bearer = helpers.read_local_bearer(data_dir)
            package_manifest = helpers.install_package(base_url, local_bearer, package_path)
            api = helpers.browser_api(base_url, local_bearer)
            state = helpers.api_json(api, "GET", "/api/ordering/state")
            if not state["workspaceReady"] or state["providerConnected"] or state["allowUploadedReports"]:
                raise RuntimeError("expected local workspace with AI disconnected and consent off")
            models = helpers.api_json(api, "POST", "/api/ordering/agent/provider/models", {}).get("models", [])
            if "@preset/auto" not in models:
                raise RuntimeError("verified provider catalog omitted @preset/auto")
            connected = helpers.api_json(api, "POST", "/api/ordering/agent/provider", {"provider": "badlands", "model": "@preset/auto"})
            if connected.get("providerConnected") is not True:
                raise RuntimeError("provider preset verification did not connect")

            defaults = helpers.api_json(api, "GET", "/api/ordering/state")["defaults"]
            utc_today = dt.datetime.now(timezone.utc).date()
            dates = [utc_today - dt.timedelta(days=7), utc_today]
            verified = []
            for week, date in enumerate(dates, 1):
                for as_xlsx in (False, True):
                    label = f"week {week} {'XLSX' if as_xlsx else 'CSV'}"
                    upload = payload_for(week, date, as_xlsx)
                    expected = reference_rows(upload, utc_today)
                    import_payload(api, upload)
                    calculated = helpers.api_json(api, "POST", "/api/ordering/calculate", {"store": STORE, "settings": defaults})
                    rows = calculated.get("rows")
                    if not isinstance(rows, list):
                        raise RuntimeError(f"{label}: calculation response omitted rows")
                    assert_suggestions(rows, expected, label)
                    target = next((row for row in rows if row.get("sku") == TARGET_SKU), None)
                    if target is None:
                        raise RuntimeError(f"{label}: SKU {TARGET_SKU} missing")
                    if week == 1 and (target.get("stock", {}).get("onHand") != 5 or target.get("cases") != 4):
                        raise RuntimeError("week 1 baseline was not SKU 100101 inventory 5 with four transfer cases")
                    if week == 2 and (target.get("stock", {}).get("onHand") != 80 or target.get("cases") != 0):
                        raise RuntimeError("week 2 update was not SKU 100101 inventory 80 with zero cases")
                    verified.append(label)

                    # Invalid and stale imports must fail transactionally.
                    before_state = helpers.api_json(api, "GET", "/api/ordering/state")
                    invalid = [dict(item) for item in upload]
                    invalid[0] = {**invalid[0], "content": base64.b64encode(b"garbage,not,a,reorder\n").decode("ascii")}
                    import_payload(api, invalid, expected=422)
                    after_invalid = helpers.api_json(api, "GET", "/api/ordering/state")
                    if before_state.get("dataset") != after_invalid.get("dataset"):
                        raise RuntimeError(f"{label}: failed invalid import replaced the active dataset")
            # Restore the week-one transfer-four example after the full matrix
            # so its reviewed decision is the dataset carried through restart.
            date = dates[0]
            upload = payload_for(1, date, False)
            import_payload(api, upload)
            calculated = helpers.api_json(api, "POST", "/api/ordering/calculate", {"store": STORE, "settings": defaults})
            target = next((row for row in calculated["rows"] if row.get("sku") == TARGET_SKU), None)
            if not target or target.get("action") != "transfer" or target.get("cases") != 4:
                raise RuntimeError("week 1 comparator no longer yields SKU 100101 transfer 4")
            decision = {
                "store": STORE, "settings": defaults, "id": target["id"],
                "decision": {"action": "buy", "cases": 2, "donor": "", "note": "Weekly review: buy two instead of transferring four."},
            }
            helpers.api_json(api, "POST", "/api/ordering/decision", decision)
            draft_state = helpers.api_json(api, "GET", "/api/ordering/state")
            saved = (draft_state.get("decisions") or {}).get(target["id"])
            if not saved or saved.get("action") != "buy" or saved.get("cases") != 2 or not saved.get("note"):
                raise RuntimeError("review override or reason was not persisted")
            status, raw_csv, _ = api.call("POST", "/api/ordering/export", {"store": STORE, "settings": defaults})
            if status != 200:
                raise RuntimeError(f"CSV export failed with HTTP {status}")
            exported = list(csv.DictReader(raw_csv.decode("utf-8-sig").splitlines()))
            csv_row = next((item for item in exported if item.get("Product ID") == TARGET_SKU), None)
            if len(exported) != 1 or not csv_row or csv_row.get("Evidence ID") != target["id"] or csv_row.get("Action") != "buy" or csv_row.get("Cases") != "2" or csv_row.get("Suggested cases") != "4" or not csv_row.get("Note"):
                raise RuntimeError("CSV export lost the reviewed override, reason, or original suggestion")
            status, raw_report, _ = api.call("POST", "/api/ordering/report", {"store": STORE, "settings": defaults})
            if status != 200:
                raise RuntimeError(f"report endpoint failed with HTTP {status}")
            report = json.loads(raw_report)
            if report.get("store") != STORE or report.get("rows") is None:
                raise RuntimeError("report endpoint did not return the required structured payload")
            report_row = next((item for item in report["rows"] if item.get("sku") == TARGET_SKU), None)
            expected_shape = {"store", "sku", "name", "action", "cases", "donor", "note", "suggestedAction", "suggestedCases", "evidenceId"}
            if len(report["rows"]) != 1 or not report_row or report_row["note"] != csv_row["Note"] or set(report_row) != expected_shape or report_row.get("action") != "buy" or report_row.get("cases") != 2 or report_row.get("suggestedAction") != "transfer" or report_row.get("suggestedCases") != 4 or report_row.get("evidenceId") != target["id"]:
                raise RuntimeError("structured report omitted draft/evidence values or differs from export")
            if report.get("date") != utc_today.isoformat():
                raise RuntimeError("structured report date did not match current source snapshot")

            # An invalid import must leave the current dataset and reviewed
            # decision intact. Unusable replacements must preserve the draft too.
            latest = helpers.api_json(api, "GET", "/api/ordering/state")
            invalid = [dict(item) for item in upload]
            invalid[0] = {**invalid[0], "content": base64.b64encode(b"garbage,not,a,reorder\n").decode("ascii")}
            import_payload(api, invalid, expected=422)
            after_invalid = helpers.api_json(api, "GET", "/api/ordering/state")
            if latest.get("dataset") != after_invalid.get("dataset") or (after_invalid.get("decisions") or {}).get(target["id"]) != saved:
                raise RuntimeError("failed invalid import lost the active dataset or reviewed draft")
            stale_upload = payload_for(1, date - dt.timedelta(days=45), False)
            for bad_bundle in (stale_upload, [f for f in upload if f["kind"] != "current"]):
                import_payload(api, bad_bundle, expected=422)
                retained = helpers.api_json(api, "GET", "/api/ordering/state")
                if retained.get("dataset") != latest.get("dataset") or retained.get("decisions") != latest.get("decisions"):
                    raise RuntimeError("incomplete or stale input replaced reviewed work")

            # Upload consent is independent and defaults off. A denial check
            # must not make an analysis/provider call.
            if draft_state.get("allowUploadedReports") is not False:
                raise RuntimeError("report import unexpectedly enabled upload-analysis consent")
            status, body, _ = api.call("POST", "/api/ordering/agent", {
                "mode": "live", "store": STORE, "settings": defaults, "list": "regular",
                "question": "Check synthetic data.", "threadId": None, "language": "en",
            })
            if status not in (400, 403, 422) or b"data_approval_required" not in body.lower():
                raise RuntimeError("analysis was not blocked before report consent")
            status, after_denial, _ = api.call("POST", "/api/ordering/export", {"store": STORE, "settings": defaults})
            if status != 200 or after_denial != raw_csv:
                raise RuntimeError("blocked analysis changed the reviewed CSV")
            helpers.api_json(api, "POST", "/api/ordering/agent/permissions", {"allowUploadedReports": True})
            consent = helpers.api_json(api, "GET", "/api/ordering/state")
            if consent.get("allowUploadedReports") is not True:
                raise RuntimeError("upload-analysis consent did not persist while connected")
            helpers.api_json(api, "POST", "/api/ordering/agent/permissions", {"allowUploadedReports": False})
            revoked = helpers.api_json(api, "GET", "/api/ordering/state")
            if revoked.get("allowUploadedReports") is not False:
                raise RuntimeError("upload-analysis consent revocation did not persist")

            # Restart disconnects AI but retains the local dataset and draft.
            helpers.api_json(api, "POST", "/api/stop", {})
            helpers.wait_stopped(process)
            process = helpers.start_host(exe, data_dir, port, temp / "host.log", home, installed_only=True)
            helpers.wait_ready(base_url, process, data_dir)
            local_bearer = helpers.read_local_bearer(data_dir)
            installed = helpers.installed_packages(base_url, local_bearer)
            if not any(item.get("id") == package_manifest["id"] for item in installed):
                raise RuntimeError("installed Ordering package did not persist after process restart")
            api = helpers.browser_api(base_url, local_bearer)
            offline = helpers.api_json(api, "GET", "/api/ordering/state")
            if not offline["workspaceReady"] or offline["providerConnected"] or offline["allowUploadedReports"]:
                raise RuntimeError("expected local workspace only after restart")
            if not offline.get("dataset") or offline["decisions"].get(target["id"]) != saved:
                raise RuntimeError("local draft unavailable before provider reconnect")
            models = helpers.api_json(api, "POST", "/api/ordering/agent/provider/models", {}).get("models", [])
            if "@preset/auto" not in models:
                raise RuntimeError("verified provider catalog unavailable after restart")
            helpers.api_json(api, "POST", "/api/ordering/agent/provider", {"provider": "badlands", "model": "@preset/auto"})
            reopened = helpers.api_json(api, "GET", "/api/ordering/state")
            if not reopened.get("dataset") or reopened.get("allowUploadedReports") is not False:
                raise RuntimeError("reports did not reopen with consent off after reconnect")
            sku_decisions = reopened.get("decisions") or {}
            if sku_decisions.get(target["id"]) != saved:
                raise RuntimeError("reviewed draft did not survive restart/reconnect")
            return {"result": "passed", "comparisons": verified, "provider_calls": "catalog and preset checks only; no model analysis", "ordered_results_per_case": 31, "override": "SKU 100101 transfer 4 -> buy 2 with reason", "report": "structured evidence-linked draft checked", "restart": "draft reopened offline with consent off", "miniapp_restart": "signed Ordering package remained installed after process restart"}
        finally:
            if process.poll() is None:
                if api is not None:
                    try:
                        helpers.api_json(api, "POST", "/api/stop", {})
                    except Exception:
                        pass
                helpers.wait_stopped(process)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", required=True, type=Path)
    parser.add_argument("--profile", required=True, type=Path, help="profile directory containing openrouter.dpapi")
    parser.add_argument("--package", type=Path, default=helpers.DEFAULT_PACKAGE, help="signed Ordering.lileapp package")
    args = parser.parse_args()
    revision = subprocess.check_output(["git", "-C", UPSTREAM, "rev-parse", "HEAD"], text=True).strip()
    if revision != "7d666c0682c2b88f94319b540a636fe03e569152" or subprocess.check_output(
        ["git", "-C", UPSTREAM, "status", "--porcelain", "--", "server", "src", "fixtures"]
    ):
        parser.error("reference requires clean Cellar 7d666c0 in sibling liquor-ordering-poc")
    exe = args.exe.resolve(strict=True)
    profile = args.profile.resolve(strict=True)
    package_path = args.package.resolve(strict=True)
    if not (profile / "openrouter.dpapi").is_file():
        parser.error("--profile must contain openrouter.dpapi")
    print(json.dumps(weekly_check(exe, profile, package_path), ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"FAIL {type(error).__name__}: {str(error)[:300]}")
        raise SystemExit(1)
