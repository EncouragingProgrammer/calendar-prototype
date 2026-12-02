"""Pattern 3: Reusable monthly PDF schedule extractor for Southeast Regional Library & municipal rec calendars."""

from datetime import datetime, timezone
import hashlib
import io
import re

from python_scraper.fetcher import BlockedDomainError
from python_scraper.parsers import discover_html_feeds, parse_ics_events, parse_jsonld_events
from python_scraper.sources.estevan_ca import PUBLIC_DROPIN_SESSION_RE, is_non_event_policy_text
from python_scraper.sources.estevan_library import (
    _DAY_HEADING_RE,
    _EXPLICIT_DATE_RE,
    _ISO_DATE_RE,
    _MONTH_NUMBERS,
    _MONTH_YEAR_RE,
    _clean_program_title,
    _extract_pdf_text_stdlib,
    _extract_times_from_line,
    discover_library_pdf_links,
    parse_library_html_programs,
)
from python_scraper.sources.municipal_feeds import FeedSource
from python_scraper.venues import normalize_venue_and_municipality, resolve_municipality

try:
    import pypdf as _pypdf
except ImportError:
    _pypdf = None

try:
    import pdfplumber as _pdfplumber
except ImportError:
    _pdfplumber = None

_HEADER_FACILITY_RE = re.compile(
    r"\b(?:library|branch|aquatic\s+cent(?:re|er)|leisure\s+cent(?:re|er)|"
    r"arena|curling\s+cent(?:re|er)|affinity\s+place|power\s+dodge|"
    r"recreation|pool|rink)\b",
    re.IGNORECASE,
)


def extract_pdf_text_with_backend(pdf_bytes):
    """Extract PDF text preferring pypdf, then pdfplumber, then pure-stdlib FlateDecode fallback."""
    if not pdf_bytes:
        return "", "none"

    if _pypdf is not None:
        try:
            reader = _pypdf.PdfReader(io.BytesIO(pdf_bytes))
            pages = [page.extract_text() or "" for page in reader.pages]
            joined = "\n".join(p for p in pages if p.strip()).strip()
            if joined:
                return joined, "pypdf"
        except Exception:
            pass

    if _pdfplumber is not None:
        try:
            with _pdfplumber.open(io.BytesIO(pdf_bytes)) as pdf:
                pages = [page.extract_text() or "" for page in pdf.pages]
            joined = "\n".join(p for p in pages if p.strip()).strip()
            if joined:
                return joined, "pdfplumber"
        except Exception:
            pass

    return _extract_pdf_text_stdlib(pdf_bytes), "stdlib_flate"


def extract_schedule_pdf_text(pdf_bytes):
    """Return extracted plain text from monthly library or municipal schedule PDF bytes."""
    return extract_pdf_text_with_backend(pdf_bytes)[0]


def discover_schedule_pdf_links(html_text, page_url):
    """Discover monthly calendar/schedule PDF links while excluding non-event policy/budget PDFs."""
    return discover_library_pdf_links(html_text, page_url=page_url)


def _detect_branch_or_facility_heading(line):
    cleaned = re.sub(
        r"\b(?:Monthly|Program|Calendar|Schedule|Branch|Events?|Newsletter|January|February|March|April|May|June|July|August|September|October|November|December|20\d{2})\b",
        " ",
        line,
        flags=re.IGNORECASE,
    )
    cleaned = re.sub(r"[\s\-–—:|•]+", " ", cleaned).strip()
    muni = resolve_municipality(line)
    # Construct clean branch library name when PDF header announces a branch town without full library phrase
    if "library" in line.lower() and muni and "library" not in cleaned.lower():
        venue = f"{muni} Public Library"
    else:
        venue_candidate = cleaned if _HEADER_FACILITY_RE.search(line) else None
        venue, inferred_muni = normalize_venue_and_municipality(
            location=venue_candidate or line,
            municipality=muni,
            prefer_text_over_default=True,
        )
        muni = inferred_muni or muni
        if not _HEADER_FACILITY_RE.search(line):
            venue = None
    return venue, muni


