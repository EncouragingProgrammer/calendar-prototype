"""City of Estevan Pool & Rinks collector (ActiveNet public facility calendars)."""

from datetime import datetime, timedelta, timezone
import hashlib
import html
from html.parser import HTMLParser
import json
import re
import urllib.parse

from python_scraper.fetcher import BlockedDomainError
from python_scraper.normalizer import normalize_local_datetime
from python_scraper.parsers import clean_html_text, parse_jsonld_events
from python_scraper.sources.municipal_feeds import FeedSource
from python_scraper.venues import normalize_venue_name

DEFAULT_ACTIVENET_URL = (
    "https://anc.ca.apm.activecommunities.com/estevan/calendars"
    "?defaultCalendarId=1&displayType=0&locationId=9"
)

PUBLIC_SESSION_INCLUDE_RE = re.compile(
    r"(?<![a-z0-9])(?:"
    r"public\s+swim|lane\s+swim|family\s+swim|family\s+public\s+swim|"
    r"parent\s*(?:&|and)\s*tot(?:\s+(?:swim|skate))?|tot\s+swim|kids\s+swim|"
    r"aquafit|aqua\s*fit|water\s+aerobics|senior\s+swim|adult\s+swim|youth\s+swim|"
    r"toonie\s+swim|loonie\s+swim|free\s+swim|open\s+swim|drop-in\s+swim|holiday\s+swim|"
    r"public\s+skating|public\s+skate|family\s+skate|family\s+public\s+skate|"
    r"shinny|stick\s*(?:&|and)\s*puck|holiday\s+skate|free\s+skate|open\s+skate|"
    r"toonie\s+skate|loonie\s+skate|drop-in\s+skate|drop-in\s+hockey"
    r")(?![a-z0-9])",
    re.IGNORECASE,
)

PRIVATE_OR_MAINTENANCE_EXCLUDE_RE = re.compile(
    r"(?<![a-z0-9])(?:"
    r"private\s+rental|ice\s+rental|pool\s+rental|room\s+rental|facility\s+rental|"
    r"birthday\s+party|private\s+booking|private\s+lesson|private\s+swim|private\s+skate|"
    r"maintenance|pool\s+closure|arena\s+closure|facility\s+closed|closed\s+for|"
    r"staff\s+training|in-service|cleaning|school\s+booking|team\s+practice|"
    r"minor\s+hockey\s+practice|league\s+game\s+booking|reserved\s+for|private\s+event"
    r")(?![a-z0-9])",
    re.IGNORECASE,
)

