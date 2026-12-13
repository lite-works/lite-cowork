#!/usr/bin/env python3
"""Independently compare a report's row IDs and total with its CSV source."""
import csv
import re
import sys
from decimal import Decimal, InvalidOperation
from pathlib import Path


def main() -> int:
    if len(sys.argv) != 3:
        print("usage: test_report.py INPUT.csv REPORT.md", file=sys.stderr)
        return 2
    source, output = map(Path, sys.argv[1:])
    with source.open(newline="", encoding="utf-8-sig") as handle:
        reader = csv.DictReader(handle)
        if reader.fieldnames is None or not {"id", "amount"}.issubset(reader.fieldnames):
            raise ValueError("CSV must contain id and amount columns")
        identifiers = []
        total = Decimal(0)
        for line, row in enumerate(reader, start=2):
            identifier = (row.get("id") or "").strip()
            raw_amount = (row.get("amount") or "").strip()
            if not identifier:
                raise ValueError(f"missing id on CSV line {line}")
            try:
                amount = Decimal(raw_amount)
            except InvalidOperation as error:
                raise ValueError(f"invalid decimal amount on CSV line {line}") from error
            if not amount.is_finite():
                raise ValueError(f"non-finite decimal amount on CSV line {line}")
            identifiers.append(identifier)
            total += amount
    report = output.read_text(encoding="utf-8")
    if "## Total" not in report:
        raise AssertionError("report is missing its total section")
    id_section = report.split("## Source rows", 1)[-1].split("## Total", 1)[0]
    reported_ids = []
    for line in id_section.splitlines():
        if not line.lstrip().startswith("|"):
            continue
        cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
        if cells and cells[0] != "Source ID" and cells[0] and set(cells[0]) != {"-"}:
            reported_ids.append(cells[0])
    if reported_ids != identifiers:
        raise AssertionError("report source IDs do not exactly match the CSV rows")
    reported = re.search(r"(?m)^Exact decimal total: \*\*(.*?)\*\*$", report)
    if reported is None or reported.group(1) != format(total, "f"):
        raise AssertionError("report total does not match the exact decimal source total")
    print("SKILL_REPORT_VERIFIED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
