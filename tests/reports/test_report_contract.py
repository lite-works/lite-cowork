"""Real-app scan/save/undo API contract test. No routes are mocked."""

from __future__ import annotations

import argparse
import base64
import hashlib
from io import BytesIO
import json
from pathlib import Path
import sys
import tempfile
from typing import Any

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import ledger_fixtures as fixtures  # noqa: E402
from app_harness import ApiError, LocalApp  # noqa: E402


class Checks:
    def __init__(self) -> None:
        self.items: list[dict[str, str]] = []

    def expect(self, name: str, condition: bool, detail: str = "") -> None:
        self.items.append({"name": name, "status": "pass" if condition else "fail", "detail": detail})

    @property
    def failures(self) -> list[dict[str, str]]:
        return [item for item in self.items if item["status"] == "fail"]

    def result(self) -> str:
        return "fail" if self.failures else "pass"


def hashes(root: Path) -> dict[str, str]:
    return {
        str(path.relative_to(root)).replace("\\", "/"): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in sorted(root.rglob("*")) if path.is_file()
    }


def workbook_bytes() -> bytes:
    from openpyxl import Workbook

    book = Workbook()
    sheet = book.active
    sheet.title = "Summary"
    sheet.append(["Currency", "Total", "Entries"])
    sheet.append(["USD", 12.60, 6])
    sheet.append(["EUR", 4.00, 1])
    output = BytesIO()
    book.save(output)
    return output.getvalue()


def require_json(checks: Checks, response, name: str) -> dict[str, Any]:
    try:
        return response.json()
    except Exception as error:  # noqa: BLE001
        checks.expect(name, False, f"not JSON: {error}; HTTP {response.status}")
        return {}


