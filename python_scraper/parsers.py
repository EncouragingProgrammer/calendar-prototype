"""Structured Schema.org JSON-LD, RFC 5545 .ics, Tribe REST JSON, and HTML feed discovery parsers (stdlib only)."""

from datetime import datetime, timedelta, timezone
import hashlib
import html
from html.parser import HTMLParser
import json
import re
import urllib.parse

REGINA_TZ = timezone(timedelta(hours=-6), name="America/Regina")

# Order "RM of Estevan" before "Estevan" so rural municipality names are not truncated.
KNOWN_MUNICIPALITIES = (
    "RM of Estevan",
    "Estevan",
    "Weyburn",
    "Bienfait",
    "Macoun",
    "Ocean Man First Nation",
    "Pheasant Rump Nakota First Nation",
    "White Bear First Nations",
    "Lampman",
    "Midale",
    "Torquay",
    "Benson",
    "Oxbow",
    "Alameda",
    "Carnduff",
    "Stoughton",
    "Carlyle",
)

_MUNICIPALITY_ALIASES = (
    (
        "RM of Estevan",
        ("rm of estevan", "r.m. of estevan", "rural municipality of estevan"),
    ),
    (
        "Pheasant Rump Nakota First Nation",
        (
            "pheasant rump nakota first nation",
            "pheasant rump nakota nation",
            "pheasant rump first nation",
            "pheasant rump nakota",
            "pheasant rump",
        ),
    ),
    (
        "White Bear First Nations",
        (
            "white bear first nations",
            "white bear first nation",
            "white bear lake",
            "white bear band",
            "white bear",
            "bear claw casino",
            "bear claw hotel",
            "bear claw resort",
            "bear claw",
            "carlyle lake",
        ),
    ),
    (
        "Ocean Man First Nation",
        ("ocean man first nation", "ocean man band", "ocean man"),
    ),
)


class _TextExtractor(HTMLParser):
    def __init__(self):
        super().__init__()
        self._parts = []

    def handle_starttag(self, tag, attrs):
        del attrs
        if tag.lower() in {"p", "br", "li", "div", "tr"}:
            self._parts.append(" ")

    def handle_data(self, data):
        self._parts.append(data)

    def get_text(self):
        return re.sub(r"\s+", " ", html.unescape("".join(self._parts))).strip()


def clean_html_text(value):
    """Strip HTML tags and decode HTML entities into clean single-spaced plain text."""
    if value is None:
        return None
    raw = str(value).strip()
    if not raw:
        return None
    if "<" in raw and ">" in raw:
        parser = _TextExtractor()
        parser.feed(raw)
        parser.close()
        cleaned = parser.get_text()
    else:
        cleaned = re.sub(r"\s+", " ", html.unescape(raw)).strip()
    return cleaned or None


def normalize_province_code(value, default="SK"):
    """Normalize province names like 'Saskatchewan' or 'Sask.' into ISO 2-letter codes."""
    raw = (value or "").strip()
    if not raw:
        return default
    lowered = raw.lower().rstrip(".")
    if lowered in {"sk", "sask", "saskatchewan"}:
        return "SK"
    letters = re.sub(r"[^A-Za-z]", "", raw).upper()
    if len(letters) == 2:
        return letters
    return default


def extract_municipality(municipality=None, location=None, address=None):
    """Resolve canonical Southeast Saskatchewan municipality name when present."""
    explicit = clean_html_text(municipality)
    if explicit:
        lowered = explicit.lower()
        for canonical, aliases in _MUNICIPALITY_ALIASES:
            if any(alias in lowered for alias in aliases):
                return canonical
        for known in KNOWN_MUNICIPALITIES:
            if lowered == known.lower():
                return known
        for known in KNOWN_MUNICIPALITIES:
            if re.search(rf"\b{re.escape(known.lower())}\b", lowered):
                return known
        return explicit

    haystack = f"{location or ''} {address or ''}".lower()
    for canonical, aliases in _MUNICIPALITY_ALIASES:
        if any(alias in haystack for alias in aliases):
            return canonical
    for known in KNOWN_MUNICIPALITIES:
        if re.search(rf"\b{re.escape(known.lower())}\b", haystack):
            return known
    return None


class _JsonLdScriptParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self._in_jsonld = False
        self._chunks = []
        self.blocks = []

    def handle_starttag(self, tag, attrs):
        if tag.lower() == "script":
            attr_map = {k.lower(): (v or "") for k, v in attrs}
            if "application/ld+json" in attr_map.get("type", "").lower():
                self._in_jsonld = True
                self._chunks = []

    def handle_data(self, data):
        if self._in_jsonld:
            self._chunks.append(data)

    def handle_endtag(self, tag):
        if tag.lower() == "script" and self._in_jsonld:
            self._in_jsonld = False
            raw = "".join(self._chunks).strip()
            if raw:
                self.blocks.append(raw)


class _HtmlFeedDiscoveryParser(HTMLParser):
    def __init__(self, page_url):
        super().__init__()
        self.page_url = page_url
        self.feeds = []
        self._seen = set()

    def _add_feed(self, href):
        raw = (href or "").strip()
        if not raw or raw.startswith(("#", "javascript:", "mailto:")):
            return
        resolved = urllib.parse.urljoin(self.page_url, raw)
        if resolved not in self._seen:
            self._seen.add(resolved)
            self.feeds.append(resolved)

    def handle_starttag(self, tag, attrs):
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        tag_lower = tag.lower()
        href = attr_map.get("href", "")
        if not href:
            return
        if tag_lower == "link":
            rel = attr_map.get("rel", "").lower()
            ctype = attr_map.get("type", "").lower()
            if "alternate" in rel and ("text/calendar" in ctype or "application/ics" in ctype):
                self._add_feed(href)
        elif tag_lower == "a":
            path_lower = urllib.parse.urlparse(href).path.lower()
            if path_lower.endswith(".ics") or "ical=1" in href.lower():
                self._add_feed(href)


def discover_html_feeds(html_text, page_url):
    """Discover alternate/download .ics calendar feed URLs linked from an HTML page."""
    parser = _HtmlFeedDiscoveryParser(page_url)
    parser.feed(html_text)
    parser.close()
    return parser.feeds


def _iter_event_nodes(payload, seen=None):
    if seen is None:
        seen = set()
    if isinstance(payload, list):
        for item in payload:
            yield from _iter_event_nodes(item, seen)
        return
    if not isinstance(payload, dict):
        return

    node_id = id(payload)
    if node_id in seen:
        return
    seen.add(node_id)

    node_type = payload.get("@type")
    types = node_type if isinstance(node_type, list) else [node_type]
    is_event = any(isinstance(t, str) and "Event" in t and "EventSeries" not in t for t in types)
    if is_event and (payload.get("name") or payload.get("startDate")):
        yield payload

    for key, value in payload.items():
        if isinstance(value, (dict, list)) and key != "location":
            yield from _iter_event_nodes(value, seen)


def _map_schema_status(value):
    if not value:
        return None
    text = str(value).lower()
    if "cancelled" in text or "canceled" in text:
        return "cancelled"
    if "postponed" in text:
        return "postponed"
    if "rescheduled" in text:
        return "rescheduled"
    if "scheduled" in text or "confirmed" in text:
        return "scheduled"
    return None


