"""Estevan Public Library Monthly Program Calendar collector (PDF + HTML fallback)."""

from datetime import datetime, timezone
import hashlib
import html
from html.parser import HTMLParser
import io
import re
import urllib.parse
import zlib

from python_scraper.fetcher import BlockedDomainError
from python_scraper.parsers import clean_html_text, discover_html_feeds, parse_ics_events, parse_jsonld_events
from python_scraper.sources.municipal_feeds import FeedSource
from python_scraper.text_quality import (
    build_pdf_fallback_description,
    build_pdf_fallback_title,
    infer_pdf_fallback_start_time,
    is_garbled_pdf_document,
    is_garbled_text,
    sanitize_extracted_text,
)

try:
    import pypdf as _pypdf
except ImportError:
    _pypdf = None

DEFAULT_LIBRARY_URL = "https://southeastlibrary.ca/branch/327"
LIBRARY_VENUE = "Estevan Public Library"

_MONTH_NUMBERS = {
    "jan": 1, "january": 1,
    "feb": 2, "february": 2,
    "mar": 3, "march": 3,
    "apr": 4, "april": 4,
    "may": 5,
    "jun": 6, "june": 6,
    "jul": 7, "july": 7,
    "aug": 8, "august": 8,
    "sep": 9, "sept": 9, "september": 9,
    "oct": 10, "october": 10,
    "nov": 11, "november": 11,
    "dec": 12, "december": 12,
}

_MONTH_NAMES_RE = (
    r"Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|"
    r"Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?"
)
_MONTH_YEAR_RE = re.compile(rf"\b({_MONTH_NAMES_RE})\.?\s+(20\d{{2}})\b", re.IGNORECASE)
_EXPLICIT_DATE_RE = re.compile(
    rf"\b(?P<month>{_MONTH_NAMES_RE})\.?\s+(?P<day>\d{{1,2}})(?:st|nd|rd|th)?(?:,?\s*(?P<year>20\d{{2}}))?\b",
    re.IGNORECASE,
)
_ISO_DATE_RE = re.compile(r"\b(20\d{2})-(\d{2})-(\d{2})\b")
_DAY_HEADING_RE = re.compile(
    r"^(?:(?:Mon|Tue|Tues|Wed|Thu|Thur|Thurs|Fri|Sat|Sun)(?:day|sday|nesday|rsday)?,?\s+)?"
    r"(?:Day\s+)?(\d{1,2})(?:st|nd|rd|th)?\b(?:\s*[:\-–—|])?\s*(.*)$",
    re.IGNORECASE,
)
_TIME_RANGE_RE = re.compile(
    r"(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?)\s*(?:-|–|—|to)\s*(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?))",
    re.IGNORECASE,
)
_SINGLE_TIME_RE = re.compile(
    r"\b(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)|\d{1,2}:\d{2})\b",
    re.IGNORECASE,
)
_EXCLUDE_PDF_RE = re.compile(
    r"\b(?:policy|policies|minutes|agenda|budget|annual\s+report|bylaw|strategic\s+plan|financial)\b",
    re.IGNORECASE,
)
_PRIORITY_PDF_RE = re.compile(
    rf"\b(?:program|calendar|schedule|newsletter|events?|monthly|estevan|{_MONTH_NAMES_RE})\b",
    re.IGNORECASE,
)


class _AnchorParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.links = []
        self._current_href = None
        self._text_parts = []

    def handle_starttag(self, tag, attrs):
        if tag.lower() == "a":
            attr_map = dict(attrs)
            self._current_href = attr_map.get("href")
            self._text_parts = []

    def handle_endtag(self, tag):
        if tag.lower() == "a" and self._current_href is not None:
            text = re.sub(r"\s+", " ", html.unescape("".join(self._text_parts))).strip()
            self.links.append((self._current_href, text))
            self._current_href = None
            self._text_parts = []

    def handle_data(self, data):
        if self._current_href is not None:
            self._text_parts.append(data)


