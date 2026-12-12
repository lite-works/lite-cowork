#!/usr/bin/env python3
"""Generate disposable Lile document previews and validate them after writing.

Requires: python-docx, python-pptx, reportlab, Pillow, and pypdf.
Example: python generate_previews.py --output-dir C:\\Temp\\lile-fixtures
"""

from __future__ import annotations

import argparse
import csv
from io import BytesIO
from pathlib import Path
import zipfile

from docx import Document
from docx.shared import Inches
from PIL import Image, ImageDraw
from pptx import Presentation
from pptx.util import Inches as PptInches, Pt
from pypdf import PdfReader
from reportlab.lib import colors
from reportlab.lib.pagesizes import letter
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas


ROWS = [("A01", 10), ("B02", 20)]


def make_image() -> BytesIO:
    """Return a small embedded chart image without writing an intermediate file."""
    image = Image.new("RGB", (360, 150), "white")
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 0, 359, 149), outline="#cbd5e1", width=2)
    draw.text((15, 12), "Preview sample", fill="#1e293b")
    draw.rectangle((35, 70, 120, 125), fill="#38bdf8")
    draw.rectangle((165, 45, 250, 125), fill="#6366f1")
    draw.text((48, 130), "A01", fill="#334155")
    draw.text((178, 130), "B02", fill="#334155")
    stream = BytesIO()
    image.save(stream, format="PNG")
    stream.seek(0)
    return stream


def write_csv(path: Path) -> None:
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle)
        writer.writerow(("id", "amount"))
        writer.writerows(ROWS)


def write_docx(path: Path, png: bytes) -> None:
    document = Document()
    document.add_heading("Lile Preview", level=1)
    document.add_paragraph("Synthetic preview fixture with an embedded image and total.")
    document.add_picture(BytesIO(png), width=Inches(3.4))
    table = document.add_table(rows=1, cols=2)
    table.style = "Table Grid"
    table.rows[0].cells[0].text = "id"
    table.rows[0].cells[1].text = "amount"
    for item_id, amount in ROWS:
        cells = table.add_row().cells
        cells[0].text = item_id
        cells[1].text = str(amount)
    cells = table.add_row().cells
    cells[0].text = "Total"
    cells[1].text = "30"
    document.add_page_break()
    document.add_heading("Lile Preview — Details", level=1)
    document.add_paragraph("Second page for document pagination preview checks.")
    document.add_picture(BytesIO(png), width=Inches(2.8))
    document.save(path)


def write_pptx(path: Path, png: bytes) -> None:
    presentation = Presentation()
    blank_layout = presentation.slide_layouts[6]
    for page, title in (("Summary", "Lile Preview"), ("Details", "Lile Preview — Details")):
        slide = presentation.slides.add_slide(blank_layout)
        heading = slide.shapes.add_textbox(PptInches(0.6), PptInches(0.25), PptInches(8), PptInches(0.6))
        paragraph = heading.text_frame.paragraphs[0]
        paragraph.text = title
        paragraph.font.size = Pt(26)
        slide.shapes.add_picture(BytesIO(png), PptInches(0.65), PptInches(1.0), width=PptInches(3.7))
        if page == "Summary":
            table = slide.shapes.add_table(4, 2, PptInches(4.8), PptInches(1.1), PptInches(3.4), PptInches(1.8)).table
            cells = (("id", "amount"), ("A01", "10"), ("B02", "20"), ("Total", "30"))
            for row_index, row in enumerate(cells):
                for column_index, value in enumerate(row):
                    table.cell(row_index, column_index).text = value
        else:
            note = slide.shapes.add_textbox(PptInches(4.8), PptInches(1.1), PptInches(3.5), PptInches(1.2))
            note.text_frame.text = "Two synthetic records\nTotal: 30"
    presentation.save(path)


