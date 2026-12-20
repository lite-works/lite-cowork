"""Check the 35bcf7f CSV baseline against the independent oracle.

The oracle in ledger_oracle.py predicts the review outcome from the
documented rules alone. This check compares that prediction with the
baseline engine that ships in the repository, so the expectations are
anchored before the new adapters and routes arrive.

Usage:
    python -B tests/reports/check_baseline.py [--output-dir DIR]
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import ledger_fixtures as fixtures  # noqa: E402
import ledger_oracle as oracle  # noqa: E402

ROOT = HERE.parents[1]
REFERENCE_PATTERN = re.compile("^ledger\\.csv \u00b7 row \\d+$", re.IGNORECASE)


def baseline_model(csv_path: Path) -> dict:
    """Run the shipped baseline engine over one CSV and return its model."""
    result = subprocess.run(
        ["node", str(HERE / "baseline_model.mjs"), str(csv_path)],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=120,
    )
    if result.returncode != 0:
        raise RuntimeError(f"the baseline engine failed: {result.stderr.strip()[:400]}")
    return json.loads(result.stdout)


def check_fixtures(fixtures_set: fixtures.FixtureSet) -> list[str]:
    """Read every generated format back and report what failed."""
    failures: list[str] = []

    rows = fixtures.read_csv_rows(fixtures_set.file("csv"))
    if rows[0] != list(fixtures.CANONICAL_HEADER):
        failures.append(f"csv header is {rows[0]}")
    if len(rows) - 1 != len(fixtures.CANONICAL_ROWS):
        failures.append(f"csv holds {len(rows) - 1} data rows, expected {len(fixtures.CANONICAL_ROWS)}")
    if rows[1][0] != "001":
        failures.append(f"csv identifier is {rows[1][0]!r}, expected the text '001'")

    from openpyxl import load_workbook

    book = load_workbook(fixtures_set.file("xlsx"))
    sheet = book["Ledger"]
    identifier = sheet.cell(row=2, column=1)
    if identifier.value != fixtures.FORMAT_ROWS["xlsx"][0] or not isinstance(identifier.value, str):
        failures.append(f"xlsx identifier is {identifier.value!r}, expected text {fixtures.FORMAT_ROWS['xlsx'][0]!r}")
    if sheet.cell(row=2, column=5).value != fixtures.FORMULA_LIKE_TEXT or sheet.cell(row=2, column=5).data_type == "f":
        failures.append("xlsx lost or executed the formula-like literal description")
    if sheet.max_row != 2:
        failures.append(f"xlsx holds {sheet.max_row - 1} data rows, expected 1")

    from docx import Document

    document = Document(fixtures_set.file("docx"))
    table = document.tables[0]
    if [cell.text for cell in table.rows[0].cells] != list(fixtures.CANONICAL_HEADER):
        failures.append("docx table header does not match")
    if len(table.rows) - 1 != 1 or table.rows[1].cells[0].text != fixtures.FORMAT_ROWS["docx"][0]:
        failures.append("docx table does not contain its one expected row")

    text = fixtures_set.file("txt").read_text(encoding="utf-8")
    text_lines = [line for line in text.splitlines() if line.strip()]
    if len(text_lines) - 1 != 1 or fixtures.FORMAT_ROWS["txt"][0] not in text_lines[1]:
        failures.append("txt does not contain its one expected row")

    pdf_path = fixtures_set.file("pdf")
    pdf_bytes = pdf_path.read_bytes()
    expected_pdf_row = ",".join(fixtures.FORMAT_ROWS["pdf"])
    if expected_pdf_row.encode("ascii") not in pdf_bytes:
        failures.append("pdf does not hold the drawn id,amount,kind,currency row")
    from pypdf import PdfReader
    extracted_pdf = "\n".join(page.extract_text() or "" for page in PdfReader(pdf_path).pages)
    if expected_pdf_row not in extracted_pdf:
        failures.append(f"PDF text readback is missing {expected_pdf_row!r}: {extracted_pdf!r}")

    duplicate_rows = fixtures.read_csv_rows(fixtures_set.file("duplicate_csv"))
    if duplicate_rows[1] != list(fixtures.CANONICAL_ROWS[0]):
        failures.append("cross-file duplicate differs from the original figure")

    broken = fixtures_set.file("unreadable").read_bytes()
    try:
        broken.decode("utf-8")
        failures.append("the unreadable fixture decodes as text")
    except UnicodeDecodeError:
        pass
    return failures


def compare(model: dict, review: oracle.Review) -> list[str]:
    """Compare the baseline model with the oracle predictions."""
    failures: list[str] = []
    totals = {str(total.get("currency")): total for total in model.get("totals", [])}
    for currency, expected_cents, expected_entries in (("USD", 85, 2), ("EUR", 400, 1)):
        total = totals.get(currency)
        if total is None:
            failures.append(f"the baseline has no {currency} total")
            continue
        if int(total.get("amountCents", 0)) != expected_cents:
            failures.append(f"the baseline {currency} total is {total.get('amountCents')}, expected {expected_cents}")
        if int(total.get("entryCount", 0)) != expected_entries:
            failures.append(f"the baseline {currency} entry count is {total.get('entryCount')}, expected {expected_entries}")

    included_ids = [str(entry.get("id")) for entry in model.get("included", [])]
    expected_ids = [entry.identifier for entry in review.included]
    if included_ids != expected_ids:
        failures.append(f"the baseline included {included_ids}, the oracle expected {expected_ids}")

    statuses: dict[str, int] = {}
    for entry in model.get("entries", []):
        status = str(entry.get("status"))
        statuses[status] = statuses.get(status, 0) + 1
    expected_statuses: dict[str, int] = {}
    for entry in review.entries:
        expected_statuses[entry.status] = expected_statuses.get(entry.status, 0) + 1
    if statuses != expected_statuses:
        failures.append(f"the baseline statuses are {statuses}, the oracle expected {expected_statuses}")

    issues = model.get("issues", [])
    codes = {str(issue.get("code")): str(issue.get("severity")) for issue in issues}
    if codes.get("duplicate-identical") != "info":
        failures.append(f"the baseline did not report duplicate-identical as info: {codes}")
    if codes.get("duplicate-conflict") != "error":
        failures.append(f"the baseline did not report duplicate-conflict as error: {codes}")

    for entry in model.get("included", []):
        if not REFERENCE_PATTERN.match(str(entry.get("reference", ""))):
            failures.append(f"the baseline reference {entry.get('reference')!r} is not a row reference")

    for bucket in review.coverage().values():
        if not bucket["conserved"]:
            failures.append(f"the oracle lost rows for {bucket}")

    sources = model.get("sources", [])
    if len(sources) != len(fixtures.CANONICAL_ROWS):
        failures.append(f"the baseline keeps {len(sources)} source records for {len(fixtures.CANONICAL_ROWS)} rows")
    return failures


def divergences(model: dict, review: oracle.Review) -> list[str]:
    """Rules the baseline applies that the oracle does not predict.

    These are reported, never copied into the oracle and never failed:
    the oracle must stay hand-derived from the documented rules.
    """
    found: list[str] = []
    oracle_codes = set(review.codes())
    for issue in model.get("issues", []):
        code = str(issue.get("code"))
        if code not in oracle_codes:
            found.append(f'the baseline also reports {code} ({issue.get("severity")}): {issue.get("message")}')
    return found


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, help="keep the generated fixtures here")
    arguments = parser.parse_args()
    workdir = arguments.output_dir or Path(tempfile.mkdtemp(prefix="lite-reports-baseline-"))
    workdir.mkdir(parents=True, exist_ok=True)

    fixtures_set = fixtures.build_fixtures(workdir / "workspace")
    failures = check_fixtures(fixtures_set)

    review = oracle.review_rows(fixtures_set.canonical_rows())
    try:
        model = baseline_model(fixtures_set.file("csv"))
    except Exception as error:  # noqa: BLE001 - the check reports the reason
        model = {}
        failures.append(str(error))
    noted: list[str] = []
    if model:
        failures.extend(compare(model, review))
        noted = divergences(model, review)

    summary = {
        "result": "pass" if not failures else "fail",
        "failures": failures,
        "fixtures": str(workdir),
        "oracle": {
            "totals": review.totals,
            "included": [entry.identifier for entry in review.included],
            "statuses": {entry.status: sum(1 for other in review.entries if other.status == entry.status) for entry in review.entries},
            "issueCodes": review.codes(),
            "coverage": review.coverage(),
        },
        "baseline": {
            "totals": model.get("totals", []),
            "included": [entry.get("id") for entry in model.get("included", [])],
            "issueCodes": [issue.get("code") for issue in model.get("issues", [])],
            "coverage": model.get("coverage", []),
        },
        "pending": [item["rule"] for item in oracle.PENDING_EXPECTATIONS],
        "divergences": noted,
    }
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    return 0 if not failures else 1


if __name__ == "__main__":
    sys.exit(main())
