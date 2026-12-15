"""Build the integrated web bundle and run every report QA check."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
CHECKS = ("check_baseline.py", "test_report_contract.py", "test_report_ui.py")


def run_check(script: str, workdir: Path) -> dict[str, object]:
    """Run one check script and retain its structured evidence."""
    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    result = subprocess.run(
        [sys.executable, "-B", str(HERE / script), "--output-dir", str(workdir / script.removesuffix(".py"))],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=900,
    )
    try:
        summary = json.loads(result.stdout)
    except Exception as error:  # noqa: BLE001
        summary = {
            "result": "fail",
            "checks": [{"name": "parse test result", "status": "fail", "detail": f"{error}; stdout={result.stdout[-400:]!r}; stderr={result.stderr[-400:]!r}"}],
        }
    summary["check"] = script
    summary["exitCode"] = result.returncode
    if result.returncode != 0 and summary.get("result") == "pass":
        summary["result"] = "fail"
        summary.setdefault("checks", []).append({"name": "process exit", "status": "fail", "detail": f"exit {result.returncode}"})
    return summary


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, help="keep fixtures, outputs, screenshots and JSON results here")
    args = parser.parse_args()
    workdir = args.output_dir or Path(tempfile.mkdtemp(prefix="lite-reports-check-"))
    workdir.mkdir(parents=True, exist_ok=True)

    build = subprocess.run(
        "npm.cmd run build",
        cwd=ROOT / "web",
        shell=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=300,
    )
    build_result = {
        "check": "web build",
        "result": "pass" if build.returncode == 0 else "fail",
        "exitCode": build.returncode,
        "detail": build.stderr[-1200:] if build.returncode else "npm run build exited 0",
    }
    summaries = [build_result]
    if build.returncode == 0:
        summaries.extend(run_check(script, workdir) for script in CHECKS)

    failures = [summary for summary in summaries if summary.get("result") == "fail"]
    overall = "fail" if failures else "pass"
    lines = [f"report QA: {overall}"]
    for summary in summaries:
        lines.append(f"  {summary['check']}: {summary['result']} (exit {summary['exitCode']})")
        if summary.get("detail") and summary["result"] == "fail":
            lines.append(f"    {summary['detail'][:300]}")
        for check in summary.get("checks", []):
            if check.get("status") == "fail":
                lines.append(f"    FAIL {check.get('name')}: {check.get('detail', '')[:260]}")
        for blocker in summary.get("productionBlockers", []):
            lines.append(f"    PRODUCTION BLOCKER {blocker[:260]}")
        if summary.get("result") == "pending":
            lines.append("    PENDING — not a pass")
    lines.append(f"  artifacts: {workdir}")

    report = {"result": overall, "build": build_result, "checks": summaries[1:], "artifacts": str(workdir)}
    (workdir / "report-qa.json").write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    print("\n".join(lines))
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())