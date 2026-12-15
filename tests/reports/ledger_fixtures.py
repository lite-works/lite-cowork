"""Deterministic synthetic ledger fixtures for the report QA suite.

Every fixture is tiny and English so the expectations stay hand-checkable.
The same ledger is written in several container formats, plus the hostile
cases the report review must survive: a cross-file duplicate, a signed
refund, a formula-like literal and a file that cannot be read at all.

The fixtures never depend on the application: they are input only.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Iterable, Sequence

CANONICAL_HEADER: tuple[str, ...] = ("id", "amount", "kind", "currency")

# The canonical ledger. Hand-derived expectations live in ledger_oracle.py.
CANONICAL_ROWS: tuple[tuple[str, str, str, str], ...] = (
    ("001", "1.05", "charge", "USD"),
    ("001", "1.05", "charge", "USD"),
    ("002", "-0.20", "refund", "USD"),
    ("003", "2.50", "charge", "USD"),
    ("003", "3.50", "charge", "USD"),
    ("004", "4.00", "charge", "EUR"),
)

FORMULA_LIKE_TEXT = "=SUM(1,2)"


@dataclass(frozen=True)
class LedgerRow:
    """One ledger line: the input text plus where it came from."""

    identifier: str
    amount: str
    kind: str
    currency: str
    description: str = ""
    source_file: str = ""
    source_row: int = 0

    def as_dict(self) -> dict[str, object]:
        return {
            "id": self.identifier,
            "amount": self.amount,
            "kind": self.kind,
            "currency": self.currency,
            "description": self.description,
            "file": self.source_file,
            "row": self.source_row,
        }


@dataclass
class FixtureSet:
    """The files written for one review run."""

    root: Path
    paths: dict[str, Path] = field(default_factory=dict)

    def file(self, key: str) -> Path:
        return self.paths[key]

    def all_paths(self) -> list[Path]:
        return [self.paths[key] for key in sorted(self.paths)]

    def canonical_rows(self) -> list[LedgerRow]:
        return [
            LedgerRow(identifier=row[0], amount=row[1], kind=row[2], currency=row[3], source_file="ledger.csv", source_row=index)
            for index, row in enumerate(CANONICAL_ROWS, start=1)
        ]


def _rows_as_text(rows: Sequence[tuple[str, ...]], header: Sequence[str]) -> str:
    """Comma separated text with no blank line at the end."""
    lines = [",".join(header)]
    lines.extend(",".join(row) for row in rows)
    return "\n".join(lines) + "\n"


def write_csv(path: Path, rows: Iterable[Sequence[str]] = CANONICAL_ROWS, header: Sequence[str] = CANONICAL_HEADER) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(_rows_as_text(list(rows), header), encoding="utf-8", newline="")
    return path


def write_xlsx(path: Path, rows: Iterable[Sequence[str]] = CANONICAL_ROWS, header: Sequence[str] = CANONICAL_HEADER) -> Path:
    """A workbook whose identifier column holds text so leading zeros survive."""
    from openpyxl import Workbook

    path.parent.mkdir(parents=True, exist_ok=True)
    book = Workbook()
    sheet = book.active
    sheet.title = "Ledger"
    sheet.append(list(header) + ["description"])
    for index, row in enumerate(rows):
        description = FORMULA_LIKE_TEXT if index == 0 else ""
        sheet.append(list(row) + [description])
        sheet.cell(row=sheet.max_row, column=1).number_format = "@"
        sheet.cell(row=sheet.max_row, column=1).value = str(row[0])
    book.save(path)
    return path


def write_docx(path: Path, rows: Iterable[Sequence[str]] = CANONICAL_ROWS, header: Sequence[str] = CANONICAL_HEADER) -> Path:
    """A document holding one table with a header row."""
    from docx import Document

    path.parent.mkdir(parents=True, exist_ok=True)
    document = Document()
    table = document.add_table(rows=1, cols=len(header))
    for column, name in enumerate(header):
        table.rows[0].cells[column].text = name
    for row in rows:
        cells = table.add_row().cells
        for column, value in enumerate(row):
            cells[column].text = str(value)
    document.save(path)
    return path


def write_txt(path: Path, rows: Iterable[Sequence[str]] = CANONICAL_ROWS, header: Sequence[str] = CANONICAL_HEADER) -> Path:
    """Aligned columns with a header line."""
    path.parent.mkdir(parents=True, exist_ok=True)
    widths = [max(len(str(header[index])), *(len(str(row[index])) for row in rows)) for index in range(len(header))]
    lines = []
    for row in (header, *rows):
        lines.append("  ".join(str(value).ljust(widths[index]) for index, value in enumerate(row)).rstrip())
    path.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="")
    return path


def write_pdf(path: Path, rows: Iterable[Sequence[str]] = CANONICAL_ROWS, header: Sequence[str] = CANONICAL_HEADER) -> Path:
    """A text PDF whose lines read like id,amount pairs."""
    from reportlab.pdfgen import canvas

    path.parent.mkdir(parents=True, exist_ok=True)
    page = canvas.Canvas(str(path), pagesize=(300, 200), pageCompression=0)
    page.setFont("Courier", 9)
    top = 180
    page.drawString(20, top, ",".join(header))
    for index, row in enumerate(rows, start=1):
        page.drawString(20, top - 14 * index, f"{row[0]},{row[1]}")
    page.showPage()
    page.save()
    return path


def write_unreadable(path: Path) -> Path:
    """A file that claims to be a ledger but holds binary noise."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"\x00\x01\x02not a ledger\x00\xff")
    return path


def build_fixtures(root: Path) -> FixtureSet:
    """Write every fixture into root and return the set."""
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True)
    fixtures = FixtureSet(root=root)
    fixtures.paths["csv"] = write_csv(root / "ledger.csv")
    fixtures.paths["xlsx"] = write_xlsx(root / "ledger.xlsx")
    fixtures.paths["docx"] = write_docx(root / "ledger.docx")
    fixtures.paths["txt"] = write_txt(root / "ledger.txt")
    fixtures.paths["pdf"] = write_pdf(root / "ledger.pdf")
    # The same figure in another file: a cross-file duplicate.
    fixtures.paths["duplicate_csv"] = write_csv(root / "copy" / "ledger-copy.csv", rows=CANONICAL_ROWS[:1])
    fixtures.paths["unreadable"] = write_unreadable(root / "broken.csv")
    return fixtures


def read_csv_rows(path: Path) -> list[list[str]]:
    """Read a CSV back without touching the application."""
    import csv

    with Path(path).open("r", encoding="utf-8", newline="") as handle:
        return [row for row in csv.reader(handle) if row]