def discover_library_pdf_links(html_text, page_url=DEFAULT_LIBRARY_URL):
    """Find and prioritize current/upcoming Monthly Program Calendar PDF links from branch HTML."""
    if not html_text:
        return []
    parser = _AnchorParser()
    parser.feed(html_text)
    parser.close()

    candidates = []
    seen = set()
    for href, link_text in parser.links:
        if not href:
            continue
        absolute = urllib.parse.urljoin(page_url or DEFAULT_LIBRARY_URL, href.strip())
        parsed = urllib.parse.urlparse(absolute)
        if parsed.scheme.lower() not in {"http", "https"}:
            continue
        path_lower = parsed.path.lower()
        combined = f"{path_lower} {parsed.query.lower()} {link_text.lower()}"
        is_pdf = path_lower.endswith(".pdf") or ".pdf" in parsed.query.lower()
        if not is_pdf:
            continue
        if _EXCLUDE_PDF_RE.search(combined):
            continue
        if absolute in seen:
            continue
        seen.add(absolute)

        score = 0
        if "program" in combined:
            score += 4
        if "calendar" in combined:
            score += 4
        if "estevan" in combined:
            score += 3
        if "monthly" in combined or "schedule" in combined:
            score += 2
        if _PRIORITY_PDF_RE.search(combined):
            score += 1
        candidates.append((score, len(candidates), absolute))

    candidates.sort(key=lambda item: (-item[0], item[1]))
    return [item[2] for item in candidates]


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


def _parse_clock_token(token, fallback_meridiem=None):
    cleaned = re.sub(r"\s+", " ", (token or "").strip().lower()).replace(".", "")
    if not cleaned:
        return None
    m12 = re.fullmatch(r"(\d{1,2})(?::(\d{2}))?\s*(am|pm)", cleaned)
    if m12:
        hour = int(m12.group(1))
        minute = int(m12.group(2) or "0")
        meridiem = m12.group(3)
        if hour == 12:
            hour = 0 if meridiem == "am" else 12
        elif meridiem == "pm":
            hour += 12
        if 0 <= hour <= 23 and 0 <= minute <= 59:
            return f"{hour:02d}:{minute:02d}"
        return None
    m24 = re.fullmatch(r"(\d{1,2}):(\d{2})", cleaned)
    if m24:
        hour = int(m24.group(1))
        minute = int(m24.group(2))
        if fallback_meridiem == "pm" and 1 <= hour <= 11:
            hour += 12
        elif fallback_meridiem == "am" and hour == 12:
            hour = 0
        if 0 <= hour <= 23 and 0 <= minute <= 59:
            return f"{hour:02d}:{minute:02d}"
    m_bare = re.fullmatch(r"(\d{1,2})", cleaned)
    if m_bare and fallback_meridiem:
        hour = int(m_bare.group(1))
        if fallback_meridiem == "pm" and 1 <= hour <= 11:
            hour += 12
        elif fallback_meridiem == "am" and hour == 12:
            hour = 0
        if 0 <= hour <= 23:
            return f"{hour:02d}:00"
    return None


def _extract_times_from_line(line):
    range_match = _TIME_RANGE_RE.search(line)
    if range_match:
        end_raw = range_match.group(2)
        mer_match = re.search(r"(a\.?m\.?|p\.?m\.?)", end_raw, re.IGNORECASE)
        fallback_mer = mer_match.group(1).lower().replace(".", "") if mer_match else None
        start_clock = _parse_clock_token(range_match.group(1), fallback_meridiem=fallback_mer)
        end_clock = _parse_clock_token(end_raw)
        if start_clock:
            return start_clock, end_clock, range_match.span()

    single_match = _SINGLE_TIME_RE.search(line)
    if single_match:
        start_clock = _parse_clock_token(single_match.group(1))
        if start_clock:
            return start_clock, None, single_match.span()
    return None, None, None


def _clean_program_title(raw_title):
    cleaned = re.sub(r"^[\s\-–—:|•*]+|[\s\-–—:|•*]+$", "", raw_title or "")
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