def write_pdf(path: Path, png: bytes) -> None:
    pdf = canvas.Canvas(str(path), pagesize=letter)
    width, height = letter
    for page_number in (1, 2):
        pdf.setTitle("Lile Preview")
        pdf.setFillColor(colors.HexColor("#0f172a"))
        pdf.setFont("Helvetica-Bold", 24)
        pdf.drawString(54, height - 58, "Lile Preview")
        pdf.setFont("Helvetica", 12)
        pdf.drawString(54, height - 82, f"Synthetic preview — page {page_number} of 2")
        pdf.drawImage(ImageReader(BytesIO(png)), 54, height - 260, width=300, height=125, preserveAspectRatio=True, mask="auto")
        if page_number == 1:
            x0, y0, row_h = 54, height - 330, 28
            table_rows = (("id", "amount"), ("A01", "10"), ("B02", "20"), ("Total", "30"))
            for index, row in enumerate(table_rows):
                y = y0 - index * row_h
                pdf.setFillColor(colors.HexColor("#e2e8f0") if index == 0 else colors.white)
                pdf.rect(x0, y - 5, 300, row_h, fill=1, stroke=1)
                pdf.setFillColor(colors.HexColor("#0f172a"))
                pdf.setFont("Helvetica-Bold" if index in (0, len(table_rows) - 1) else "Helvetica", 12)
                pdf.drawString(x0 + 10, y + 5, row[0])
                pdf.drawString(x0 + 210, y + 5, row[1])
        else:
            pdf.drawString(54, height - 320, "The second page is present for pagination preview checks.")
        pdf.showPage()
    pdf.save()


def verify(output: Path) -> None:
    """Reopen artifacts through their readers and independently inspect content."""
    csv_path = output / "sales.csv"
    with csv_path.open(newline="", encoding="utf-8") as handle:
        records = list(csv.DictReader(handle))
    assert records == [{"id": "A01", "amount": "10"}, {"id": "B02", "amount": "20"}]

    docx_path = output / "sample.docx"
    docx = Document(docx_path)
    docx_text = "\n".join(p.text for p in docx.paragraphs)
    docx_table = [[cell.text for cell in row.cells] for row in docx.tables[0].rows]
    assert "Lile Preview" in docx_text
    assert docx.inline_shapes and docx_table[-1] == ["Total", "30"]
    assert docx_table[1:3] == [["A01", "10"], ["B02", "20"]]
    assert any(
        paragraph._p.xpath('.//w:br[@w:type="page"]')
        for paragraph in docx.paragraphs
    ), "DOCX missing explicit second page break"
    with zipfile.ZipFile(docx_path) as archive:
        assert any(name.startswith("word/media/") for name in archive.namelist())

    pptx_path = output / "sample.pptx"
    pptx = Presentation(pptx_path)
    assert len(pptx.slides) == 2
    for slide in pptx.slides:
        assert any(shape.shape_type == 13 for shape in slide.shapes), "slide missing embedded image"
    pptx_text = "\n".join(shape.text for slide in pptx.slides for shape in slide.shapes if shape.has_text_frame)
    assert "Lile Preview" in pptx_text and "Total: 30" in pptx_text
    pptx_table = next(shape.table for shape in pptx.slides[0].shapes if shape.has_table)
    assert [[cell.text for cell in row.cells] for row in pptx_table.rows][-1] == ["Total", "30"]

    pdf = PdfReader(str(output / "sample.pdf"))
    assert len(pdf.pages) == 2
    pdf_text = "\n".join(page.extract_text() or "" for page in pdf.pages)
    assert pdf_text.count("Lile Preview") == 2 and "Total" in pdf_text and "30" in pdf_text
    for page in pdf.pages:
        xobjects = page.get("/Resources", {}).get("/XObject", {})
        assert len(xobjects) >= 1, "PDF page missing embedded image"

    print("Verified sales.csv, two-page DOCX, two-slide PPTX, and two-page PDF with heading, image, and total 30.")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", required=True, type=Path)
    args = parser.parse_args()
    output = args.output_dir.resolve()
    output.mkdir(parents=True, exist_ok=True)
    png_stream = make_image()
    png = png_stream.getvalue()
    write_csv(output / "sales.csv")
    write_docx(output / "sample.docx", png)
    write_pptx(output / "sample.pptx", png)
    write_pdf(output / "sample.pdf", png)
    verify(output)
    for name in ("sales.csv", "sample.docx", "sample.pptx", "sample.pdf"):
        print(f"{output / name} ({(output / name).stat().st_size} bytes)")


if __name__ == "__main__":
    main()
