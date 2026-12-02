"""Structured Schema.org JSON-LD, RFC 5545 .ics, Tribe REST JSON, and HTML feed discovery parsers (stdlib only)."""

from datetime import datetime, timedelta, timezone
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

_RM_ESTEVAN_ALIASES = (
    "rm of estevan",
    "r.m. of estevan",
    "rural municipality of estevan",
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
        if any(alias in lowered for alias in _RM_ESTEVAN_ALIASES):
            return "RM of Estevan"
        for known in KNOWN_MUNICIPALITIES:
            if lowered == known.lower():
                return known
        for known in KNOWN_MUNICIPALITIES:
            if re.search(rf"\b{re.escape(known.lower())}\b", lowered):
                return known
        return explicit

    haystack = f"{location or ''} {address or ''}".lower()
    if any(alias in haystack for alias in _RM_ESTEVAN_ALIASES):
        return "RM of Estevan"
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


def _extract_image_url(image_val):
    if isinstance(image_val, list):
        image_val = image_val[0] if image_val else None
    if isinstance(image_val, dict):
        image_val = image_val.get("url") or image_val.get("contentUrl")
    if isinstance(image_val, str) and image_val.strip().startswith(("http://", "https://")):
        return image_val.strip()
    return None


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
                    "photo_url": _extract_image_url(node.get("image")),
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
                "photo_url": _extract_image_url(item.get("image")),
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

    return events