def _build_library_event(title, date_iso, start_clock, end_clock, default_source_url, raw_line):
    start_time = f"{date_iso}T{start_clock}"
    end_time = f"{date_iso}T{end_clock}" if end_clock else None
    digest = hashlib.sha1(f"{title.lower()}|{start_time}|{LIBRARY_VENUE}".encode("utf-8")).hexdigest()[:12]
    safe_line = sanitize_extracted_text(raw_line)
    description = (
        f"{title} at {LIBRARY_VENUE}."
        if not safe_line or is_garbled_text(safe_line)
        else f"{title} at {LIBRARY_VENUE} ({safe_line})."
    )
    return {
        "title": title,
        "description": description,
        "start_time": start_time,
        "end_time": end_time,
        "location": LIBRARY_VENUE,
        "municipality": "Estevan",
        "province_code": "SK",
        "source_url": default_source_url,
        "external_uid": f"estevan-library-{digest}",
        "source_meta": {
            "pdf_url": default_source_url,
        },
    }


def parse_library_pdf_text(
    text,
    default_source_url=DEFAULT_LIBRARY_URL,
    reference_year=None,
    reference_month=None,
    allow_pdf_fallback=True,
):
    """Parse Estevan Public Library monthly program calendar text into normalized events."""
    if not text:
        return []

    now = datetime.now(timezone.utc)
    default_year = reference_year or now.year
    default_month = reference_month or now.month
    month_header_text = None

    month_header = _MONTH_YEAR_RE.search(text)
    if month_header:
        default_month = _MONTH_NUMBERS[month_header.group(1).lower()]
        default_year = int(month_header.group(2))
        month_header_text = month_header.group(0)

    events = []
    seen = set()
    active_date_iso = None
    garbled_dated_slots = []

    for raw_line in text.splitlines():
        line = re.sub(r"\s+", " ", raw_line).strip()
        if not line:
            continue
        if _MONTH_YEAR_RE.fullmatch(line):
            continue

        iso_match = _ISO_DATE_RE.search(line)
        explicit_match = _EXPLICIT_DATE_RE.search(line)
        line_date_iso = None
        remainder = line

        if iso_match:
            line_date_iso = f"{iso_match.group(1)}-{iso_match.group(2)}-{iso_match.group(3)}"
            remainder = (line[: iso_match.start()] + " " + line[iso_match.end() :]).strip()
            active_date_iso = line_date_iso
        elif explicit_match:
            month_num = _MONTH_NUMBERS[explicit_match.group("month").lower()]
            day_num = int(explicit_match.group("day"))
            year_num = int(explicit_match.group("year") or default_year)
            try:
                line_date_iso = datetime(year_num, month_num, day_num).strftime("%Y-%m-%d")
                remainder = (line[: explicit_match.start()] + " " + line[explicit_match.end() :]).strip()
                active_date_iso = line_date_iso
            except ValueError:
                line_date_iso = None
        else:
            day_match = _DAY_HEADING_RE.match(line)
            if day_match and ":" not in day_match.group(1):
                day_num = int(day_match.group(1))
                try:
                    candidate_iso = datetime(default_year, default_month, day_num).strftime("%Y-%m-%d")
                    line_date_iso = candidate_iso
                    active_date_iso = candidate_iso
                    remainder = day_match.group(2).strip()
                except ValueError:
                    line_date_iso = None

        start_clock, end_clock, time_span = _extract_times_from_line(remainder or line)
        target_date_iso = line_date_iso or active_date_iso
        if not target_date_iso or not start_clock:
            continue

        # Remove the matched time substring from whichever string held it to isolate title.
        source_for_title = remainder if time_span and remainder else line
        if time_span:
            title_candidate = source_for_title[: time_span[0]] + " " + source_for_title[time_span[1] :]
        else:
            title_candidate = source_for_title
        title_candidate = re.sub(
            r"^(?:(?:Mon|Tue|Tues|Wed|Thu|Thur|Thurs|Fri|Sat|Sun)(?:day|sday|nesday|rsday)?,?\s*)+",
            "",
            title_candidate.strip(),
            flags=re.IGNORECASE,
        )
        if is_garbled_text(title_candidate):
            garbled_dated_slots.append((target_date_iso, start_clock, end_clock))
            continue

        title = _clean_program_title(sanitize_extracted_text(title_candidate))
        if not title or len(title) < 3 or is_garbled_text(title):
            if title_candidate.strip():
                garbled_dated_slots.append((target_date_iso, start_clock, end_clock))
            continue

        key = (title.lower(), f"{target_date_iso}T{start_clock}")
        if key in seen:
            continue
        seen.add(key)
        events.append(
            _build_library_event(
                title=title,
                date_iso=target_date_iso,
                start_clock=start_clock,
                end_clock=end_clock,
                default_source_url=default_source_url,
                raw_line=line,
            )
        )

    if events:
        if allow_pdf_fallback and garbled_dated_slots and len(garbled_dated_slots) <= 2:
            for date_iso, start_clock, end_clock in garbled_dated_slots:
                slot_title = f"{LIBRARY_VENUE} Program (See PDF)"
                key = (slot_title.lower(), f"{date_iso}T{start_clock}")
                if key in seen:
                    continue
                seen.add(key)
                events.append(
                    {
                        "title": slot_title,
                        "description": build_pdf_fallback_description(
                            venue=LIBRARY_VENUE,
                            pdf_url=default_source_url,
                        ),
                        "start_time": f"{date_iso}T{start_clock}",
                        "end_time": f"{date_iso}T{end_clock}" if end_clock else None,
                        "location": LIBRARY_VENUE,
                        "municipality": "Estevan",
                        "province_code": "SK",
                        "source_url": default_source_url,
                        "external_uid": f"estevan-library-{hashlib.sha1(f'{slot_title}|{date_iso}T{start_clock}'.encode('utf-8')).hexdigest()[:12]}",
                        "source_meta": {
                            "pdf_url": default_source_url,
                            "garbled_text_detected": True,
                            "fallback_used": True,
                        },
                    }
                )
        return events

    if allow_pdf_fallback and (garbled_dated_slots or is_garbled_pdf_document(text)):
        first_date_iso, first_clock, first_end_clock = (
            garbled_dated_slots[0] if garbled_dated_slots else (None, None, None)
        )
        start_time = infer_pdf_fallback_start_time(
            pdf_url=default_source_url,
            month_header=month_header_text,
            first_date_iso=first_date_iso,
            first_clock=first_clock,
        )
        end_time = f"{first_date_iso}T{first_end_clock}" if first_date_iso and first_end_clock else None
        digest = hashlib.sha1(str(default_source_url).encode("utf-8")).hexdigest()[:12]
        events.append(
            {
                "title": build_pdf_fallback_title(
                    pdf_url=default_source_url,
                    venue=LIBRARY_VENUE,
                    municipality="Estevan",
                    month_header=month_header_text,
                ),
                "description": build_pdf_fallback_description(
                    venue=LIBRARY_VENUE,
                    pdf_url=default_source_url,
                ),
                "start_time": start_time,
                "end_time": end_time,
                "location": LIBRARY_VENUE,
                "municipality": "Estevan",
                "province_code": "SK",
                "source_url": default_source_url,
                "external_uid": f"estevan-library-pdf-{digest}",
                "source_meta": {
                    "pdf_url": default_source_url,
                    "garbled_text_detected": True,
                    "fallback_used": True,
                },
            }
        )
    return events


