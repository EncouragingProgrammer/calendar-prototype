"""Pattern 1: City of Estevan multi-route extractor (/events/, /news-room/, /ice-schedule/, /aquatic-schedule/, /fitness-schedule/)."""

from datetime import datetime
import hashlib
import html
from html.parser import HTMLParser
import re
import urllib.parse

from python_scraper.fetcher import BlockedDomainError
from python_scraper.parsers import (
    clean_html_text,
    discover_html_feeds,
    parse_ics_events,
    parse_jsonld_events,
)
from python_scraper.sources.estevan_activenet import PRIVATE_OR_MAINTENANCE_EXCLUDE_RE
from python_scraper.sources.municipal_feeds import FeedSource
from python_scraper.venues import normalize_venue_and_municipality

DEFAULT_ESTEVAN_CA_URL = "https://estevan.ca"
DEFAULT_ESTEVAN_ROUTES = (
    "/events/",
    "/news-room/",
    "/ice-schedule/",
    "/aquatic-schedule/",
    "/fitness-schedule/",
)

PUBLIC_DROPIN_SESSION_RE = re.compile(
    r"(?<![a-z0-9])(?:"
    r"public\s+swim|lane\s+swim|family\s+swim|family\s+public\s+swim|"
    r"parent\s*(?:&|and)\s*tot(?:\s+(?:swim|skate))?|tot\s+swim|kids\s+swim|"
    r"aquafit|aqua\s*fit|water\s+aerobics|senior\s+swim|adult\s+swim|youth\s+swim|"
    r"toonie\s+swim|loonie\s+swim|free\s+swim|open\s+swim|drop-in\s+swim|holiday\s+swim|"
    r"public\s+skating|public\s+skate|family\s+skate|family\s+public\s+skate|"
    r"shinny|stick\s*(?:&|and)\s*puck|holiday\s+skate|free\s+skate|open\s+skate|"
    r"toonie\s+skate|loonie\s+skate|drop-in\s+skate|drop-in\s+hockey|"
    r"drop-in\s+fitness|group\s+fitness|fitness\s+class|fitness\s+drop-in|"
    r"spin\s+class|indoor\s+spin|yoga|zumba|pilates"
    r")(?![a-z0-9])",
    re.IGNORECASE,
)

