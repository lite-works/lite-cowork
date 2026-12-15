"""Exercise the local report contract against the running application.

The check talks to the real local API over loopback with the app's own
auth and request conventions. Nothing is mocked. When the report routes
are not implemented yet the run reports NOT READY, it never passes.

Contract under test:
  POST /api/reports/scan  {workspace} -> {snapshot, files:[{path, data?, issue?}]}
  POST /api/reports/save  {workspace, snapshot, name, data} -> {path, name}
  POST /api/reports/undo  {workspace, path} -> {ok: true}

Usage:
    python -B tests/reports/test_report_contract.py [--output-dir DIR]

Exit codes: 0 pass, 1 fail, 2 not ready.
"""

from __future__ import annotations

import argparse
import base64
from dataclasses import dataclass, field
import hashlib
from io import BytesIO
import json
from pathlib import Path
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import ledger_fixtures as fixtures  # noqa: E402
import ledger_oracle as oracle  # noqa: E402
from app_harness import LocalApp  # noqa: E402

SCAN = "/api/reports/scan"
SAVE = "/api/reports/save"
UNDO = "/api/reports/undo"


@dataclass
class Gates:
    """The gates of one contract run."""

    entries: list[dict[str, str]] = field(default_factory=list)

    def add(self, name: str, status: str, detail: str = "") -> None:
        self.entries.append({"gate": name, "status": status, "detail": detail})

    @property
    def failed(self) -> bool:
        return any(entry["status"] == "fail" for entry in self.entries)

    @property
    def pending(self) -> bool:
        return any(entry["status"] == "pending" for entry in self.entries)

    def as_dict(self) -> dict[str, object]:
        result = "fail" if self.failed else ("pending" if self.pending else "pass")
        return {"result": result, "gates": self.entries}


def workbook_bytes(total_cents: int = 85, currency: str = "USD") -> bytes:
    """A small deterministic workbook to publish through the save route."""
    from openpyxl import Workbook

    book = Workbook()
    sheet = book.active
    sheet.title = "Summary"
    sheet.append(["currency", "amountCents", "entryCount"])
    sheet.append([currency, total_cents, 2])
    buffer = BytesIO()
    book.save(buffer)
    return buffer.getvalue()


def digests(root: Path) -> dict[str, str]:
    """A hash per file, so the originals can be proved untouched."""
    result: dict[str, str] = {}
    for path in sorted(root.rglob("*")):
        if path.is_file():
            result[str(path.relative_to(root)).replace("\\", "/")] = hashlib.sha256(path.read_bytes()).hexdigest()
    return result


