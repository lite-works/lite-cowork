#!/usr/bin/env python3
"""Write a Markdown report with source row IDs and an exact decimal total."""
import csv
import sys
from decimal import Decimal, InvalidOperation
from pathlib import Path

from tabulate import tabulate


def main() -> int:
    if len(sys.argv) != 3:
        print("usage: report.py INPUT.csv OUTPUT.md", file=sys.stderr)
        return 2
    source, destination = map(Path, sys.argv[1:])
    with source.open(newline="", encoding="utf-8-sig") as handle:
        reader = csv.DictReader(handle)
        if reader.fieldnames is None or not {"id", "amount"}.issubset(reader.fieldnames):
            raise ValueError("CSV must contain id and amount columns")
        rows = []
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
            rows.append((identifier, raw_amount))
            total += amount
    if not rows:
        raise ValueError("CSV contains no data rows")

    report = "# Table summary\n\n"
    report += "## Source rows\n\n"
    report += tabulate(rows, headers=("Source ID", "Amount"), tablefmt="github", disable_numparse=True)
    report += "\n\n## Total\n\n"
    report += f"Exact decimal total: **{format(total, 'f')}**\n"
    destination.write_text(report, encoding="utf-8", newline="\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
