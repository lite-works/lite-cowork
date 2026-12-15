"""Run every report QA check and print one compact summary.

Usage:
    python -B tests/reports/check.py [--output-dir DIR] [--strict]

Exit codes: 0 when no gate failed, 1 when a gate failed, 2 when only
pending gates remain. With --strict a pending gate also fails the run,
which is the mode to use before the report routes and the report UI are
merged.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
CHECKS = ("check_baseline.py", "test_report_contract.py", "test_report_ui.py")


def run_check(script: str, workdir: Path) -> dict[str, object]:
    """Run one check script and read its JSON summary."""
    result = subprocess.run(
        [sys.executable, "-B", str(HERE / script), "--output-dir", str(workdir / script.replace(".py", ""))],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=600,
    )
    try:
        summary = json.loads(result.stdout)
    except Exception:
        summary = {"result": "fail", "gates": [{"gate": script, "status": "fail", "detail": result.stdout[-400:] + result.stderr[-400:]}]}
    summary["check"] = script
    summary["exitCode"] = result.returncode
    return summary


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, help="keep the fixtures, screenshots and results here")
    parser.add_argument("--strict", action="store_true", help="fail when a gate is still pending")
    arguments = parser.parse_args()
    workdir = arguments.output_dir or Path(tempfile.mkdtemp(prefix="lite-reports-check-"))
    workdir.mkdir(parents=True, exist_ok=True)

    summaries = [run_check(script, workdir) for script in CHECKS]
    failed = [summary for summary in summaries if summary.get("result") == "fail"]
    pending = [summary for summary in summaries if summary.get("result") == "pending"]
    result = "fail" if failed else ("pending" if pending else "pass")

    lines = [f"report QA: {result}"]
    for summary in summaries:
        gates = summary.get("gates", [])
        counted = {"pass": 0, "pending": 0, "fail": 0}
        for gate in gates:
            counted[gate.get("status", "fail")] = counted.get(gate.get("status", "fail"), 0) + 1
        lines.append(
            f"  {summary.get('check')}: {summary.get('result')} "
            f"(pass {counted['pass']}, pending {counted['pending']}, fail {counted['fail']})"
        )
        for gate in gates:
            if gate.get("status") != "pass":
                lines.append(f"      [{gate.get('status')}] {gate.get('gate')}: {gate.get('detail', '')}")
    lines.append(f"  artifacts: {workdir}")
    print("\n".join(lines))
    print(json.dumps({"result": result, "checks": [{"check": s.get("check"), "result": s.get("result"), "exitCode": s.get("exitCode")} for s in summaries]}, indent=2))

    if result == "fail":
        return 1
    if result == "pending":
        return 2 if arguments.strict else 0
    return 0


if __name__ == "__main__":
    sys.exit(main())