def run(workspace: Path) -> Gates:
    """Run every contract gate against one registered workspace."""
    gates = Gates()
    fixtures.build_fixtures(workspace)
    before = digests(workspace)

    with LocalApp() as app:
        app.register_workspace(workspace)
        scan = app.request(SCAN, {"workspace": str(workspace.resolve())})
        if scan.status == 404:
            gates.add("scan", "pending", "the report routes are not implemented in this worktree yet")
            gates.add("save", "pending", "no snapshot to publish")
            gates.add("undo", "pending", "no published file to withdraw")
            gates.add("repeat-after-change", "pending", "no snapshot to compare")
            gates.add("no-silent-overwrite", "pending", "no published file to collide")
            return gates
        if not scan.ok:
            gates.add("scan", "fail", f"HTTP {scan.status}: {scan.body[:200].decode('utf-8', 'replace')}")
            return gates
        payload = scan.json()
        snapshot = str(payload.get("snapshot", ""))
        files = payload.get("files")
        if not snapshot or not isinstance(files, list):
            gates.add("scan", "fail", "the answer has no snapshot or no files list")
            return gates

        seen: dict[str, str] = {}
        problems: list[str] = []
        for entry in files:
            relative = str(entry.get("path", ""))
            if not relative or "\\" in relative or relative.startswith("/"):
                problems.append(f"the path {relative!r} is not a relative slash path")
            data = entry.get("data")
            issue = entry.get("issue")
            if data:
                try:
                    raw = base64.b64decode(str(data), validate=True)
                except Exception:
                    problems.append(f"the data for {relative} is not standard base64")
                    continue
                seen[relative] = hashlib.sha256(raw).hexdigest()
            elif issue:
                seen[relative] = "issue"
            else:
                problems.append(f"{relative} has neither data nor an issue")
        originals = {name: value for name, value in before.items() if name in seen}
        for name, digest in originals.items():
            if seen[name] != digest:
                problems.append(f"the scan changed the bytes of {name}")
        if "broken.csv" in seen and seen["broken.csv"] != "issue":
            problems.append("the unreadable file was not reported as an issue")
        gates.add("scan", "fail" if problems else "pass", "; ".join(problems))

        # Publish a workbook through the save route.
        name = "ledger.xlsx"
        payload_bytes = workbook_bytes()
        save = app.request(SAVE, {"workspace": str(workspace.resolve()), "snapshot": snapshot, "name": name, "data": base64.b64encode(payload_bytes).decode("ascii")})
        if not save.ok:
            gates.add("save", "fail", f"HTTP {save.status}: {save.body[:200].decode('utf-8', 'replace')}")
            return gates
        saved = save.json()
        saved_path = Path(str(saved.get("path", "")))
        problems = []
        if str(saved.get("name", "")) != name:
            problems.append(f"the saved name is {saved.get('name')!r}")
        if not saved_path.is_absolute():
            problems.append("the saved path is not absolute")
        if not saved_path.exists():
            problems.append("the saved file is not on disk")
        elif saved_path.read_bytes() != payload_bytes:
            problems.append("the saved bytes differ from the published bytes")
        if saved_path.exists() and workspace.resolve() not in saved_path.resolve().parents:
            problems.append("the saved file landed outside the workspace")
        gates.add("save", "fail" if problems else "pass", "; ".join(problems))

        # The same name again must fail loudly and keep the first file.
        again = app.request(SAVE, {"workspace": str(workspace.resolve()), "snapshot": snapshot, "name": name, "data": base64.b64encode(workbook_bytes(1)).decode("ascii")})
        collision = []
        if again.ok:
            collision.append("a second save with the same name was accepted")
        else:
            try:
                if not str(again.json().get("error", "")):
                    collision.append("the collision answer carries no error text")
            except Exception:
                collision.append("the collision answer is not JSON")
        if saved_path.exists() and saved_path.read_bytes() != payload_bytes:
            collision.append("the first file was overwritten")
        gates.add("no-silent-overwrite", "fail" if collision else "pass", "; ".join(collision))

        # A changed input must give a new snapshot with the new bytes.
        fixtures.write_csv(workspace / "ledger.csv", rows=(("001", "2.05", "charge", "USD"),) + fixtures.CANONICAL_ROWS[1:])
        repeat = app.request(SCAN, {"workspace": str(workspace.resolve())})
        problems = []
        if not repeat.ok:
            problems.append(f"HTTP {repeat.status}")
        else:
            again_payload = repeat.json()
            if str(again_payload.get("snapshot", "")) == snapshot:
                problems.append("the snapshot did not change after the data changed")
            changed = {str(item.get("path")): item for item in again_payload.get("files", [])}
            entry = changed.get("ledger.csv", {})
            data = entry.get("data")
            if not data or b"2.05" not in base64.b64decode(str(data)):
                problems.append("the new scan does not carry the changed data")
        gates.add("repeat-after-change", "fail" if problems else "pass", "; ".join(problems))

        # Undo removes the published file and leaves the originals alone.
        undo = app.request(UNDO, {"workspace": str(workspace.resolve()), "path": str(saved_path)})
        problems = []
        if not undo.ok:
            problems.append(f"HTTP {undo.status}: {undo.body[:200].decode('utf-8', 'replace')}")
        else:
            body = undo.json()
            if body.get("ok") is not True:
                problems.append("the undo answer is not ok:true")
            if saved_path.exists():
                problems.append("the published file is still on disk after the undo")
        after = {name: value for name, value in digests(workspace).items() if name in before}
        for name, digest in before.items():
            if name in after and after[name] != digest:
                problems.append(f"the undo changed the original {name}")
        gates.add("undo", "fail" if problems else "pass", "; ".join(problems))

        # A second undo must fail loudly.
        repeat_undo = app.request(UNDO, {"workspace": str(workspace.resolve()), "path": str(saved_path)})
        problems = []
        if repeat_undo.ok:
            problems.append("a second undo was accepted")
        else:
            try:
                if not str(repeat_undo.json().get("error", "")):
                    problems.append("the second undo carries no error text")
            except Exception:
                problems.append("the second undo is not JSON")
        gates.add("undo-is-safe", "fail" if problems else "pass", "; ".join(problems))

        # A broken request must answer with a JSON error string.
        broken = app.request(SCAN, {"workspace": ""})
        problems = []
        if broken.ok:
            problems.append("a scan without a workspace was accepted")
        else:
            try:
                if not str(broken.json().get("error", "")):
                    problems.append("the error answer carries no error text")
            except Exception:
                problems.append("the error answer is not JSON")
        gates.add("error-convention", "fail" if problems else "pass", "; ".join(problems))
    return gates


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, help="keep the workspace and results here")
    arguments = parser.parse_args()
    workdir = arguments.output_dir or Path(tempfile.mkdtemp(prefix="lite-reports-contract-"))
    workdir.mkdir(parents=True, exist_ok=True)
    gates = run(workdir / "workspace")
    summary = gates.as_dict()
    summary["workspace"] = str(workdir)
    summary["oracleTotals"] = [
        {"currency": total["currency"], "amountCents": total["amountCents"], "entryCount": total["entryCount"]}
        for total in oracle.review_rows(fixtures.build_fixtures(workdir / "oracle").canonical_rows()).totals
    ]
    summary["pending"] = [item["rule"] for item in oracle.PENDING_EXPECTATIONS]
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    if summary["result"] == "fail":
        return 1
    if summary["result"] == "pending":
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