def parse_pdf_schedule_text(
    text,
    default_source_url,
    *,
    default_venue=None,
    default_municipality="",
    pdf_url=None,
    pdf_backend=None,
    reference_year=None,
    reference_month=None,
    public_only=False,
):
    """Parse extracted text from a monthly library or municipal recreation schedule PDF."""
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

    active_date_iso = None
    active_venue = default_venue
    active_muni = default_municipality or None
    events = []
    seen = set()

    for raw_line in text.splitlines():
        line = re.sub(r"\s+", " ", raw_line).strip()
        if not line:
            continue

        start_clock, end_clock, time_span = _extract_times_from_line(line)
        iso_match = _ISO_DATE_RE.search(line)
        explicit_match = _EXPLICIT_DATE_RE.search(line)

        if not start_clock and not iso_match and not explicit_match:
            if _HEADER_FACILITY_RE.search(line):
                detected_venue, detected_muni = _detect_branch_or_facility_heading(line)
                if detected_venue:
                    active_venue = detected_venue
                if detected_muni:
                    active_muni = detected_muni
            continue

        if _MONTH_YEAR_RE.fullmatch(line):
            continue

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

        r_start, r_end, r_span = _extract_times_from_line(remainder or line)
        target_date_iso = line_date_iso or active_date_iso
        if not target_date_iso or not r_start:
            continue

        source_for_title = remainder if r_span and remainder else line
        if r_span:
            title_candidate = source_for_title[: r_span[0]] + " " + source_for_title[r_span[1] :]
        else:
            title_candidate = source_for_title
        title_candidate = re.sub(
            r"^(?:(?:Mon|Tue|Tues|Wed|Thu|Thur|Thurs|Fri|Sat|Sun)(?:day|sday|nesday|rsday)?,?\s*)+",
            "",
            title_candidate.strip(),
            flags=re.IGNORECASE,
        )
        title = _clean_program_title(title_candidate)
        if not title or len(title) < 3:
            continue
        if is_non_event_policy_text(title, line):
            continue
        if public_only and not PUBLIC_DROPIN_SESSION_RE.search(f"{title} {line}"):
            continue

        clean_loc, resolved_muni = normalize_venue_and_municipality(
            location=active_venue or default_venue,
            municipality=active_muni or default_municipality,
            title=title,
            description=line,
            prefer_text_over_default=True,
        )

        start_time = f"{target_date_iso}T{r_start}"
        end_time = f"{target_date_iso}T{r_end}" if r_end else None
        key = (title.lower(), start_time, (clean_loc or resolved_muni or "").lower())
        if key in seen:
            continue
        seen.add(key)

        digest = hashlib.sha1(f"{title.lower()}|{start_time}|{(clean_loc or '').lower()}".encode("utf-8")).hexdigest()[:12]
        venue_desc = f" at {clean_loc}" if clean_loc else ""
        events.append(
            {
                "title": title,
                "description": f"{title}{venue_desc} ({line}).",
                "start_time": start_time,
                "end_time": end_time,
                "location": clean_loc,
                "municipality": resolved_muni or (default_municipality or None),
                "province_code": "SK",
                "source_url": pdf_url or default_source_url,
                "external_uid": f"pdf-schedule-{digest}",
                "source_meta": {
                    "pdf_url": pdf_url or default_source_url,
                    "pdf_backend": pdf_backend,
                    "raw_line": line,
                    "month_header": month_header_text,
                },
            }
        )
    return events


class PdfScheduleSource(FeedSource):
    """Reusable monthly PDF schedule collector for library branches & municipal recreation schedules."""

    def __init__(
        self,
        *,
        name,
        source_id,
        municipality="",
        feed_url="",
        default_venue=None,
        public_only=False,
        license_type="open_municipal_feed",
        enabled=False,
        **kwargs,
    ):
        super().__init__(
            name=name,
            source_id=source_id,
            municipality=municipality,
            feed_url=feed_url,
            license_type=license_type,
            format="pdf_schedule",
            enabled=enabled,
        )
        self.DEFAULT_VENUE = default_venue
        self.PUBLIC_ONLY = bool(public_only)
        del kwargs

    def _collect_pdf(self, pdf_url, fetcher):
        pdf_bytes = fetcher.fetch_bytes(pdf_url)
        text, backend = extract_pdf_text_with_backend(pdf_bytes)
        return parse_pdf_schedule_text(
            text,
            default_source_url=pdf_url,
            default_venue=self.DEFAULT_VENUE,
            default_municipality=self.MUNICIPALITY,
            pdf_url=pdf_url,
            pdf_backend=backend,
            public_only=self.PUBLIC_ONLY,
        )

    def collect(self, fetcher):
        """Fetch direct PDF or discover monthly schedule PDFs from HTML branch/recreation pages."""
        if not self.ENABLED or not self.FEED_URL:
            return []

        if self.FEED_URL.lower().split("?", 1)[0].endswith(".pdf"):
            return self._collect_pdf(self.FEED_URL, fetcher)

        html_body = fetcher.fetch_text(self.FEED_URL)
        pdf_links = discover_schedule_pdf_links(html_body, page_url=self.FEED_URL)
        all_events = []
        seen = set()

        for pdf_url in pdf_links[:3]:
            try:
                parsed = self._collect_pdf(pdf_url, fetcher)
            except BlockedDomainError:
                raise
            except Exception:
                continue
            for ev in parsed:
                key = (ev["title"].lower(), ev["start_time"], (ev.get("location") or "").lower())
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
                        loc, muni = normalize_venue_and_municipality(
                            location=ev.get("location") or self.DEFAULT_VENUE,
                            municipality=ev.get("municipality") or self.MUNICIPALITY,
                            title=ev.get("title"),
                            description=ev.get("description"),
                            prefer_text_over_default=True,
                        )
                        ev["location"] = loc
                        ev["municipality"] = muni or self.MUNICIPALITY or None
                    return ics_events

        jsonld = parse_jsonld_events(html_body, default_source_url=self.FEED_URL)
        if jsonld:
            for ev in jsonld:
                loc, muni = normalize_venue_and_municipality(
                    location=ev.get("location") or self.DEFAULT_VENUE,
                    municipality=ev.get("municipality") or self.MUNICIPALITY,
                    title=ev.get("title"),
                    description=ev.get("description"),
                    prefer_text_over_default=True,
                )
                ev["location"] = loc
                ev["municipality"] = muni or self.MUNICIPALITY or None
            return jsonld

        return parse_library_html_programs(html_body, default_source_url=self.FEED_URL)
