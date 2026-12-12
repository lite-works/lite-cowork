"""Offline CPU OCR. Reads one PDF/PNG/JPEG from stdin and writes table-ready JSON."""

import csv
import io
import json
import math
import subprocess
import sys
import time
import warnings

MAX_INPUT_BYTES = 5_000_000
MAX_PAGES = 20
MAX_TOTAL_PIXELS = 100_000_000
MAX_IMAGE_PIXELS = 12_000_000
MAX_IMAGE_SIDE = 8_192
MAX_DIMENSION = 5_000
MAX_ITEMS = 200_000
MAX_OUTPUT_BYTES = 20_000_000
MIN_CONFIDENCE = 0.80
MAX_SECONDS = 105


def read_input():
    data = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
    if not data or len(data) > MAX_INPUT_BYTES:
        raise ValueError("OCR input is empty or too large")
    return data


def image_from_bytes(data, kind):
    from PIL import Image, ImageOps

    expected = {"png": "PNG", "jpeg": "JPEG"}[kind]
    signature = b"\x89PNG\r\n\x1a\n" if kind == "png" else b"\xff\xd8\xff"
    if not data.startswith(signature):
        raise ValueError("Image signature does not match the requested type")
    Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS * 2
    warnings.simplefilter("error", Image.DecompressionBombWarning)
    with Image.open(io.BytesIO(data)) as image:
        if image.format != expected or getattr(image, "n_frames", 1) != 1:
            raise ValueError("Unsupported image format or multiple frames")
        width, height = image.size
        if width < 200 or height < 200 or width > MAX_IMAGE_SIDE or height > MAX_IMAGE_SIDE or width * height > MAX_IMAGE_PIXELS:
            raise ValueError("Image dimensions exceed OCR limits")
        image.verify()
    with Image.open(io.BytesIO(data)) as image:
        if image.format != expected or image.size != (width, height):
            raise ValueError("Image header changed during decode")
        image.load()
        image = ImageOps.exif_transpose(image).convert("RGB")
        factor = min(1.0, MAX_DIMENSION / max(image.size))
        if factor < 1.0:
            image = image.resize((max(1, round(image.width * factor)), max(1, round(image.height * factor))), Image.Resampling.LANCZOS)
        return image, 72.0 / (300.0 * factor)


def render_pdf(data):
    import pypdfium2 as pdfium

    document = pdfium.PdfDocument(data)
    if len(document) < 1 or len(document) > MAX_PAGES:
        raise ValueError("PDF page count exceeds OCR limits")
    total_pixels = 0
    rendered = []
    for index in range(len(document)):
        page = document[index]
        width, height = page.get_size()
        if not all(math.isfinite(value) and value > 0 for value in (width, height)):
            raise ValueError("Invalid PDF page dimensions")
        scale = min(300 / 72, MAX_DIMENSION / max(width, height), math.sqrt(MAX_TOTAL_PIXELS / (width * height)))
        bitmap = page.render(scale=scale)
        image = bitmap.to_pil().convert("RGB")
        total_pixels += image.width * image.height
        if total_pixels > MAX_TOTAL_PIXELS:
            raise ValueError("PDF raster size exceeds OCR limits")
        rendered.append((image, 1.0 / scale))
    return rendered


def ocr_image(image, coordinate_factor, deadline):
    buffer = io.BytesIO()
    image.save(buffer, format="PNG", optimize=False)
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("OCR deadline exceeded")
    result = subprocess.run(
        ["tesseract", "stdin", "stdout", "--oem", "1", "--psm", "6", "--dpi", str(max(1, round(72.0 / coordinate_factor))), "-l", "eng+chi_sim", "tsv"],
        input=buffer.getvalue(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        timeout=remaining, check=True,
    )
    if len(result.stdout) > MAX_OUTPUT_BYTES:
        raise ValueError("OCR output exceeds limit")
    rows = csv.DictReader(io.StringIO(result.stdout.decode("utf-8", errors="strict")), delimiter="\t")
    items = []
    for row in rows:
        if row.get("level") != "5":
            continue
        text = (row.get("text") or "").strip()
        if not text:
            continue
        left = int(row["left"])
        top = int(row["top"])
        width = int(row["width"])
        height = int(row["height"])
        confidence = float(row["conf"]) / 100.0
        if width <= 0 or height <= 0 or not math.isfinite(confidence):
            raise ValueError("OCR returned invalid word geometry")
        items.append({
            "text": text[:500],
            "x": round(left * coordinate_factor, 3),
            "xEnd": round((left + width) * coordinate_factor, 3),
            "y": round(-top * coordinate_factor, 3),
            "confidence": round(max(0.0, min(1.0, confidence)), 4),
        })
        if len(items) > MAX_ITEMS:
            raise ValueError("OCR returned too many words")
    return items


def main():
    kind = sys.argv[1] if len(sys.argv) == 2 else ""
    if kind not in {"pdf", "png", "jpeg"}:
        raise ValueError("Input type must be pdf, png, or jpeg")
    data = read_input()
    deadline = time.monotonic() + MAX_SECONDS
    pages = render_pdf(data) if kind == "pdf" else [image_from_bytes(data, kind)]
    recognized = [ocr_image(image, factor, deadline) for image, factor in pages]
    if sum(map(len, recognized)) > MAX_ITEMS:
        raise ValueError("OCR returned too many words")
    result = {"pages": recognized}
    encoded = json.dumps(result, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(encoded) > MAX_OUTPUT_BYTES:
        raise ValueError("OCR result exceeds output limit")
    sys.stdout.buffer.write(encoded)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Keep scanned report content and native diagnostics out of the log.
        sys.stderr.write("Local OCR could not process this file.\n")
        sys.exit(1)
