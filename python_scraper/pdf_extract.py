"""Low-level PDF text extraction utilities with optional pypdf and pure-stdlib FlateDecode fallback."""

import io
import re
import zlib

from python_scraper.text_quality import is_garbled_pdf_document

try:
    import pypdf as _pypdf
except ImportError:
    _pypdf = None


def _decode_pdf_literal(raw_literal):
    out = []
    idx = 0
    length = len(raw_literal)
    while idx < length:
        ch = raw_literal[idx]
        if ch == "\\" and idx + 1 < length:
            nxt = raw_literal[idx + 1]
            if nxt in {"n", "r", "t", "b", "f"}:
                out.append({"n": "\n", "r": "\r", "t": "\t", "b": "\b", "f": "\f"}[nxt])
                idx += 2
                continue
            if nxt in {"\\", "(", ")"}:
                out.append(nxt)
                idx += 2
                continue
            if nxt.isdigit():
                octal = raw_literal[idx + 1 : idx + 4]
                m_oct = re.match(r"[0-7]{1,3}", octal)
                if m_oct:
                    out.append(chr(int(m_oct.group(0), 8)))
                    idx += 1 + len(m_oct.group(0))
                    continue
        out.append(ch)
        idx += 1
    return "".join(out)


def _decode_pdf_hex(raw_hex):
    cleaned = re.sub(r"\s+", "", raw_hex)
    if len(cleaned) % 2 == 1:
        cleaned += "0"
    try:
        raw_bytes = bytes.fromhex(cleaned)
    except ValueError:
        return ""
    if raw_bytes.startswith(b"\xfe\xff"):
        return raw_bytes.decode("utf-16-be", errors="replace")
    return raw_bytes.decode("latin-1", errors="replace")


def _extract_pdf_text_from_content(content_text):
    lines = []
    current_line = []
    i = 0
    n = len(content_text)

    def flush_line():
        joined = "".join(current_line).strip()
        if joined:
            lines.append(joined)
        current_line.clear()

    while i < n:
        ch = content_text[i]
        if ch == "(":
            depth = 1
            j = i + 1
            buf = []
            while j < n and depth > 0:
                c = content_text[j]
                if c == "\\" and j + 1 < n:
                    buf.append(c)
                    buf.append(content_text[j + 1])
                    j += 2
                    continue
                if c == "(":
                    depth += 1
                elif c == ")":
                    depth -= 1
                    if depth == 0:
                        j += 1
                        break
                buf.append(c)
                j += 1
            decoded = _decode_pdf_literal("".join(buf))
            if decoded:
                current_line.append(decoded)
            i = j
            continue
        if ch == "<" and i + 1 < n and content_text[i + 1] != "<":
            end = content_text.find(">", i + 1)
            if end != -1:
                decoded = _decode_pdf_hex(content_text[i + 1 : end])
                if decoded:
                    current_line.append(decoded)
                i = end + 1
                continue
        if content_text.startswith("ET", i) and (i + 2 == n or not content_text[i + 2].isalnum()):
            flush_line()
            i += 2
            continue
        if content_text.startswith(("T*", "Td", "TD", "Tm"), i) and (
            i + 2 == n or not content_text[i + 2].isalnum()
        ):
            flush_line()
            i += 2
            continue
        if ch in {"'", '"'}:
            flush_line()
        i += 1

    flush_line()
    return "\n".join(lines)


def _extract_pdf_text_stdlib(pdf_bytes):
    """Pure-stdlib PDF text extractor handling uncompressed and FlateDecode streams."""
    chunks = []
    for match in re.finditer(rb"(<<.*?>>)\s*stream\r?\n(.*?)\r?\nendstream", pdf_bytes, re.DOTALL):
        dict_bytes = match.group(1)
        stream_bytes = match.group(2)
        raw_stream = stream_bytes
        if b"FlateDecode" in dict_bytes:
            try:
                raw_stream = zlib.decompress(stream_bytes)
            except zlib.error:
                continue
        content_text = raw_stream.decode("latin-1", errors="replace")
        extracted = _extract_pdf_text_from_content(content_text)
        if extracted:
            chunks.append(extracted)
    if chunks:
        return "\n".join(chunks)
    fallback_text = pdf_bytes.decode("latin-1", errors="replace")
    return _extract_pdf_text_from_content(fallback_text)


def extract_pdf_text(pdf_bytes):
    """Extract text from PDF bytes via pypdf when installed, falling back cleanly to stdlib extractor."""
    if not pdf_bytes:
        return ""
    pypdf_text = ""
    if _pypdf is not None:
        try:
            reader = _pypdf.PdfReader(io.BytesIO(pdf_bytes))
            pages_text = [page.extract_text() or "" for page in reader.pages]
            pypdf_text = "\n".join(p for p in pages_text if p.strip()).strip()
            if pypdf_text and not is_garbled_pdf_document(pypdf_text):
                return pypdf_text
        except Exception:
            pypdf_text = ""
    stdlib_text = _extract_pdf_text_stdlib(pdf_bytes)
    if stdlib_text and not is_garbled_pdf_document(stdlib_text):
        return stdlib_text
    return pypdf_text or stdlib_text