def run(workspace: Path) -> dict[str, object]:
    checks = Checks()
    fixtures_set = fixtures.build_fixtures(workspace)
    original_hashes = hashes(workspace)
    expected_paths = {path.relative_to(workspace).as_posix() for path in fixtures_set.all_paths()}
    saved_bytes = workbook_bytes()
    with LocalApp(rebuild=True) as app:
        registration = app.register_workspace(workspace)
        checks.expect("explicit workspace registration", bool(registration.get("id")), json.dumps(registration))

        first = app.request("/api/reports/scan", {"workspace": registration["id"]})
        checks.expect("scan is POST and accepted", first.ok, f"HTTP {first.status}")
        if not first.ok:
            return {"result": "fail", "checks": checks.items, "workspace": str(workspace)}
        first_payload = require_json(checks, first, "scan JSON")
        first_snapshot = str(first_payload.get("snapshot", ""))
        files = first_payload.get("files", [])
        paths = {str(item.get("path")) for item in files}
        checks.expect("every synthetic file is accounted for", paths == expected_paths, f"missing={sorted(expected_paths - paths)} unexpected={sorted(paths - expected_paths)}")
        by_path = {str(item.get("path")): item for item in files}
        for relative in sorted(expected_paths - {"broken.csv"}):
            entry = by_path.get(relative, {})
            try:
                decoded = base64.b64decode(str(entry.get("data", "")), validate=True)
            except Exception as error:  # noqa: BLE001
                checks.expect(f"scan bytes: {relative}", False, str(error))
                continue
            checks.expect(f"scan bytes: {relative}", decoded == (workspace / Path(relative)).read_bytes(), "raw bytes preserved")
        broken = by_path.get("broken.csv", {})
        checks.expect("unreadable file is explicit", bool(broken.get("issue")) and not broken.get("data"), str(broken.get("issue", "missing issue")))
        checks.expect("scan leaves original hashes unchanged", hashes(workspace) == original_hashes)

        # Publish a valid workbook to a new name, then prove that a same-name
        # request is rejected and does not silently replace it.
        first_name = "qa-contract-first.xlsx"
        first_save = app.request("/api/reports/save", {
            "workspace": registration["id"], "snapshot": first_snapshot, "name": first_name,
            "data": base64.b64encode(saved_bytes).decode("ascii"),
        })
        checks.expect("save valid workbook", first_save.ok, f"HTTP {first_save.status}: {first_save.body[:160]!r}")
        if not first_save.ok:
            return {"result": "fail", "checks": checks.items, "workspace": str(workspace)}
        first_receipt = require_json(checks, first_save, "save JSON")
        first_path = Path(str(first_receipt.get("path", "")))
        checks.expect("save receipt path/name", first_path.is_absolute() and first_receipt.get("name") == first_name, str(first_receipt))
        checks.expect("output uses reserved folder", first_path.parent == workspace / "Lite Reports")
        checks.expect("published bytes match", first_path.is_file() and first_path.read_bytes() == saved_bytes)

        collision = app.request("/api/reports/save", {
            "workspace": registration["id"], "snapshot": first_snapshot, "name": first_name,
            "data": base64.b64encode(workbook_bytes()).decode("ascii"),
        })
        collision_body = require_json(checks, collision, "collision error JSON")
        checks.expect("same-name collision fails", not collision.ok and bool(collision_body.get("error")), f"HTTP {collision.status}: {collision_body}")
        checks.expect("collision preserves first bytes", first_path.is_file() and first_path.read_bytes() == saved_bytes)

        # Outputs live under Lite Reports and must not affect a rescanned
        # snapshot; same-name collision aside, a fresh name is allowed.
        rescan_outputs = app.request("/api/reports/scan", {"workspace": registration["id"]})
        second_scan = require_json(checks, rescan_outputs, "scan with published output JSON") if rescan_outputs.ok else {}
        checks.expect("reserved output is excluded from scan", rescan_outputs.ok and {str(item.get("path")) for item in second_scan.get("files", [])} == expected_paths)

        fresh_name = "qa-contract-fresh.xlsx"
        fresh_save = app.request("/api/reports/save", {
            "workspace": registration["id"], "snapshot": first_snapshot, "name": fresh_name,
            "data": base64.b64encode(saved_bytes).decode("ascii"),
        })
        checks.expect("fresh name succeeds", fresh_save.ok, f"HTTP {fresh_save.status}: {fresh_save.body[:160]!r}")
        fresh_receipt = require_json(checks, fresh_save, "fresh save JSON") if fresh_save.ok else {}
        fresh_path = Path(str(fresh_receipt.get("path", "")))

        # A changed input invalidates the prior scan; the next scan receives
        # a new snapshot and reads the new bytes.
        changed_rows = fixtures.CANONICAL_ROWS + (("005", "1.00", "charge", "USD"),)
        fixtures.write_csv(workspace / "ledger.csv", changed_rows)
        changed_hashes = hashes(workspace)
        stale = app.request("/api/reports/save", {
            "workspace": registration["id"], "snapshot": first_snapshot, "name": "qa-stale.xlsx",
            "data": base64.b64encode(saved_bytes).decode("ascii"),
        })
        stale_body = require_json(checks, stale, "stale snapshot JSON")
        checks.expect("changed inputs invalidate old snapshot", not stale.ok and bool(stale_body.get("error")), f"HTTP {stale.status}: {stale_body}")
        rescanned = app.request("/api/reports/scan", {"workspace": registration["id"]})
        rescanned_payload = require_json(checks, rescanned, "changed scan JSON") if rescanned.ok else {}
        checks.expect("repeat gets a new snapshot", rescanned.ok and rescanned_payload.get("snapshot") not in ("", first_snapshot))
        current = {str(item.get("path")): item for item in rescanned_payload.get("files", [])}
        try:
            changed_csv = base64.b64decode(str(current["ledger.csv"]["data"]), validate=True)
            checks.expect("repeat sees changed row", b"005,1.00,charge,USD" in changed_csv)
        except Exception as error:  # noqa: BLE001
            checks.expect("repeat sees changed row", False, str(error))

        # Undo must refuse an output changed externally and preserve it.
        external = app.request("/api/reports/undo", {"workspace": registration["id"], "path": str(first_path)})
        checks.expect("unedited receipt can be undone", external.ok, f"HTTP {external.status}: {external.body[:160]!r}")
        if external.ok:
            checks.expect("normal undo removes output", not first_path.exists())
        # An externally edited file can no longer be safely undone. Use the
        # fresh file and modify its OOXML bytes without losing validity.
        from openpyxl import load_workbook
        if fresh_path.exists():
            book = load_workbook(fresh_path)
            book["Summary"]["E1"] = "external edit"
            book.save(fresh_path)
            modified = fresh_path.read_bytes()
            edited_undo = app.request("/api/reports/undo", {"workspace": registration["id"], "path": str(fresh_path)})
            edited_body = require_json(checks, edited_undo, "edited output undo error JSON")
            checks.expect("undo refuses externally edited output", not edited_undo.ok and bool(edited_body.get("error")), f"HTTP {edited_undo.status}: {edited_body}")
            checks.expect("external edit stays on disk", fresh_path.is_file() and fresh_path.read_bytes() == modified)

        # All originals except the deliberately changed input remain byte exact.
        final_hashes = hashes(workspace)
        for relative, digest in changed_hashes.items():
            if relative.startswith("Lite Reports/"):
                continue
            checks.expect(f"original preserved: {relative}", final_hashes.get(relative) == digest)

    return {
        "result": checks.result(),
        "checks": checks.items,
        "workspace": str(workspace),
        "expectedMixedTotals": [{"currency": c, "amountCents": cents, "entryCount": count} for c, cents, count in fixtures.MIXED_EXPECTED_TOTALS],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, help="keep the workspace and results here")
    args = parser.parse_args()
    output = args.output_dir or Path(tempfile.mkdtemp(prefix="lite-reports-contract-"))
    workspace = output / "report-mixed-fixtures"
    result = run(workspace)
    print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0 if result["result"] == "pass" else 1


if __name__ == "__main__":
    sys.exit(main())