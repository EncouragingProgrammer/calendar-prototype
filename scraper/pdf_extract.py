"""Bounded local text and OCR extraction from flyer PDFs and images."""

import io
import os
import shutil
from pathlib import Path

from scraper.text_quality import needs_ocr, text_quality

MAX_DOCUMENT_BYTES = 12_000_000
MAX_PDF_PAGES = 30
OCR_SCALE = 2


def _configure_tesseract(pytesseract):
    executable = os.environ.get("TESSERACT_CMD") or shutil.which("tesseract")
    if not executable and os.name == "nt":
        install_roots = {
            os.environ.get("ProgramW6432"),
            os.environ.get("ProgramFiles"),
            os.environ.get("ProgramFiles(x86)"),
        }
        for root in filter(None, install_roots):
            candidate = Path(root) / "Tesseract-OCR" / "tesseract.exe"
            if candidate.is_file():
                executable = str(candidate)
                break
    if executable:
        pytesseract.pytesseract.tesseract_cmd = executable
    return executable


def _validate_document(content):
    if not content:
        raise ValueError("document is empty")
    if len(content) > MAX_DOCUMENT_BYTES:
        raise ValueError("document exceeds the 12 MB safety limit")


def _ocr_image(image, language="eng"):
    try:
        import pytesseract
    except ImportError as error:
        raise RuntimeError(
            "OCR requires the Python packages in requirements.txt"
        ) from error

    _configure_tesseract(pytesseract)
    try:
        return pytesseract.image_to_string(image, lang=language, config="--psm 6")
    except pytesseract.pytesseract.TesseractNotFoundError as error:
        raise RuntimeError(
            "OCR requires the Tesseract executable; install Tesseract OCR and "
            "add it to PATH or set TESSERACT_CMD to its full path"
        ) from error


def extract_image_text(content, language="eng"):
    """OCR a raster flyer, raising a clear error if local OCR is unavailable."""

    _validate_document(content)
    try:
        from PIL import Image
    except ImportError as error:
        raise RuntimeError("Image OCR requires Pillow from requirements.txt") from error

    with Image.open(io.BytesIO(content)) as image:
        return _ocr_image(image.convert("RGB"), language)


def extract_image_tokens(content, language="eng"):
    """Return OCR words and their page coordinates for a tabular schedule image."""

    _validate_document(content)
    try:
        from PIL import Image
        import pytesseract
        from pytesseract import Output
    except ImportError as error:
        raise RuntimeError(
            "Schedule OCR requires Pillow and pytesseract from requirements.txt"
        ) from error

    _configure_tesseract(pytesseract)
    with Image.open(io.BytesIO(content)) as image:
        rgb_image = image.convert("RGB")
        try:
            data = pytesseract.image_to_data(
                rgb_image,
                lang=language,
                config="--psm 11",
                output_type=Output.DICT,
            )
        except pytesseract.pytesseract.TesseractNotFoundError as error:
            raise RuntimeError(
                "OCR requires the Tesseract executable; install Tesseract OCR and "
                "add it to PATH or set TESSERACT_CMD to its full path"
            ) from error

    tokens = []
    for index, value in enumerate(data["text"]):
        text = value.strip()
        if not text:
            continue
        tokens.append(
            {
                "text": text,
                "left": int(data["left"][index]),
                "top": int(data["top"][index]),
                "width": int(data["width"][index]),
                "height": int(data["height"][index]),
                "confidence": float(data["conf"][index]),
            }
        )
    return (rgb_image.width, rgb_image.height), tokens


def extract_pdf_text(content, language="eng"):
    """Extract PDF text and OCR pages with missing or garbled embedded text."""

    _validate_document(content)
    try:
        import pymupdf
    except ImportError as error:
        raise RuntimeError("PDF extraction requires PyMuPDF from requirements.txt") from error

    document = pymupdf.open(stream=content, filetype="pdf")
    if document.page_count > MAX_PDF_PAGES:
        raise ValueError(f"PDF exceeds the {MAX_PDF_PAGES}-page safety limit")

    extracted_pages = []
    for page in document:
        embedded = page.get_text("text").strip()
        if not needs_ocr(embedded):
            extracted_pages.append(embedded)
            continue

        pixmap = page.get_pixmap(
            matrix=pymupdf.Matrix(OCR_SCALE, OCR_SCALE),
            alpha=False,
        )
        try:
            from PIL import Image
        except ImportError as error:
            raise RuntimeError("PDF OCR requires Pillow from requirements.txt") from error

        image = Image.frombytes(
            "RGB",
            (pixmap.width, pixmap.height),
            pixmap.samples,
        )
        recognized = _ocr_image(image, language).strip()
        extracted_pages.append(
            recognized if text_quality(recognized) > text_quality(embedded) else embedded
        )

    return "\n\n".join(page for page in extracted_pages if page)


def extract_document_text(content, filename="", content_type="", language="eng"):
    """Route a PDF or supported image to text extraction."""

    _validate_document(content)
    is_pdf = (
        content.startswith(b"%PDF-")
        or filename.lower().endswith(".pdf")
        or "application/pdf" in content_type.lower()
    )
    if is_pdf:
        return extract_pdf_text(content, language)
    if content_type.lower().startswith("image/") or filename.lower().endswith(
        (".png", ".jpg", ".jpeg", ".tif", ".tiff", ".webp")
    ):
        return extract_image_text(content, language)
    raise ValueError("document must be a PDF or a supported image")
