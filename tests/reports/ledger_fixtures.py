"""Deterministic synthetic ledger fixtures for independent report QA."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Iterable, Sequence

CANONICAL_HEADER: tuple[str, ...] = ("id", "amount", "kind", "currency")
CANONICAL_ROWS: tuple[tuple[str, str, str, str], ...] = (
    ("001", "1.05", "charge", "USD"),
    ("001", "1.05", "charge", "USD"),
    ("002", "-0.20", "refund", "USD"),
    ("003", "2.50", "charge", "USD"),
    ("003", "3.50", "charge", "USD"),
    ("004", "4.00", "charge", "EUR"),
)
FORMAT_ROWS: dict[str, tuple[str, str, str, str]] = {
    "xlsx": ("101", "5.00", "charge", "USD"),
    "docx": ("201", "3.00", "charge", "USD"),
    "txt": ("301", "1.50", "charge", "USD"),
    "pdf": ("401", "2.25", "charge", "USD"),
}
FORMULA_LIKE_TEXT = "=SUM(1,2)"
MIXED_EXPECTED_TOTALS: tuple[tuple[str, int, int], ...] = (("USD", 1260, 6), ("EUR", 400, 1))


@dataclass(frozen=True)
class LedgerRow:
    identifier: str
    amount: str
    kind: str
    currency: str
    description: str = ""
    source_file: str = ""
    source_row: int = 0
    sheet: str = ""
    page: int | None = None
    paragraph: int | None = None

    def as_dict(self) -> dict[str, object]:
        return {
            "id": self.identifier, "amount": self.amount, "kind": self.kind,
            "currency": self.currency, "description": self.description,
            "file": self.source_file, "row": self.source_row, "sheet": self.sheet,
            "page": self.page, "paragraph": self.paragraph,
        }


@dataclass
class FixtureSet:
    root: Path
    paths: dict[str, Path] = field(default_factory=dict)

    def file(self, key: str) -> Path:
        return self.paths[key]

    def all_paths(self) -> list[Path]:
        return [self.paths[key] for key in sorted(self.paths)]

    def canonical_rows(self) -> list[LedgerRow]:
        return [
            LedgerRow(row[0], row[1], row[2], row[3], source_file="ledger.csv", source_row=index)
            for index, row in enumerate(CANONICAL_ROWS, start=2)
        ]

    def mixed_rows(self) -> list[LedgerRow]:
        rows = self.canonical_rows()
        rows.extend((
            LedgerRow(*FORMAT_ROWS["xlsx"], description=FORMULA_LIKE_TEXT, source_file="ledger.xlsx", source_row=2, sheet="Ledger"),
            LedgerRow(*FORMAT_ROWS["docx"], source_file="ledger.docx", source_row=2, sheet="table 1"),
            LedgerRow(*FORMAT_ROWS["txt"], source_file="ledger.txt", source_row=2),
            LedgerRow(*FORMAT_ROWS["pdf"], source_file="ledger.pdf", source_row=2, page=1),
            LedgerRow("001", "1.05", "charge", "USD", source_file="copy/ledger-copy.csv", source_row=2),
        ))
        return rows


def _rows_as_text(rows: Sequence[tuple[str, ...]], header: Sequence[str]) -> str:
    lines = [",".join(header)]
    lines.extend(",".join(row) for row in rows)
    return "\n".join(lines) + "\n"


def write_csv(path: Path, rows: Iterable[Sequence[str]] = CANONICAL_ROWS, header: Sequence[str] = CANONICAL_HEADER) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(_rows_as_text(list(rows), header), encoding="utf-8", newline="")
    return path


def write_xlsx(path: Path, rows: Iterable[Sequence[str]] = CANONICAL_ROWS, header: Sequence[str] = CANONICAL_HEADER) -> Path:
    from openpyxl import Workbook

    path.parent.mkdir(parents=True, exist_ok=True)
    book = Workbook()
    sheet = book.active
    sheet.title = "Ledger"
    sheet.append(list(header) + ["description"])
    for index, row in enumerate(rows):
        sheet.append(list(row) + [FORMULA_LIKE_TEXT if index == 0 else ""])
        sheet.cell(row=sheet.max_row, column=1).number_format = "@"
        sheet.cell(row=sheet.max_row, column=1).value = str(row[0])
        if index == 0:
            literal = sheet.cell(row=sheet.max_row, column=len(header) + 1)
            literal.value = FORMULA_LIKE_TEXT
            literal.data_type = "s"
    book.save(path)
    return path


def write_docx(path: Path, rows: Iterable[Sequence[str]] = CANONICAL_ROWS, header: Sequence[str] = CANONICAL_HEADER) -> Path:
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
    path.parent.mkdir(parents=True, exist_ok=True)
    rows = list(rows)
    widths = [max(len(str(header[index])), *(len(str(row[index])) for row in rows)) for index in range(len(header))]
    lines = ["  ".join(str(value).ljust(widths[index]) for index, value in enumerate(row)).rstrip() for row in (header, *rows)]
    path.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="")
    return path


def write_pdf(path: Path, rows: Iterable[Sequence[str]] = CANONICAL_ROWS, header: Sequence[str] = CANONICAL_HEADER) -> Path:
    from reportlab.pdfgen import canvas

    path.parent.mkdir(parents=True, exist_ok=True)
    page = canvas.Canvas(str(path), pagesize=(360, 220), pageCompression=0)
    page.setFont("Courier", 9)
    top = 200
    page.drawString(16, top, ",".join(header))
    for index, row in enumerate(rows, start=1):
        page.drawString(16, top - 16 * index, ",".join(str(value) for value in row))
    page.showPage()
    page.save()
    return path


def write_unreadable(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"\x00\x01\x02not a ledger\x00\xff")
    return path


def build_fixtures(root: Path) -> FixtureSet:
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True)
    fixtures = FixtureSet(root=root)
    fixtures.paths["csv"] = write_csv(root / "ledger.csv")
    fixtures.paths["xlsx"] = write_xlsx(root / "ledger.xlsx", rows=(FORMAT_ROWS["xlsx"],))
    fixtures.paths["docx"] = write_docx(root / "ledger.docx", rows=(FORMAT_ROWS["docx"],))
    fixtures.paths["txt"] = write_txt(root / "ledger.txt", rows=(FORMAT_ROWS["txt"],))
    fixtures.paths["pdf"] = write_pdf(root / "ledger.pdf", rows=(FORMAT_ROWS["pdf"],))
    fixtures.paths["duplicate_csv"] = write_csv(root / "copy" / "ledger-copy.csv", rows=(CANONICAL_ROWS[0],))
    fixtures.paths["unreadable"] = write_unreadable(root / "broken.csv")
    return fixtures


def read_csv_rows(path: Path) -> list[list[str]]:
    import csv
    with Path(path).open("r", encoding="utf-8", newline="") as handle:
        return [row for row in csv.reader(handle) if row]