class _ProgramBlockParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.blocks = []
        self._stack = []

    def handle_starttag(self, tag, attrs):
        tag_lower = tag.lower()
        attr_map = dict(attrs)
        cls = (attr_map.get("class") or "").lower()
        is_block = tag_lower in {"article", "li", "tr"} or (
            tag_lower == "div"
            and any(token in cls for token in ("program", "event", "calendar", "card", "row"))
        )
        if is_block:
            self._stack.append([tag_lower, []])
        if self._stack and tag_lower in {"h2", "h3", "h4", "p", "span", "strong", "time", "td", "div"}:
            self._stack[-1][1].append("\n")

    def handle_endtag(self, tag):
        tag_lower = tag.lower()
        if self._stack and self._stack[-1][0] == tag_lower:
            _, parts = self._stack.pop()
            block_text = "\n".join(
                re.sub(r"\s+", " ", html.unescape(line)).strip()
                for line in "".join(parts).splitlines()
                if line.strip()
            )
            if block_text:
                self.blocks.append(block_text)

    def handle_data(self, data):
        for frame in self._stack:
            frame[1].append(data)


def parse_library_html_programs(html_text, default_source_url=DEFAULT_LIBRARY_URL):
    """Fallback HTML parser for Estevan Public Library when no monthly PDF link is present."""
    if not html_text:
        return []

    jsonld = parse_jsonld_events(html_text, default_source_url=default_source_url)
    if jsonld:
        for item in jsonld:
            item["municipality"] = "Estevan"
            item["location"] = LIBRARY_VENUE
        return jsonld

    parser = _ProgramBlockParser()
    parser.feed(html_text)
    parser.close()

    now = datetime.now(timezone.utc)
    month_header = _MONTH_YEAR_RE.search(clean_html_text(html_text) or "")
    ref_year = int(month_header.group(2)) if month_header else now.year
    ref_month = _MONTH_NUMBERS[month_header.group(1).lower()] if month_header else now.month

    events = []
    seen = set()
    for block in parser.blocks:
        # Collapse single card/row lines into one parseable statement if split across title/date spans.
        lines = [line.strip() for line in block.splitlines() if line.strip()]
        parsed = parse_library_pdf_text(
            " | ".join(lines) if len(lines) > 1 else block,
            default_source_url=default_source_url,
            reference_year=ref_year,
            reference_month=ref_month,
            allow_pdf_fallback=False,
        )
        if not parsed:
            parsed = parse_library_pdf_text(
                block,
                default_source_url=default_source_url,
                reference_year=ref_year,
                reference_month=ref_month,
                allow_pdf_fallback=False,
            )
        for ev in parsed:
            key = (ev["title"].lower(), ev["start_time"])
            if key in seen:
                continue
            seen.add(key)
            events.append(ev)
    return events