_EMBEDDED_JSON_SCRIPT_RE = re.compile(
    r"<script[^>]*(?:type=[\"']application/json[\"']|id=[\"'][^\"']*(?:state|calendar|events)[^\"']*[\"'])[^>]*>(.*?)</script>",
    re.IGNORECASE | re.DOTALL,
)
_WINDOW_STATE_RE = re.compile(
    r"window\.__(?:INITIAL_STATE__|NEXT_DATA__|ACTIVENET_DATA__)__\s*=\s*(\{.*?\})\s*;?\s*</script>",
    re.IGNORECASE | re.DOTALL,
)
_DATE_IN_TEXT_RE = re.compile(
    r"(\d{4}-\d{2}-\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4})",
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


def is_public_session(title, description=""):
    """Return True strictly for public drop-in swim/skate sessions, excluding private rentals & maintenance."""
    title_clean = clean_html_text(title) or ""
    if not title_clean:
        return False
    desc_clean = clean_html_text(description) or ""
    combined = f"{title_clean} {desc_clean}".strip()
    if PRIVATE_OR_MAINTENANCE_EXCLUDE_RE.search(combined):
        return False
    return bool(PUBLIC_SESSION_INCLUDE_RE.search(combined))


def normalize_estevan_facility(venue_name):
    """Map City of Estevan aquatic & arena facility strings to canonical venue names."""
    return normalize_venue_name(venue_name) or "Estevan Leisure Centre"


def derive_activenet_api_url(calendar_url):
    """Derive ActiveNet multicenter calendar POST endpoint from a calendar page URL."""
    parsed = urllib.parse.urlparse(calendar_url or "")
    segments = [seg for seg in parsed.path.split("/") if seg]
    if "calendars" in segments:
        idx = segments.index("calendars")
        prefix = "/" + "/".join(segments[:idx]) if idx > 0 else ""
        return f"{parsed.scheme}://{parsed.netloc}{prefix}/rest/onlinecalendar/multicenter/events?locale=en-US"
    return None


def _combine_date_and_time(raw_date, raw_time):
    if not raw_time:
        return None
    text = str(raw_time).strip()
    if "T" in text or re.match(r"^\d{4}-\d{2}-\d{2}", text):
        return normalize_local_datetime(text)
    if not raw_date:
        return None
    date_part = _parse_date_only(raw_date)
    if not date_part:
        return None
    parsed_time = _parse_clock_token(text)
    if not parsed_time:
        return None
    return f"{date_part}T{parsed_time}"


def _parse_date_only(raw_date):
    text = (clean_html_text(raw_date) or "").strip()
    iso_match = re.search(r"\b(\d{4}-\d{2}-\d{2})\b", text)
    if iso_match:
        return iso_match.group(1)
    cleaned = re.sub(r"\bSept\.?\b", "Sep", text, flags=re.IGNORECASE).replace(".", "")
    for fmt in ("%b %d, %Y", "%B %d, %Y", "%b %d %Y", "%B %d %Y"):
        try:
            return datetime.strptime(cleaned, fmt).strftime("%Y-%m-%d")
        except ValueError:
            continue
    return None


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

    m24 = re.fullmatch(r"(\d{1,2}):(\d{2})(?::\d{2})?", cleaned)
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


def _parse_activenet_entry(entry, inherited_venue="", default_source_url=DEFAULT_ACTIVENET_URL):
    if not isinstance(entry, dict):
        return None
    title = clean_html_text(
        entry.get("title")
        or entry.get("event_name")
        or entry.get("activity_name")
        or entry.get("name")
    )
    description = clean_html_text(
        entry.get("description") or entry.get("desc") or entry.get("notes")
    )
    if not is_public_session(title, description or ""):
        return None

    date_hint = entry.get("date") or entry.get("event_date") or entry.get("start_date")
    raw_start = entry.get("start_time") or entry.get("start") or entry.get("start_datetime") or entry.get("start_date")
    raw_end = entry.get("end_time") or entry.get("end") or entry.get("end_datetime") or entry.get("end_date")

    start_time = _combine_date_and_time(date_hint, raw_start)
    if not start_time:
        return None
    end_date_hint = entry.get("end_date") or start_time[:10]
    end_time = _combine_date_and_time(end_date_hint, raw_end) if raw_end else None

    raw_venue = (
        entry.get("facility_name")
        or entry.get("center_name")
        or entry.get("facility")
        or entry.get("location")
        or entry.get("venue")
        or inherited_venue
    )
    location = normalize_estevan_facility(raw_venue)
    raw_id = entry.get("event_id") or entry.get("id") or entry.get("item_id")
    if raw_id:
        external_uid = f"activenet-{raw_id}"
    else:
        digest = hashlib.sha1(f"{title}|{start_time}|{location}".encode("utf-8")).hexdigest()[:12]
        external_uid = f"activenet-{digest}"

    source_url = (entry.get("event_url") or entry.get("url") or default_source_url or DEFAULT_ACTIVENET_URL).strip()
    return {
        "title": title,
        "description": description or f"{title} public drop-in session at {location} in Estevan.",
        "start_time": start_time,
        "end_time": end_time,
        "location": location,
        "municipality": "Estevan",
        "province_code": "SK",
        "source_url": source_url,
        "external_uid": external_uid,
    }


def _collect_event_records(payload):
    """Yield (event_dict, inherited_venue) pairs across known ActiveNet JSON shapes."""
    if isinstance(payload, list):
        for item in payload:
            if isinstance(item, dict) and isinstance(item.get("events"), list):
                venue = item.get("center_name") or item.get("facility_name") or item.get("name") or ""
                for child in item["events"]:
                    yield child, venue
            else:
                yield item, ""
        return

    if not isinstance(payload, dict):
        return

    if isinstance(payload.get("body"), dict):
        yield from _collect_event_records(payload["body"])
        return

    for key in ("center_events", "centers", "facilities"):
        groups = payload.get(key)
        if isinstance(groups, list):
            for group in groups:
                if not isinstance(group, dict):
                    continue
                venue = (
                    group.get("center_name")
                    or group.get("facility_name")
                    or group.get("location")
                    or group.get("name")
                    or ""
                )
                nested = group.get("events") or group.get("event_list") or []
                if isinstance(nested, list) and nested:
                    for item in nested:
                        yield item, venue
                elif group.get("title") or group.get("event_name"):
                    yield group, venue

    for key in ("events", "event_list", "items", "results"):
        items = payload.get(key)
        if isinstance(items, list):
            for item in items:
                yield item, ""


def parse_activenet_payload(json_text, default_source_url=DEFAULT_ACTIVENET_URL):
    """Parse ActiveNet JSON payload into normalized City of Estevan public drop-in events."""
    if isinstance(json_text, (dict, list)):
        data = json_text
    else:
        try:
            data = json.loads(json_text or "{}")
        except json.JSONDecodeError:
            return []

    events = []
    seen = set()
    for entry, inherited_venue in _collect_event_records(data):
        parsed = _parse_activenet_entry(
            entry,
            inherited_venue=inherited_venue,
            default_source_url=default_source_url,
        )
        if not parsed:
            continue
        dedup_key = (parsed["title"].lower(), parsed["start_time"], parsed["location"].lower())
        if dedup_key in seen:
            continue
        seen.add(dedup_key)
        events.append(parsed)
    return events


class _BlockRowParser(HTMLParser):
    """Collect candidate text blocks (tr, li, article, card div) from schedule HTML."""

    def __init__(self):
        super().__init__()
        self.blocks = []
        self._stack = []

    def handle_starttag(self, tag, attrs):
        tag_lower = tag.lower()
        attr_map = dict(attrs)
        cls = (attr_map.get("class") or "").lower()
        is_row = tag_lower in {"tr", "li", "article"} or (
            tag_lower == "div"
            and any(k in cls for k in ("event", "session", "schedule", "calendar", "row", "card"))
        )
        if is_row:
            self._stack.append([tag_lower, []])
        if self._stack and tag_lower in {"td", "th", "span", "p", "h2", "h3", "h4", "strong", "div"}:
            self._stack[-1][1].append(" | ")

    def handle_endtag(self, tag):
        tag_lower = tag.lower()
        if self._stack and self._stack[-1][0] == tag_lower:
            _, parts = self._stack.pop()
            text = re.sub(r"\s+", " ", html.unescape("".join(parts))).strip(" |")
            if text:
                self.blocks.append(text)

    def handle_data(self, data):
        for frame in self._stack:
            frame[1].append(data)


def parse_activenet_html(html_text, default_source_url=DEFAULT_ACTIVENET_URL):
    """Parse ActiveNet HTML page via embedded JSON, JSON-LD, or HTML schedule rows."""
    if not html_text:
        return []

    for pattern in (_EMBEDDED_JSON_SCRIPT_RE, _WINDOW_STATE_RE):
        for raw_json in pattern.findall(html_text):
            parsed = parse_activenet_payload(raw_json.strip(), default_source_url=default_source_url)
            if parsed:
                return parsed

    jsonld_raw = parse_jsonld_events(html_text, default_source_url=default_source_url)
    if jsonld_raw:
        filtered = []
        for item in jsonld_raw:
            if not is_public_session(item.get("title"), item.get("description") or ""):
                continue
            item["location"] = normalize_estevan_facility(item.get("location"))
            item["municipality"] = "Estevan"
            filtered.append(item)
        if filtered:
            return filtered

    extractor = _BlockRowParser()
    extractor.feed(html_text)
    extractor.close()

    events = []
    seen = set()
    for block in extractor.blocks:
        date_match = _DATE_IN_TEXT_RE.search(block)
        if not date_match:
            continue
        date_iso = _parse_date_only(date_match.group(1))
        if not date_iso:
            continue
        start_clock = None
        end_clock = None
        range_match = _TIME_RANGE_RE.search(block)
        if range_match:
            end_raw = range_match.group(2)
            mer_match = re.search(r"(a\.?m\.?|p\.?m\.?)", end_raw, re.IGNORECASE)
            fallback_mer = mer_match.group(1).lower().replace(".", "") if mer_match else None
            start_clock = _parse_clock_token(range_match.group(1), fallback_meridiem=fallback_mer)
            end_clock = _parse_clock_token(end_raw)
        else:
            single_match = _SINGLE_TIME_RE.search(block)
            if single_match:
                start_clock = _parse_clock_token(single_match.group(1))
        if not start_clock:
            continue

        segments = [seg.strip() for seg in block.split("|") if seg.strip()]
        title = None
        for seg in segments:
            if PUBLIC_SESSION_INCLUDE_RE.search(seg) and not _DATE_IN_TEXT_RE.fullmatch(seg):
                title = seg
                break
        if not title and segments:
            title = segments[0]
        if not is_public_session(title, block):
            continue

        location = normalize_estevan_facility(block)
        start_time = f"{date_iso}T{start_clock}"
        end_time = f"{date_iso}T{end_clock}" if end_clock else None
        key = (title.lower(), start_time, location.lower())
        if key in seen:
            continue
        seen.add(key)
        digest = hashlib.sha1(f"{title}|{start_time}|{location}".encode("utf-8")).hexdigest()[:12]
        events.append(
            {
                "title": title,
                "description": f"{title} public drop-in session at {location} in Estevan.",
                "start_time": start_time,
                "end_time": end_time,
                "location": location,
                "municipality": "Estevan",
                "province_code": "SK",
                "source_url": default_source_url,
                "external_uid": f"activenet-{digest}",
            }
        )
    return events


class EstevanActiveNetSource(FeedSource):
    """Collector for City of Estevan Pool & Rinks public schedules via ActiveNet."""

    def __init__(
        self,
        *,
        name="Estevan Pool & Rinks",
        source_id="estevan-pool-rinks-activenet",
        municipality="Estevan",
        feed_url=DEFAULT_ACTIVENET_URL,
        api_url=None,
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
            format="activenet",
            enabled=enabled,
        )
        self.API_URL = (api_url or "").strip() or None
        del kwargs

    @staticmethod
    def _default_date_window():
        now = datetime.now(timezone.utc)
        start = now.strftime("%Y-%m-%d")
        end = (now + timedelta(days=45)).strftime("%Y-%m-%d")
        return {
            "calendar_id": 1,
            "site_ids": [0],
            "activity_select_param": 2,
            "start_date": start,
            "end_date": end,
        }

    def collect(self, fetcher):
        """Fetch City of Estevan ActiveNet JSON or HTML schedule and keep strictly public sessions."""
        if not self.ENABLED or not self.FEED_URL:
            return []

        if self.API_URL:
            raw_json = fetcher.post_json(self.API_URL, self._default_date_window())
            events = parse_activenet_payload(raw_json, default_source_url=self.FEED_URL)
            if events:
                return events

        body = fetcher.fetch_text(self.FEED_URL)
        stripped = (body or "").lstrip()
        if stripped.startswith("{") or stripped.startswith("["):
            return parse_activenet_payload(stripped, default_source_url=self.FEED_URL)

        events = parse_activenet_html(body, default_source_url=self.FEED_URL)
        if events:
            return events

        derived_api = derive_activenet_api_url(self.FEED_URL)
        if derived_api:
            try:
                raw_json = fetcher.post_json(derived_api, self._default_date_window())
                return parse_activenet_payload(raw_json, default_source_url=self.FEED_URL)
            except BlockedDomainError:
                raise
            except Exception:
                return []
        return []