def _map_attendance_mode(value):
    text = str(value or "").lower()
    if "online" in text:
        return "online"
    if "mixed" in text:
        return "mixed"
    return "offline"


def _extract_location(loc):
    if isinstance(loc, list):
        loc = next((item for item in loc if isinstance(item, dict)), loc[0] if loc else None)
    if isinstance(loc, str):
        text = clean_html_text(loc)
        return {
            "location": text,
            "address": None,
            "municipality": extract_municipality(None, text, None),
            "province_code": "SK",
            "virtual_url": None,
        }
    if not isinstance(loc, dict):
        return {
            "location": None,
            "address": None,
            "municipality": None,
            "province_code": "SK",
            "virtual_url": None,
        }

    loc_type = str(loc.get("@type") or "")
    if "VirtualLocation" in loc_type:
        return {
            "location": clean_html_text(loc.get("name")) or "Online",
            "address": None,
            "municipality": None,
            "province_code": "SK",
            "virtual_url": loc.get("url"),
        }

    name = clean_html_text(loc.get("name"))
    addr = loc.get("address")
    if isinstance(addr, dict):
        street = clean_html_text(addr.get("streetAddress"))
        city = clean_html_text(addr.get("addressLocality"))
        region = normalize_province_code(addr.get("addressRegion"))
        postal = clean_html_text(addr.get("postalCode"))
        parts = [p for p in (street, city, region, postal) if p]
        address_str = ", ".join(parts) if parts else None
        return {
            "location": name,
            "address": address_str,
            "municipality": extract_municipality(city, name, address_str),
            "province_code": region,
            "virtual_url": None,
        }
    addr_str = clean_html_text(addr) if isinstance(addr, str) else None
    return {
        "location": name,
        "address": addr_str,
        "municipality": extract_municipality(None, name, addr_str),
        "province_code": "SK",
        "virtual_url": None,
    }


_SPACER_IMAGE_RE = re.compile(
    r"(?:^|[/_-])(?:spacer|pixel|blank|transparent|1x1)(?:\.[a-z0-9]+)?$",
    re.IGNORECASE,
)
_IMAGE_EXT_RE = re.compile(r"\.(?:jpe?g|png|webp|gif|avif|svg)(?:$|[?#])", re.IGNORECASE)


def _extract_image_url(image_val, base_url=None):
    if isinstance(image_val, list):
        for item in image_val:
            resolved = _extract_image_url(item, base_url=base_url)
            if resolved:
                return resolved
        return None
    if isinstance(image_val, dict):
        for key in ("url", "contentUrl", "src"):
            if image_val.get(key):
                resolved = _extract_image_url(image_val.get(key), base_url=base_url)
                if resolved:
                    return resolved
        sizes = image_val.get("sizes")
        if isinstance(sizes, dict):
            for preferred in ("large", "medium_large", "medium", "thumbnail", "full"):
                if preferred in sizes:
                    resolved = _extract_image_url(sizes.get(preferred), base_url=base_url)
                    if resolved:
                        return resolved
            for val in sizes.values():
                resolved = _extract_image_url(val, base_url=base_url)
                if resolved:
                    return resolved
        return None
    if not isinstance(image_val, str):
        return None
    candidate = image_val.strip()
    if not candidate or candidate.lower().startswith(("data:", "javascript:", "mailto:")):
        return None
    if candidate.startswith("//"):
        if base_url and base_url.lower().startswith(("http://", "https://")):
            scheme = urllib.parse.urlparse(base_url).scheme or "https"
            candidate = f"{scheme}:{candidate}"
        else:
            return None
    elif not candidate.lower().startswith(("http://", "https://")):
        if base_url and base_url.lower().startswith(("http://", "https://")):
            candidate = urllib.parse.urljoin(base_url, candidate)
        else:
            return None
    parsed = urllib.parse.urlparse(candidate)
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.netloc:
        return None
    if _SPACER_IMAGE_RE.search(parsed.path or ""):
        return None
    return candidate[:2000]


def _extract_organizer_name(org_val):
    if isinstance(org_val, list):
        org_val = org_val[0] if org_val else None
    if isinstance(org_val, dict):
        return clean_html_text(org_val.get("name"))
    if isinstance(org_val, str):
        return clean_html_text(org_val)
    return None


def _dedupe_categories(values):
    seen = set()
    result = []
    for raw in values:
        cleaned = clean_html_text(raw)
        if not cleaned:
            continue
        key = cleaned.lower()
        if key not in seen:
            seen.add(key)
            result.append(cleaned)
    return result


def _collect_jsonld_categories(node):
    hints = []
    node_type = node.get("@type")
    for t in (node_type if isinstance(node_type, list) else [node_type]):
        if isinstance(t, str) and t.strip() and t.strip() != "Event":
            hints.append(t.strip())

    for key in ("category", "keywords", "about"):
        val = node.get(key)
        if isinstance(val, list):
            for item in val:
                if isinstance(item, dict):
                    hints.append(item.get("name"))
                elif isinstance(item, str):
                    hints.extend(part for part in item.split(","))
        elif isinstance(val, dict):
            hints.append(val.get("name"))
        elif isinstance(val, str):
            hints.extend(part for part in val.split(","))
    return _dedupe_categories(hints)


def parse_jsonld_events(html_text, default_source_url):
    """Extract Schema.org Event objects from <script type='application/ld+json'> tags."""
    parser = _JsonLdScriptParser()
    parser.feed(html_text)
    parser.close()
    events = []

    for block in parser.blocks:
        try:
            data = json.loads(block)
        except json.JSONDecodeError:
            continue
        for node in _iter_event_nodes(data):
            loc_info = _extract_location(node.get("location"))
            attendance_mode = _map_attendance_mode(node.get("eventAttendanceMode"))
            if loc_info["virtual_url"] and attendance_mode == "offline":
                attendance_mode = "online"
            raw_categories = _collect_jsonld_categories(node)
            events.append(
                {
                    "title": clean_html_text(node.get("name")),
                    "description": clean_html_text(node.get("description")),
                    "start_time": node.get("startDate"),
                    "end_time": node.get("endDate"),
                    "location": loc_info["location"],
                    "address": loc_info["address"],
                    "municipality": loc_info["municipality"],
                    "province_code": loc_info["province_code"],
                    "attendance_mode": attendance_mode,
                    "virtual_url": loc_info["virtual_url"],
                    "category": raw_categories[0] if raw_categories else None,
                    "categories": raw_categories,
                    "event_status": _map_schema_status(node.get("eventStatus")),
                    "photo_url": _extract_image_url(node.get("image"), base_url=node.get("url") or default_source_url),
                    "contact_name": _extract_organizer_name(node.get("organizer")),
                    "source_url": node.get("url") or default_source_url,
                    "external_uid": node.get("identifier") or node.get("@id") or node.get("url"),
                }
            )
    return events