NON_EVENT_POLICY_RE = re.compile(
    r"(?<![a-z0-9])(?:"
    r"rental\s+rates?|facility\s+rental\s+rates?|admission\s+polic(?:y|ies)|"
    r"admissions?\s+rates?|membership\s+fees?|fee\s+schedule|user\s+fees?|"
    r"code\s+of\s+conduct|rules\s*(?:&|and)\s*regulations|pool\s+rules|"
    r"arena\s+rules|hours\s+of\s+operation|privacy\s+policy|terms\s+of\s+use|"
    r"tender\s+notice|request\s+for\s+proposals?|rfp|job\s+posting|"
    r"employment\s+opportunity|policy\s+manual"
    r")(?![a-z0-9])",
    re.IGNORECASE,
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
_VENUE_HINT_RE = re.compile(
    r"\b(?:affinity\s+place|power\s+dodge|aquatic\s+cent(?:re|er)|leisure\s+cent(?:re|er)|"
    r"city\s+hall|council\s+chambers|souris\s+valley|orpheum|legion|library|arena|pool|rink|hall)\b",
    re.IGNORECASE,
)


def is_non_event_policy_text(title, description=""):
    """Return True when text represents a private booking, closure, or non-event policy/rate page."""
    combined = " ".join(
        part for part in (clean_html_text(title), clean_html_text(description)) if part
    )
    if not combined:
        return True
    if PRIVATE_OR_MAINTENANCE_EXCLUDE_RE.search(combined):
        return True
    return bool(NON_EVENT_POLICY_RE.search(combined))


def _route_kind(route_url):
    lowered = (route_url or "").lower()
    if "aquatic" in lowered or "pool" in lowered:
        return "aquatics"
    if "ice" in lowered or "arena" in lowered or "rink" in lowered or "skating" in lowered:
        return "ice"
    if "fitness" in lowered:
        return "fitness"
    if "news" in lowered:
        return "news"
    return "events"


def is_public_dropin_or_civic_event(title, description="", route_url=""):
    """Validate drop-ins on schedule routes and dated public/council events on events/news routes."""
    cleaned_title = clean_html_text(title) or ""
    if len(cleaned_title) < 3:
        return False
    if is_non_event_policy_text(cleaned_title, description):
        return False

    kind = _route_kind(route_url)
    combined = f"{cleaned_title} {clean_html_text(description) or ''}"
    if kind in {"aquatics", "ice", "fitness"}:
        return bool(PUBLIC_DROPIN_SESSION_RE.search(combined))
    return True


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
    return None


class _EstevanRouteParser(HTMLParser):
    def __init__(self, base_url):
        super().__init__()
        self.base_url = base_url
        self.blocks = []
        self._stack = []

    def handle_starttag(self, tag, attrs):
        tag_lower = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        cls = attr_map.get("class", "").lower()
        is_block = tag_lower in {"article", "tr", "li"} or (
            tag_lower == "div"
            and any(k in cls for k in ("event", "schedule", "session", "news", "post", "card", "row"))
        )
        if is_block:
            self._stack.append({"tag": tag_lower, "parts": [], "href": None})
        if self._stack:
            if tag_lower == "a" and not self._stack[-1]["href"]:
                href = attr_map.get("href", "").strip()
                if href and not href.startswith(("#", "javascript:", "mailto:")):
                    self._stack[-1]["href"] = urllib.parse.urljoin(self.base_url, href)
            if tag_lower == "time" and attr_map.get("datetime"):
                self._stack[-1]["parts"].append(f" | {attr_map['datetime']} | ")
            elif tag_lower in {"td", "th", "span", "p", "h2", "h3", "h4", "strong", "div"}:
                self._stack[-1]["parts"].append(" | ")

    def handle_endtag(self, tag):
        tag_lower = tag.lower()
        if self._stack and self._stack[-1]["tag"] == tag_lower:
            frame = self._stack.pop()
            text = re.sub(r"\s+", " ", html.unescape("".join(frame["parts"]))).strip(" |")
            if text:
                self.blocks.append((text, frame["href"]))

    def handle_data(self, data):
        for frame in self._stack:
            frame["parts"].append(data)


def parse_estevan_route_html(html_text, route_url, route_kind=None):
    """Parse one City of Estevan HTML route into raw event dicts filtered by route kind."""
    if not html_text:
        return []

    kind = route_kind or _route_kind(route_url)
    default_venue = None
    if kind == "aquatics":
        default_venue = "Access Communications Aquatic Centre"
    elif kind == "fitness":
        default_venue = "Estevan Leisure Centre"

    jsonld = parse_jsonld_events(html_text, default_source_url=route_url)
    if jsonld:
        kept = []
        for item in jsonld:
            if not is_public_dropin_or_civic_event(item.get("title"), item.get("description") or "", route_url):
                continue
            loc, muni = normalize_venue_and_municipality(
                location=item.get("location") or default_venue,
                municipality=item.get("municipality") or "Estevan",
                address=item.get("address"),
                title=item.get("title"),
                description=item.get("description"),
            )
            item["location"] = loc
            item["municipality"] = muni or "Estevan"
            item["source_meta"] = {"route": route_url, "route_kind": kind}
            kept.append(item)
        if kept:
            return kept

    parser = _EstevanRouteParser(route_url)
    parser.feed(html_text)
    parser.close()

    events = []
    seen = set()
    for block_text, href in parser.blocks:
        date_match = _DATE_IN_TEXT_RE.search(block_text)
        if not date_match:
            continue
        date_iso = _parse_date_only(date_match.group(1))
        if not date_iso:
            continue

        start_clock = "00:00"
        end_clock = None
        range_match = _TIME_RANGE_RE.search(block_text)
        if range_match:
            end_raw = range_match.group(2)
            mer_match = re.search(r"(a\.?m\.?|p\.?m\.?)", end_raw, re.IGNORECASE)
            fallback_mer = mer_match.group(1).lower().replace(".", "") if mer_match else None
            parsed_start = _parse_clock_token(range_match.group(1), fallback_meridiem=fallback_mer)
            if parsed_start:
                start_clock = parsed_start
                end_clock = _parse_clock_token(end_raw)
        else:
            single_match = _SINGLE_TIME_RE.search(block_text)
            if single_match:
                parsed_start = _parse_clock_token(single_match.group(1))
                if parsed_start:
                    start_clock = parsed_start

        segments = [re.sub(r"\s+", " ", seg).strip() for seg in block_text.split("|") if seg.strip()]
        title = None
        location = None
        desc_parts = []
        for seg in segments:
            if (
                _DATE_IN_TEXT_RE.fullmatch(seg)
                or _TIME_RANGE_RE.fullmatch(seg)
                or _SINGLE_TIME_RE.fullmatch(seg)
                or re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?", seg)
            ):
                continue
            if title is None and not _DATE_IN_TEXT_RE.search(seg):
                title = seg
            elif location is None and _VENUE_HINT_RE.search(seg):
                location = seg
            elif seg != title:
                desc_parts.append(seg)

        if not title and segments:
            candidate = _DATE_IN_TEXT_RE.sub("", segments[0])
            candidate = _TIME_RANGE_RE.sub("", candidate)
            title = clean_html_text(candidate)

        description = " — ".join(desc_parts) if desc_parts else None
        if not is_public_dropin_or_civic_event(title, description or block_text, route_url):
            continue

        clean_loc, resolved_muni = normalize_venue_and_municipality(
            location=location or default_venue,
            municipality="Estevan",
            title=title,
            description=description or block_text,
        )
        start_time = f"{date_iso}T{start_clock}"
        end_time = f"{date_iso}T{end_clock}" if end_clock else None
        key = (title.lower(), start_time, (clean_loc or "").lower())
        if key in seen:
            continue
        seen.add(key)

        digest = hashlib.sha1(f"{title.lower()}|{start_time}|{clean_loc or ''}".encode("utf-8")).hexdigest()[:12]
        events.append(
            {
                "title": title,
                "description": description or f"{title} ({kind}) in Estevan.",
                "start_time": start_time,
                "end_time": end_time,
                "location": clean_loc,
                "municipality": resolved_muni or "Estevan",
                "province_code": "SK",
                "source_url": href or route_url,
                "external_uid": f"estevan-ca-{kind}-{digest}",
                "source_meta": {
                    "route": route_url,
                    "route_kind": kind,
                },
            }
        )
    return events


class EstevanMunicipalSource(FeedSource):
    """Multi-route City of Estevan collector across events, news-room, and drop-in schedules."""

    def __init__(
        self,
        *,
        name="City of Estevan Multi-Route Events & Schedules",
        source_id="estevan-ca-multi",
        municipality="Estevan",
        feed_url=DEFAULT_ESTEVAN_CA_URL,
        routes=None,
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
            format="estevan_ca",
            enabled=enabled,
        )
        if isinstance(routes, (list, tuple)) and routes:
            self.ROUTES = tuple(str(r).strip() for r in routes if str(r or "").strip())
        else:
            self.ROUTES = DEFAULT_ESTEVAN_ROUTES
        del kwargs

    def resolve_route_urls(self):
        parsed = urllib.parse.urlparse(self.FEED_URL or "")
        origin = f"{parsed.scheme}://{parsed.netloc}" if parsed.scheme and parsed.netloc else ""
        path = (parsed.path or "").strip()
        if path and path not in {"/", "/events", "/events/"} and self.ROUTES == DEFAULT_ESTEVAN_ROUTES:
            return [self.FEED_URL]
        resolved = []
        for route in self.ROUTES:
            if route.startswith(("http://", "https://")):
                target = route
            elif origin:
                target = urllib.parse.urljoin(origin + "/", route.lstrip("/"))
            else:
                target = urllib.parse.urljoin(self.FEED_URL.rstrip("/") + "/", route.lstrip("/"))
            if target not in resolved:
                resolved.append(target)
        return resolved

    def collect(self, fetcher):
        """Crawl configured City of Estevan routes with per-route error isolation."""
        if not self.ENABLED or not self.FEED_URL:
            return []

        route_urls = self.resolve_route_urls()
        collected = []
        seen = set()
        failures = []

        for route_url in route_urls:
            try:
                body = fetcher.fetch_text(route_url)
            except BlockedDomainError:
                raise
            except Exception as exc:
                failures.append((route_url, exc))
                continue

            if "BEGIN:VCALENDAR" in body:
                route_events = parse_ics_events(body, default_source_url=route_url)
            else:
                route_events = parse_estevan_route_html(body, route_url=route_url)
                for ics_url in discover_html_feeds(body, route_url)[:2]:
                    try:
                        ics_body = fetcher.fetch_text(ics_url)
                    except BlockedDomainError:
                        raise
                    except Exception:
                        continue
                    if "BEGIN:VCALENDAR" in ics_body:
                        route_events.extend(parse_ics_events(ics_body, default_source_url=ics_url))

            for item in route_events:
                if not is_public_dropin_or_civic_event(
                    item.get("title"), item.get("description") or "", route_url
                ):
                    continue
                loc, muni = normalize_venue_and_municipality(
                    location=item.get("location"),
                    municipality=item.get("municipality") or self.MUNICIPALITY,
                    address=item.get("address"),
                    title=item.get("title"),
                    description=item.get("description"),
                )
                item["location"] = loc
                item["municipality"] = muni or self.MUNICIPALITY or "Estevan"
                key = (
                    (item.get("title") or "").strip().lower(),
                    (item.get("start_time") or "").strip(),
                    (item.get("location") or "").strip().lower(),
                )
                if key in seen:
                    continue
                seen.add(key)
                collected.append(item)

        if not collected and len(failures) == len(route_urls):
            raise failures[0][1]
        return collected