class EstevanLibrarySource(FeedSource):
    """Collector for Estevan Public Library Monthly Program Calendar PDFs with HTML fallback."""

    def __init__(
        self,
        *,
        name="Estevan Public Library",
        source_id="estevan-public-library",
        municipality="Estevan",
        feed_url=DEFAULT_LIBRARY_URL,
        license_type="open_municipal_feed",
        enabled=False,
        **kwargs,
    ):
        super().__init__(
            name=name,
            source_id=source_id,
            municipality=municipality or "Estevan",
            feed_url=feed_url,
            license_type=license_type,
            format="library_pdf",
            enabled=enabled,
        )
        del kwargs

    def collect(self, fetcher):
        """Fetch branch page, extract monthly Program Calendar PDF events, or fall back to HTML/ICS."""
        if not self.ENABLED or not self.FEED_URL:
            return []

        if self.FEED_URL.lower().split("?", 1)[0].endswith(".pdf"):
            pdf_bytes = fetcher.fetch_bytes(self.FEED_URL)
            text = extract_pdf_text(pdf_bytes)
            return parse_library_pdf_text(text, default_source_url=self.FEED_URL)

        html_body = fetcher.fetch_text(self.FEED_URL)
        pdf_links = discover_library_pdf_links(html_body, page_url=self.FEED_URL)
        all_events = []
        seen = set()

        for pdf_url in pdf_links[:2]:
            try:
                pdf_bytes = fetcher.fetch_bytes(pdf_url)
            except BlockedDomainError:
                raise
            except Exception:
                continue
            pdf_text = extract_pdf_text(pdf_bytes)
            for ev in parse_library_pdf_text(pdf_text, default_source_url=pdf_url):
                key = (ev["title"].lower(), ev["start_time"])
                if key in seen:
                    continue
                seen.add(key)
                all_events.append(ev)

        if all_events:
            return all_events

        for ics_url in discover_html_feeds(html_body, self.FEED_URL)[:2]:
            try:
                ics_body = fetcher.fetch_text(ics_url)
            except BlockedDomainError:
                raise
            except Exception:
                continue
            if "BEGIN:VCALENDAR" in ics_body:
                ics_events = parse_ics_events(ics_body, default_source_url=ics_url)
                if ics_events:
                    for ev in ics_events:
                        ev["municipality"] = "Estevan"
                        ev["location"] = LIBRARY_VENUE
                    return ics_events

        return parse_library_html_programs(html_body, default_source_url=self.FEED_URL)