def parse_tribe_json_events(json_text, default_source_url):
    """Parse WordPress 'The Events Calendar' (/wp-json/tribe/events/v1/events) payloads."""
    payload = json.loads(json_text)
    if isinstance(payload, dict):
        items = payload.get("events", [])
    elif isinstance(payload, list):
        items = payload
    else:
        return []
    if not isinstance(items, list):
        return []

    events = []
    for item in items:
        if not isinstance(item, dict):
            continue
        venue = item.get("venue")
        location = None
        address = None
        municipality = None
        province_code = "SK"
        if isinstance(venue, dict) and venue:
            location = clean_html_text(venue.get("venue"))
            street = clean_html_text(venue.get("address"))
            city = clean_html_text(venue.get("city"))
            province_code = normalize_province_code(
                venue.get("province") or venue.get("stateprovince")
            )
            postal = clean_html_text(venue.get("zip"))
            addr_parts = [p for p in (street, city, province_code, postal) if p]
            address = ", ".join(addr_parts) if addr_parts else None
            municipality = extract_municipality(city, location, address)

        raw_hints = []
        for field in ("categories", "tags"):
            entries = item.get(field) or []
            if isinstance(entries, list):
                for entry in entries:
                    if isinstance(entry, dict):
                        raw_hints.append(entry.get("name") or entry.get("slug"))
                    elif isinstance(entry, str):
                        raw_hints.append(entry)
        raw_categories = _dedupe_categories(raw_hints)
        cat_name = raw_categories[0] if raw_categories else None

        website = (item.get("website") or "").strip() or None
        is_virtual = bool(item.get("is_virtual"))
        virtual_url = item.get("virtual_url") or (website if is_virtual else None)
        attendance_mode = "online" if is_virtual and not location else ("mixed" if is_virtual else "offline")

        events.append(
            {
                "title": clean_html_text(item.get("title")),
                "description": clean_html_text(item.get("description") or item.get("excerpt")),
                "start_time": item.get("start_date"),
                "end_time": item.get("end_date"),
                "timezone": item.get("timezone") or "America/Regina",
                "location": location,
                "address": address,
                "municipality": municipality,
                "province_code": province_code,
                "attendance_mode": attendance_mode,
                "virtual_url": virtual_url,
                "category": cat_name,
                "categories": raw_categories,
                "photo_url": _extract_image_url(item.get("image"), base_url=item.get("url") or default_source_url),
                "contact_name": _extract_organizer_name(item.get("organizer")),
                "source_url": item.get("url") or default_source_url,
                "external_uid": str(item.get("global_id") or item.get("id") or item.get("url") or ""),
            }
        )
    return events


def _unfold_ics_lines(ics_text):
    normalized = ics_text.replace("\r\n", "\n").replace("\r", "\n")
    lines = []
    for line in normalized.split("\n"):
        if line.startswith((" ", "\t")) and lines:
            lines[-1] += line[1:]
        else:
            lines.append(line)
    return lines


def _unescape_ics_text(value):
    return (
        value.replace("\\n", "\n")
        .replace("\\N", "\n")
        .replace("\\,", ",")
        .replace("\\;", ";")
        .replace("\\\\", "\\")
    )


def _parse_ics_datetime(value, params):
    raw = value.strip()
    if re.fullmatch(r"\d{8}", raw):
        return f"{raw[:4]}-{raw[4:6]}-{raw[6:8]}T00:00"
    match = re.fullmatch(r"(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?", raw)
    if not match:
        return raw
    year, month, day, hour, minute, second, is_utc = match.groups()
    sec = int(second or 0)
    dt = datetime(int(year), int(month), int(day), int(hour), int(minute), sec)
    if is_utc:
        dt = dt.replace(tzinfo=timezone.utc).astimezone(REGINA_TZ)
    elif params.get("TZID", "").upper() in {"UTC", "ETC/UTC"}:
        dt = dt.replace(tzinfo=timezone.utc).astimezone(REGINA_TZ)
    return dt.strftime("%Y-%m-%dT%H:%M")


def parse_ics_events(ics_text, default_source_url):
    """Parse RFC 5545 VEVENT blocks into raw event dictionaries."""
    events = []
    current = None

    for line in _unfold_ics_lines(ics_text):
        stripped = line.strip()
        if stripped == "BEGIN:VEVENT":
            current = {}
            continue
        if stripped == "END:VEVENT":
            if current is not None:
                categories = _dedupe_categories(current.get("CATEGORIES_LIST") or [])
                events.append(
                    {
                        "title": current.get("SUMMARY"),
                        "description": current.get("DESCRIPTION"),
                        "start_time": current.get("DTSTART"),
                        "end_time": current.get("DTEND"),
                        "location": current.get("LOCATION"),
                        "category": categories[0] if categories else None,
                        "categories": categories,
                        "event_status": _map_schema_status(current.get("STATUS")),
                        "rrule": current.get("RRULE"),
                        "photo_url": current.get("IMAGE_URL"),
                        "source_url": current.get("URL") or default_source_url,
                        "external_uid": current.get("UID"),
                    }
                )
            current = None
            continue
        if current is None or ":" not in line:
            continue

        left, value = line.split(":", 1)
        parts = left.split(";")
        prop = parts[0].upper()
        params = {}
        for part in parts[1:]:
            if "=" in part:
                pk, pv = part.split("=", 1)
                params[pk.upper()] = pv

        if prop in {"DTSTART", "DTEND"}:
            current[prop] = _parse_ics_datetime(value, params)
        elif prop == "CATEGORIES":
            cat_items = [_unescape_ics_text(item).strip() for item in value.split(",")]
            current.setdefault("CATEGORIES_LIST", []).extend(item for item in cat_items if item)
        elif prop in {"SUMMARY", "DESCRIPTION", "LOCATION"}:
            current[prop] = _unescape_ics_text(value).strip()
        elif prop in {"UID", "URL", "STATUS", "RRULE"}:
            current[prop] = value.strip()
        elif prop == "IMAGE":
            img_url = _extract_image_url(value.strip(), base_url=current.get("URL") or default_source_url)
            if img_url and not current.get("IMAGE_URL"):
                current["IMAGE_URL"] = img_url
        elif prop == "ATTACH":
            fmt = params.get("FMTTYPE", "").lower()
            raw_attach = value.strip()
            if fmt.startswith("image/") or _IMAGE_EXT_RE.search(raw_attach):
                img_url = _extract_image_url(raw_attach, base_url=current.get("URL") or default_source_url)
                if img_url and not current.get("IMAGE_URL"):
                    current["IMAGE_URL"] = img_url

    return events


# ---------- Universal 3-Layer HTML Event Extraction (Layers 1 -> 2 -> 3) ----------

_LAYERED_MONTH_NUMBERS = {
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
_LAYERED_WEEKDAY_NUMBERS = {
    "monday": 0, "mondays": 0, "mon": 0,
    "tuesday": 1, "tuesdays": 1, "tue": 1, "tues": 1,
    "wednesday": 2, "wednesdays": 2, "wed": 2,
    "thursday": 3, "thursdays": 3, "thu": 3, "thur": 3, "thurs": 3,
    "friday": 4, "fridays": 4, "fri": 4,
    "saturday": 5, "saturdays": 5, "sat": 5,
    "sunday": 6, "sundays": 6, "sun": 6,
}
_LAYERED_MONTH_NAMES_RE = (
    r"Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|"
    r"Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?"
)
_LAYERED_MONTH_YEAR_RE = re.compile(rf"\b({_LAYERED_MONTH_NAMES_RE})\.?\s+(20\d{{2}})\b", re.IGNORECASE)
_LAYERED_ISO_DATE_RE = re.compile(r"\b(20\d{2})-(\d{2})-(\d{2})\b")
_LAYERED_MONTH_DAY_RE = re.compile(
    rf"\b(?P<month>{_LAYERED_MONTH_NAMES_RE})\.?\s+(?P<day>\d{{1,2}})(?:st|nd|rd|th)?(?:,?\s*(?P<year>20\d{{2}}))?\b",
    re.IGNORECASE,
)
_LAYERED_DAY_MONTH_RE = re.compile(
    rf"\b(?P<day>\d{{1,2}})(?:st|nd|rd|th)?\s+(?P<month>{_LAYERED_MONTH_NAMES_RE})\.?(?:,?\s*(?P<year>20\d{{2}}))?\b",
    re.IGNORECASE,
)
_LAYERED_TIME_RANGE_RE = re.compile(
    r"(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?)\s*(?:-|–|—|to)\s*(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?))",
    re.IGNORECASE,
)
_LAYERED_SINGLE_TIME_RE = re.compile(
    r"(?<!\d)(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)|\d{1,2}:\d{2})(?!\d)",
    re.IGNORECASE,
)
_LAYERED_RECURRING_WEEKDAY_RE = re.compile(
    r"^(?:[•\-\*]\s*)?(?:every\s+)?(?P<weekday>Mondays?|Tuesdays?|Wednesdays?|Thursdays?|Fridays?|Saturdays?|Sundays?)"
    r"(?:\s*,|\s+at\b|\s*[:\-–—])\s*(?P<rest>.+)$",
    re.IGNORECASE,
)
_LAYERED_LEADING_WEEKDAY_RE = re.compile(
    r"^(?:(?:Mon|Tue|Tues|Wed|Thu|Thur|Thurs|Fri|Sat|Sun)(?:day|sday|nesday|rsday)?,?\s+)+",
    re.IGNORECASE,
)
_LAYERED_AT_VENUE_RE = re.compile(
    r"^(.+?)\s+at\s+([A-Z0-9][A-Za-z0-9'&.,\-\s]{2,80})$"
)
_LAYERED_VENUE_WORD_RE = re.compile(
    r"\b(?:library|hall|arena|cent(?:re|er)|rink|museum|church|parish|chapel|legion|"
    r"theat(?:re|er)|park|school|club|pool|grounds|place|auditorium|gym|stadium|"
    r"estevan|weyburn|carlyle|oxbow|lampman|midale|macoun|bienfait|stoughton|carnduff|alameda|torquay|benson)\b",
    re.IGNORECASE,
)
_IGNORED_CHROME_TAGS = frozenset({"script", "style", "noscript", "svg", "nav", "footer", "aside", "template"})
_IGNORED_CHROME_ROLE = frozenset({"navigation", "banner", "contentinfo", "complementary"})
_IGNORED_CHROME_TOKEN_RE = re.compile(
    r"(?<![a-z0-9])(?:nav|navbar|navigation|menu|main-menu|sidebar|widget-area|footer|"
    r"site-footer|site-header|breadcrumbs?|pager|pagination|cookie|skip-link)(?![a-z0-9])",
    re.IGNORECASE,
)
_EVENT_CONTAINER_HINT_RE = re.compile(
    r"(?:event|calendar|listing|schedule|upcoming|program|agenda|fc-event|tribe-events)",
    re.IGNORECASE,
)


def _reference_regina_now(reference_now=None):
    base = reference_now if reference_now is not None else datetime.now(timezone.utc)
    if base.tzinfo is None:
        base = base.replace(tzinfo=timezone.utc)
    return base.astimezone(REGINA_TZ)


def _is_chrome_container(tag_lower, attr_map, inside_card=False):
    if tag_lower in _IGNORED_CHROME_TAGS:
        return True
    if tag_lower == "header" and not inside_card:
        return True
    role = (attr_map.get("role") or "").strip().lower()
    if role in _IGNORED_CHROME_ROLE:
        return True
    cls_id = f"{attr_map.get('class', '')} {attr_map.get('id', '')}".strip()
    if cls_id and _IGNORED_CHROME_TOKEN_RE.search(cls_id) and not _EVENT_CONTAINER_HINT_RE.search(cls_id):
        return True
    return False


def _infer_year(month, day, explicit_year, regina_now, context_year=None):
    if explicit_year is not None:
        return int(explicit_year)
    if context_year is not None:
        candidate_year = int(context_year)
    elif regina_now.month - int(month) >= 6:
        candidate_year = regina_now.year + 1
    else:
        candidate_year = regina_now.year
    try:
        datetime(candidate_year, int(month), int(day))
        return candidate_year
    except ValueError:
        return candidate_year


def _parse_layered_clock(token, fallback_meridiem=None):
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


def _extract_layered_times(text):
    range_match = _LAYERED_TIME_RANGE_RE.search(text)
    if range_match:
        end_raw = range_match.group(2)
        mer_match = re.search(r"(a\.?m\.?|p\.?m\.?)", end_raw, re.IGNORECASE)
        fallback_mer = mer_match.group(1).lower().replace(".", "") if mer_match else None
        start_clock = _parse_layered_clock(range_match.group(1), fallback_meridiem=fallback_mer)
        end_clock = _parse_layered_clock(end_raw)
        if start_clock:
            return start_clock, end_clock, range_match.span()
    single_match = _LAYERED_SINGLE_TIME_RE.search(text)
    if single_match:
        start_clock = _parse_layered_clock(single_match.group(1))
        if start_clock:
            return start_clock, None, single_match.span()
    return None, None, None


def _extract_layered_date(text, regina_now, context_year=None, context_month=None):
    iso_match = _LAYERED_ISO_DATE_RE.search(text)
    if iso_match:
        year, month, day = int(iso_match.group(1)), int(iso_match.group(2)), int(iso_match.group(3))
        try:
            iso = datetime(year, month, day).strftime("%Y-%m-%d")
            return iso, iso_match.span()
        except ValueError:
            pass

    md_match = _LAYERED_MONTH_DAY_RE.search(text)
    if md_match:
        month = _LAYERED_MONTH_NUMBERS[md_match.group("month").lower()]
        day = int(md_match.group("day"))
        explicit_year = md_match.group("year")
        year = _infer_year(month, day, explicit_year, regina_now, context_year=context_year if not explicit_year else None)
        try:
            iso = datetime(year, month, day).strftime("%Y-%m-%d")
            return iso, md_match.span()
        except ValueError:
            pass

    dm_match = _LAYERED_DAY_MONTH_RE.search(text)
    if dm_match:
        month = _LAYERED_MONTH_NUMBERS[dm_match.group("month").lower()]
        day = int(dm_match.group("day"))
        explicit_year = dm_match.group("year")
        year = _infer_year(month, day, explicit_year, regina_now, context_year=context_year if not explicit_year else None)
        try:
            iso = datetime(year, month, day).strftime("%Y-%m-%d")
            return iso, dm_match.span()
        except ValueError:
            pass

    if context_year and context_month:
        day_only = re.match(r"^\s*(?:Day\s+)?(\d{1,2})\b(?:\s*[:\-–—|])?", text, re.IGNORECASE)
        if day_only:
            day = int(day_only.group(1))
            try:
                iso = datetime(int(context_year), int(context_month), day).strftime("%Y-%m-%d")
                return iso, day_only.span()
            except ValueError:
                pass
    return None, None


def _is_stale_past_datetime(date_iso, start_clock, regina_now):
    try:
        hour, minute = (int(p) for p in (start_clock or "00:00").split(":")[:2])
        dt = datetime.strptime(date_iso, "%Y-%m-%d").replace(hour=hour, minute=minute, tzinfo=REGINA_TZ)
        if not start_clock:
            # Date-only entries remain valid throughout their calendar day.
            return date_iso < regina_now.strftime("%Y-%m-%d")
        return dt <= regina_now
    except ValueError:
        return True


def _split_trailing_at_venue(title):
    cleaned = (title or "").strip()
    match = _LAYERED_AT_VENUE_RE.match(cleaned)
    if match:
        candidate_title = match.group(1).strip(" -–—:|")
        candidate_venue = match.group(2).strip(" .")
        if len(candidate_title) >= 3 and _LAYERED_VENUE_WORD_RE.search(candidate_venue):
            return candidate_title, candidate_venue
    return cleaned, None


def _clean_extracted_title(raw):
    cleaned = _LAYERED_LEADING_WEEKDAY_RE.sub("", (raw or "").strip())
    cleaned = re.sub(r"^[\s\-–—:|•*,]+|[\s\-–—:|•*,]+$", "", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


def _filter_noise_candidate(title, description=""):
    from python_scraper.filters import is_noise_or_non_event

    is_noise, _ = is_noise_or_non_event(title, description)
    if is_noise:
        return True
    cleaned = re.sub(r"[^a-z0-9]+", " ", str(title or "").lower()).strip()
    if cleaned in {m.lower() for m in KNOWN_MUNICIPALITIES}:
        return True
    return False


class _HtmlWidgetExtractor(HTMLParser):
    """Extract custom calendar grid cells, event table rows, and repeating event cards."""

    def __init__(self, base_url):
        super().__init__()
        self.base_url = base_url
        self.items = []
        self._ignore_depth = 0
        self._heading_buf = None
        self._heading_depth = 0
        self._context_year = None
        self._context_month = None
        self._table_stack = []
        self._cell_stack = []
        self._row_stack = []
        self._card_stack = []

    def _update_month_context(self, text):
        m = _LAYERED_MONTH_YEAR_RE.search(text or "")
        if m:
            self._context_month = _LAYERED_MONTH_NUMBERS[m.group(1).lower()]
            self._context_year = int(m.group(2))

    def handle_starttag(self, tag, attrs):
        tag_lower = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}

        if self._ignore_depth > 0:
            self._ignore_depth += 1
            return
        if _is_chrome_container(tag_lower, attr_map, inside_card=bool(self._card_stack or self._table_stack)):
            self._ignore_depth = 1
            return

        if tag_lower in {"h1", "h2", "h3", "h4", "caption"}:
            self._heading_buf = []
            self._heading_depth = 1
        elif self._heading_buf is not None:
            self._heading_depth += 1

        if tag_lower == "table":
            cls = attr_map.get("class", "").lower()
            is_grid = any(k in cls for k in ("calendar", "month", "cal-grid"))
            self._table_stack.append({
                "is_grid": is_grid,
                "context_year": self._context_year,
                "context_month": self._context_month,
            })

        if tag_lower == "tr" and self._table_stack:
            self._row_stack.append({"cells": [], "href": None, "date_attrs": []})

        if tag_lower in {"td", "th"} and self._table_stack:
            cls = attr_map.get("class", "").lower()
            if "day" in cls or attr_map.get("data-date"):
                self._table_stack[-1]["is_grid"] = True
            self._cell_stack.append({
                "tag": tag_lower,
                "parts": [],
                "hrefs": [],
                "data_date": attr_map.get("data-date", "").strip() or None,
                "child_events": [],
                "child_link_buf": None,
            })
            if self._row_stack and attr_map.get("data-date"):
                self._row_stack[-1]["date_attrs"].append(attr_map.get("data-date").strip())

        cls = attr_map.get("class", "").lower()
        is_card = (
            tag_lower == "article"
            or (tag_lower in {"div", "li", "section"} and bool(_EVENT_CONTAINER_HINT_RE.search(cls)))
        )
        if is_card and not self._cell_stack:
            for parent_card in self._card_stack:
                parent_card["has_child_card"] = True
            self._card_stack.append({
                "tag": tag_lower,
                "depth": 1,
                "segments": [],
                "href": None,
                "photo_url": None,
                "date_attr": attr_map.get("data-date", "").strip() or None,
                "has_child_card": False,
                "role_stack": [],
                "buf": [],
                "context_year": self._context_year,
                "context_month": self._context_month,
            })
            return

        if self._card_stack:
            card = self._card_stack[-1]
            card["depth"] += 1
            if tag_lower == "a" and not card["href"]:
                href = attr_map.get("href", "").strip()
                if href and not href.startswith(("#", "javascript:", "mailto:")):
                    card["href"] = urllib.parse.urljoin(self.base_url, href)
            if tag_lower == "img" and not card["photo_url"]:
                srcset = (attr_map.get("srcset") or attr_map.get("data-srcset") or "").strip()
                srcset_first = srcset.split(",")[0].strip().split()[0] if srcset else ""
                for img_attr in (
                    attr_map.get("src"),
                    attr_map.get("data-src"),
                    attr_map.get("data-lazy-src"),
                    srcset_first,
                ):
                    resolved_img = _extract_image_url(img_attr, base_url=self.base_url)
                    if resolved_img:
                        card["photo_url"] = resolved_img
                        break
            if tag_lower == "time" and attr_map.get("datetime"):
                card["segments"].append(("datetime", attr_map["datetime"].strip()))
            if attr_map.get("data-date"):
                card["segments"].append(("datetime", attr_map["data-date"].strip()))
            if card["buf"]:
                prev = re.sub(r"\s+", " ", html.unescape("".join(card["buf"]))).strip()
                if prev:
                    prev_role = card["role_stack"][-1][1] if card["role_stack"] else "text"
                    card["segments"].append((prev_role, prev))
                card["buf"] = []
            role = "text"
            if tag_lower in {"h1", "h2", "h3", "h4"} or "title" in cls:
                role = "title"
            elif any(k in cls for k in ("location", "venue", "place", "facility")):
                role = "location"
            elif any(k in cls for k in ("municipality", "town", "city", "community")):
                role = "municipality"
            elif any(k in cls for k in ("desc", "summary", "excerpt")):
                role = "description"
            elif any(k in cls for k in ("date", "time")):
                role = "datetime"
            card["role_stack"].append((tag_lower, role))

        if self._cell_stack:
            cell = self._cell_stack[-1]
            if tag_lower == "a":
                href = attr_map.get("href", "").strip()
                resolved = urllib.parse.urljoin(self.base_url, href) if href and not href.startswith(("#", "javascript:", "mailto:")) else None
                if resolved:
                    cell["hrefs"].append(resolved)
                    if self._row_stack and not self._row_stack[-1]["href"]:
                        self._row_stack[-1]["href"] = resolved
                cell["child_link_buf"] = {"href": resolved, "parts": []}
            elif tag_lower in {"li", "div", "p", "br", "span", "strong", "time"}:
                cell["parts"].append("\n")

    def handle_endtag(self, tag):
        tag_lower = tag.lower()
        if self._ignore_depth > 0:
            self._ignore_depth -= 1
            return

        if self._heading_buf is not None:
            self._heading_depth -= 1
            if self._heading_depth <= 0:
                heading_text = re.sub(r"\s+", " ", html.unescape("".join(self._heading_buf))).strip()
                self._update_month_context(heading_text)
                if self._table_stack and tag_lower == "caption" and self._context_year and self._context_month:
                    self._table_stack[-1]["is_grid"] = True
                    self._table_stack[-1]["context_year"] = self._context_year
                    self._table_stack[-1]["context_month"] = self._context_month
                self._heading_buf = None
                self._heading_depth = 0

        if self._cell_stack:
            cell = self._cell_stack[-1]
            if tag_lower == "a" and cell["child_link_buf"] is not None:
                link_info = cell["child_link_buf"]
                cell["child_link_buf"] = None
                link_text = re.sub(r"\s+", " ", html.unescape("".join(link_info["parts"]))).strip()
                if link_text:
                    cell["child_events"].append({"text": link_text, "href": link_info["href"]})
            if tag_lower in {"li", "div", "p", "span", "strong", "time"}:
                cell["parts"].append("\n")
            if tag_lower in {"td", "th"}:
                cell = self._cell_stack.pop()
                raw_text = "\n".join(
                    re.sub(r"\s+", " ", html.unescape(part)).strip()
                    for part in "".join(cell["parts"]).splitlines()
                    if part.strip()
                )
                if self._row_stack:
                    self._row_stack[-1]["cells"].append({
                        "tag": cell["tag"],
                        "text": raw_text,
                        "href": cell["hrefs"][0] if cell["hrefs"] else None,
                        "data_date": cell["data_date"],
                        "child_events": cell["child_events"],
                    })
                return

        if tag_lower == "tr" and self._row_stack:
            row = self._row_stack.pop()
            if self._table_stack:
                table_ctx = self._table_stack[-1]
                header_texts = [c["text"].strip().lower() for c in row["cells"] if c["tag"] == "th"]
                if header_texts and any(h[:3] in {"sun", "mon", "tue", "wed", "thu", "fri", "sat"} for h in header_texts):
                    table_ctx["is_grid"] = True
                self.items.append({
                    "kind": "grid_row" if table_ctx["is_grid"] else "table_row",
                    "row": row,
                    "context_year": table_ctx["context_year"] or self._context_year,
                    "context_month": table_ctx["context_month"] or self._context_month,
                })
            return

        if tag_lower == "table" and self._table_stack:
            self._table_stack.pop()
            return

        if self._card_stack:
            card = self._card_stack[-1]
            card["depth"] -= 1
            if card["role_stack"] and card["role_stack"][-1][0] == tag_lower and card["depth"] > 0:
                _, role = card["role_stack"].pop()
                seg_text = re.sub(r"\s+", " ", html.unescape("".join(card["buf"]))).strip()
                card["buf"] = []
                if seg_text:
                    card["segments"].append((role, seg_text))
            if card["depth"] <= 0:
                finished = self._card_stack.pop()
                tail = re.sub(r"\s+", " ", html.unescape("".join(finished["buf"]))).strip()
                if tail:
                    finished["segments"].append(("text", tail))
                if not finished["has_child_card"] and finished["segments"]:
                    self.items.append({
                        "kind": "card",
                        "card": finished,
                        "context_year": finished["context_year"],
                        "context_month": finished["context_month"],
                    })

    def handle_data(self, data):
        if self._ignore_depth > 0:
            return
        if self._heading_buf is not None:
            self._heading_buf.append(data)
        if self._cell_stack:
            cell = self._cell_stack[-1]
            cell["parts"].append(data)
            if cell["child_link_buf"] is not None:
                cell["child_link_buf"]["parts"].append(data)
        elif self._card_stack:
            self._card_stack[-1]["buf"].append(data)


def parse_html_calendar_widgets(
    html_text,
    default_source_url,
    *,
    reference_now=None,
    drop_past=True,
):
    """Layer 2 extractor for custom HTML calendar grids, event tables, and repeating event cards."""
    if not html_text:
        return []

    regina_now = _reference_regina_now(reference_now)
    extractor = _HtmlWidgetExtractor(default_source_url)
    extractor.feed(html_text)
    extractor.close()

    events = []
    seen = set()

    def add_candidate(title, date_iso, start_clock, end_clock, location=None, municipality=None, description=None, source_url=None, photo_url=None):
        clean_title, split_loc = _split_trailing_at_venue(_clean_extracted_title(title))
        resolved_loc = clean_html_text(location) or split_loc
        if not clean_title or len(clean_title) < 3:
            return
        if _filter_noise_candidate(clean_title, description or ""):
            return
        if drop_past and _is_stale_past_datetime(date_iso, start_clock, regina_now):
            return
        eff_clock = start_clock or "00:00"
        start_time = f"{date_iso}T{eff_clock}"
        end_time = f"{date_iso}T{end_clock}" if end_clock else None
        key = (clean_title.lower(), start_time)
        if key in seen:
            return
        seen.add(key)
        digest = hashlib.sha1(f"{clean_title.lower()}|{start_time}|{resolved_loc or ''}".encode("utf-8")).hexdigest()[:12]
        events.append({
            "title": clean_title,
            "description": clean_html_text(description) or f"{clean_title}.",
            "start_time": start_time,
            "end_time": end_time,
            "location": resolved_loc,
            "municipality": clean_html_text(municipality) or extract_municipality(None, resolved_loc, description),
            "province_code": "SK",
            "photo_url": photo_url,
            "source_url": source_url or default_source_url,
            "external_uid": f"html-widget-{digest}",
            "source_meta": {"extraction_layer": "html_widget"},
        })

    for item in extractor.items:
        kind = item["kind"]
        ctx_year = item.get("context_year")
        ctx_month = item.get("context_month")

        if kind == "grid_row":
            for cell in item["row"]["cells"]:
                if cell["tag"] == "th":
                    continue
                cell_text = cell["text"]
                lines = [ln.strip() for ln in cell_text.splitlines() if ln.strip()]
                date_iso = None
                if cell["data_date"]:
                    date_iso, _ = _extract_layered_date(cell["data_date"], regina_now, context_year=ctx_year, context_month=ctx_month)
                if not date_iso and lines:
                    date_iso, _ = _extract_layered_date(lines[0], regina_now, context_year=ctx_year, context_month=ctx_month)
                if not date_iso:
                    continue

                if cell["child_events"]:
                    for child in cell["child_events"]:
                        raw_child = child["text"]
                        if re.fullmatch(r"\d{1,2}", raw_child):
                            continue
                        s_clk, e_clk, t_span = _extract_layered_times(raw_child)
                        title_raw = (raw_child[:t_span[0]] + " " + raw_child[t_span[1]:]) if t_span else raw_child
                        add_candidate(
                            title=title_raw,
                            date_iso=date_iso,
                            start_clock=s_clk,
                            end_clock=e_clk,
                            description=raw_child,
                            source_url=child["href"] or default_source_url,
                        )
                elif lines:
                    first_tail = ""
                    if not cell["data_date"] and ctx_year and ctx_month:
                        day_head = re.match(r"^\s*(\d{1,2})\b(?:\s*[:\-–—|])?\s*(.*)$", lines[0])
                        if day_head:
                            first_tail = day_head.group(2).strip()
                    candidate_lines = ([first_tail] if first_tail else []) + lines[1:]
                    for entry_line in candidate_lines:
                        s_clk, e_clk, t_span = _extract_layered_times(entry_line)
                        title_raw = (entry_line[:t_span[0]] + " " + entry_line[t_span[1]:]) if t_span else entry_line
                        add_candidate(
                            title=title_raw,
                            date_iso=date_iso,
                            start_clock=s_clk,
                            end_clock=e_clk,
                            description=entry_line,
                            source_url=cell["href"] or default_source_url,
                        )

        elif kind == "table_row":
            cells = [c for c in item["row"]["cells"] if c["tag"] == "td"]
            if not cells:
                continue
            combined_row = " | ".join(c["text"].replace("\n", " ") for c in cells if c["text"])
            date_iso, _ = _extract_layered_date(
                item["row"]["date_attrs"][0] if item["row"]["date_attrs"] else combined_row,
                regina_now,
                context_year=ctx_year,
                context_month=ctx_month,
            )
            if not date_iso:
                continue
            start_clock, end_clock, _ = _extract_layered_times(combined_row)
            title = None
            location = None
            for cell in cells:
                txt = re.sub(r"\s+", " ", cell["text"]).strip()
                if not txt:
                    continue
                d_iso, d_span = _extract_layered_date(txt, regina_now, context_year=ctx_year, context_month=ctx_month)
                _, _, t_span = _extract_layered_times(txt)
                # Strip exact date/time cells so only descriptive cells populate title/venue.
                if (d_iso and d_span and len(txt) - (d_span[1] - d_span[0]) <= 6) or (t_span and len(txt) - (t_span[1] - t_span[0]) <= 4):
                    continue
                if title is None:
                    title = txt
                elif location is None and _LAYERED_VENUE_WORD_RE.search(txt):
                    location = txt
            if title:
                add_candidate(
                    title=title,
                    date_iso=date_iso,
                    start_clock=start_clock,
                    end_clock=end_clock,
                    location=location,
                    description=combined_row,
                    source_url=item["row"]["href"] or default_source_url,
                )

        elif kind == "card":
            card = item["card"]
            full_text = " | ".join(text for _, text in card["segments"])
            date_iso = None
            if card["date_attr"]:
                date_iso, _ = _extract_layered_date(card["date_attr"], regina_now, context_year=ctx_year, context_month=ctx_month)
            if not date_iso:
                for role, seg in card["segments"]:
                    if role == "datetime":
                        date_iso, _ = _extract_layered_date(seg, regina_now, context_year=ctx_year, context_month=ctx_month)
                        if date_iso:
                            break
            if not date_iso:
                date_iso, _ = _extract_layered_date(full_text, regina_now, context_year=ctx_year, context_month=ctx_month)
            if not date_iso:
                continue

            start_clock, end_clock, _ = _extract_layered_times(full_text)
            title = None
            location = None
            municipality = None
            desc_parts = []
            for role, seg in card["segments"]:
                d_iso, d_span = _extract_layered_date(seg, regina_now, context_year=ctx_year, context_month=ctx_month)
                _, _, t_span = _extract_layered_times(seg)
                is_pure_dt = (
                    (d_iso and d_span and len(seg) - (d_span[1] - d_span[0]) <= 8)
                    or (t_span and len(seg) - (t_span[1] - t_span[0]) <= 4)
                    or role == "datetime"
                )
                if role == "title" and not title:
                    title = seg
                elif role == "location" and not location:
                    location = seg
                elif role == "municipality" and not municipality:
                    municipality = seg
                elif role == "description":
                    desc_parts.append(seg)
                elif not is_pure_dt:
                    if not title:
                        title = seg
                    elif not location and _LAYERED_VENUE_WORD_RE.search(seg):
                        location = seg
                    elif seg != title:
                        desc_parts.append(seg)
            if title:
                add_candidate(
                    title=title,
                    date_iso=date_iso,
                    start_clock=start_clock,
                    end_clock=end_clock,
                    location=location,
                    municipality=municipality,
                    description=" — ".join(desc_parts) if desc_parts else full_text,
                    source_url=card["href"] or default_source_url,
                    photo_url=card.get("photo_url"),
                )

    return events


class _MainContentLineParser(HTMLParser):
    """Extract clean visible text lines from main content while excluding navbar/footer/sidebar chrome."""

    _LINE_BREAK_TAGS = frozenset({
        "p", "div", "li", "tr", "br", "h1", "h2", "h3", "h4", "h5", "h6",
        "article", "section", "td", "th", "dt", "dd",
    })

    def __init__(self):
        super().__init__()
        self.all_lines = []
        self.main_lines = []
        self._has_main = False
        self._main_depth = 0
        self._ignore_depth = 0
        self._buf = []

    def _flush_line(self):
        line = re.sub(r"\s+", " ", html.unescape("".join(self._buf))).strip()
        self._buf.clear()
        if line:
            self.all_lines.append(line)
            if self._main_depth > 0:
                self.main_lines.append(line)

    def handle_starttag(self, tag, attrs):
        tag_lower = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        cls = attr_map.get("class", "").lower()
        if self._ignore_depth > 0:
            self._ignore_depth += 1
            return
        # Tables and explicit card widgets belong to Layer 2; skip them in Layer 3 plain-text scanning
        # so multi-tag <time> + <span class="location"> fields never become orphan date lines.
        if (
            _is_chrome_container(tag_lower, attr_map, inside_card=False)
            or tag_lower == "table"
            or any(token in cls for token in ("event-card", "listing-card", "news-card", "program-card", "fc-event"))
        ):
            self._flush_line()
            self._ignore_depth = 1
            return

        role = (attr_map.get("role") or "").strip().lower()
        if tag_lower == "main" or role == "main":
            self._flush_line()
            self._has_main = True
            self._main_depth += 1
        elif self._main_depth > 0:
            self._main_depth += 1

        if tag_lower in self._LINE_BREAK_TAGS:
            self._flush_line()
            if tag_lower == "td":
                self._buf.append(" ")

    def handle_endtag(self, tag):
        tag_lower = tag.lower()
        if self._ignore_depth > 0:
            self._ignore_depth -= 1
            return
        if tag_lower in self._LINE_BREAK_TAGS:
            self._flush_line()
        if self._main_depth > 0:
            self._main_depth -= 1

    def handle_data(self, data):
        if self._ignore_depth > 0:
            return
        self._buf.append(data)

    def get_lines(self):
        self._flush_line()
        if self._has_main and self.main_lines:
            return self.main_lines
        return self.all_lines


def parse_plaintext_events(
    html_text,
    default_source_url,
    *,
    reference_now=None,
    drop_past=True,
    lookahead_days=28,
    max_recurring_occurrences=4,
):
    """Layer 3 plain-text Upcoming Events / date-line extractor from main page content."""
    if not html_text:
        return []

    regina_now = _reference_regina_now(reference_now)
    parser = _MainContentLineParser()
    parser.feed(html_text)
    parser.close()
    lines = parser.get_lines()

    events = []
    seen = set()
    context_year = None
    context_month = None

    def record_event(title, date_iso, start_clock, end_clock, raw_line, explicit_loc=None):
        clean_title, split_loc = _split_trailing_at_venue(_clean_extracted_title(title))
        resolved_loc = explicit_loc or split_loc
        if not clean_title or len(clean_title) < 3:
            return
        if _filter_noise_candidate(clean_title, raw_line):
            return
        if drop_past and _is_stale_past_datetime(date_iso, start_clock, regina_now):
            return
        eff_clock = start_clock or "00:00"
        start_time = f"{date_iso}T{eff_clock}"
        end_time = f"{date_iso}T{end_clock}" if end_clock else None
        key = (clean_title.lower(), start_time)
        if key in seen:
            return
        seen.add(key)
        digest = hashlib.sha1(f"{clean_title.lower()}|{start_time}".encode("utf-8")).hexdigest()[:12]
        events.append({
            "title": clean_title,
            "description": raw_line,
            "start_time": start_time,
            "end_time": end_time,
            "location": resolved_loc,
            "municipality": extract_municipality(None, resolved_loc, raw_line),
            "province_code": "SK",
            "source_url": default_source_url,
            "external_uid": f"plaintext-{digest}",
            "source_meta": {"extraction_layer": "plaintext", "raw_line": raw_line},
        })

    for line in lines:
        if len(line) > 220:
            continue

        # Track standalone month/year section headers such as "January 2028"
        month_hdr = _LAYERED_MONTH_YEAR_RE.search(line)
        if month_hdr and len(line) <= 40 and not _extract_layered_times(line)[0]:
            context_month = _LAYERED_MONTH_NUMBERS[month_hdr.group(1).lower()]
            context_year = int(month_hdr.group(2))
            continue

        # Skip pure placeholder / utility lines quickly before date parsing
        if _filter_noise_candidate(line, line):
            continue

        # 1. Bounded recurring weekly patterns (e.g., "Wednesdays, 10:00 AM - Story Time at Lampman Library")
        rec_match = _LAYERED_RECURRING_WEEKDAY_RE.match(line)
        if rec_match:
            target_weekday = _LAYERED_WEEKDAY_NUMBERS[rec_match.group("weekday").lower()]
            rest = rec_match.group("rest").strip()
            s_clk, e_clk, t_span = _extract_layered_times(rest)
            title_part = (rest[:t_span[0]] + " " + rest[t_span[1]:]) if t_span else rest
            clean_title, split_loc = _split_trailing_at_venue(_clean_extracted_title(title_part))
            if clean_title and not _filter_noise_candidate(clean_title, line):
                emitted = 0
                today_local = regina_now.date()
                for offset in range(max(1, int(lookahead_days)) + 1):
                    cand_date = today_local + timedelta(days=offset)
                    if cand_date.weekday() != target_weekday:
                        continue
                    date_iso = cand_date.strftime("%Y-%m-%d")
                    if drop_past and _is_stale_past_datetime(date_iso, s_clk, regina_now):
                        continue
                    record_event(clean_title, date_iso, s_clk, e_clk, line, explicit_loc=split_loc)
                    emitted += 1
                    if emitted >= max(1, int(max_recurring_occurrences)):
                        break
            continue

        # 2. Explicit dated lines (e.g., "Dec 9: Council Meeting", "December 16, 6:30 PM - Next Council Meeting")
        date_iso, date_span = _extract_layered_date(
            line,
            regina_now,
            context_year=context_year,
            context_month=None,
        )
        if not date_iso or not date_span:
            continue

        # Require either leading date-prefix or explicit delimiter so long body prose isn't treated as a calendar item.
        prefix_part = _LAYERED_LEADING_WEEKDAY_RE.sub("", line[: date_span[0]].strip()).strip("•-* ")
        after_part = line[date_span[1] :]
        if len(prefix_part) > 18 and not re.search(r"^\s*[,:\-–—|]", after_part):
            continue

        without_date = (line[: date_span[0]] + " " + line[date_span[1] :]).strip()
        s_clk, e_clk, t_span = _extract_layered_times(without_date)
        title_raw = (without_date[: t_span[0]] + " " + without_date[t_span[1] :]) if t_span else without_date
        record_event(title_raw, date_iso, s_clk, e_clk, line)

    return events


def extract_layered_html_events(
    html_text,
    default_source_url,
    *,
    layer1_events=None,
    default_municipality="",
    reference_now=None,
    drop_past=True,
):
    """Run Layer 1 (structured) -> Layer 2 (HTML widgets) -> Layer 3 (plain-text) with canonical dedup merge."""
    from python_scraper.filters import extract_event_status
    from python_scraper.normalizer import (
        canonical_token,
        compute_content_hash,
        compute_dedup_fingerprint,
        normalize_local_datetime,
    )
    from python_scraper.venues import normalize_venue_and_municipality

    l1 = list(layer1_events) if layer1_events is not None else parse_jsonld_events(html_text, default_source_url=default_source_url)
    l2 = parse_html_calendar_widgets(html_text, default_source_url=default_source_url, reference_now=reference_now, drop_past=drop_past)
    l3 = parse_plaintext_events(html_text, default_source_url=default_source_url, reference_now=reference_now, drop_past=drop_past)

    merged = []
    seen_uids = set()
    seen_hashes = set()
    seen_fingerprints = set()
    seen_title_dates = set()
    seen_place_dates = set()

    def register_key(item):
        _, cleaned_title = extract_event_status(item.get("title"), item.get("description"))
        raw_title = (item.get("title") or "").strip()
        title_for_key = cleaned_title or raw_title
        start_local = normalize_local_datetime(item.get("start_time")) or ""
        loc = item.get("location")
        muni = item.get("municipality") or default_municipality or None
        clean_loc, resolved_muni = normalize_venue_and_municipality(
            location=loc,
            municipality=muni,
            address=item.get("address"),
            title=title_for_key,
            description=item.get("description"),
        )
        effective_muni = resolved_muni or (default_municipality or None)
        ch = compute_content_hash(title_for_key, start_local, effective_muni, clean_loc)
        fp = compute_dedup_fingerprint(title_for_key, effective_muni, clean_loc, start_local)
        uid = (item.get("external_uid") or "").strip()
        day_token = start_local[:10]
        title_tok = canonical_token(title_for_key)
        raw_tok = canonical_token(raw_title)
        place_tokens = {
            canonical_token(v)
            for v in (loc, clean_loc, muni, effective_muni)
            if v and canonical_token(v)
        }
        return uid, ch, fp, (title_tok, day_token), (raw_tok, day_token), day_token, place_tokens

    for layer_idx, bucket in ((1, l1), (2, l2), (3, l3)):
        for ev in bucket:
            uid, ch, fp, td_key, raw_td_key, day_token, place_tokens = register_key(ev)
            if layer_idx > 1:
                if (
                    (uid and uid in seen_uids)
                    or (ch in seen_hashes)
                    or (fp in seen_fingerprints)
                    or (td_key in seen_title_dates)
                    or (raw_td_key in seen_title_dates)
                    or ((td_key[0], day_token) in seen_place_dates)
                ):
                    continue
            else:
                if uid and uid in seen_uids:
                    continue
            if uid:
                seen_uids.add(uid)
            seen_hashes.add(ch)
            seen_fingerprints.add(fp)
            if td_key[0] and td_key[1]:
                seen_title_dates.add(td_key)
            if raw_td_key[0] and raw_td_key[1]:
                seen_title_dates.add(raw_td_key)
            if day_token:
                for pt in place_tokens:
                    seen_place_dates.add((pt, day_token))
            merged.append(ev)

    return merged
