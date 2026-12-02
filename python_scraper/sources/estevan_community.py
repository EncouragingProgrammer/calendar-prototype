"""Legions, churches, museums, and surrounding Southeast SK community collector."""

from datetime import datetime
import hashlib
import html
from html.parser import HTMLParser
import json
import re

from python_scraper.fetcher import BlockedDomainError
from python_scraper.parsers import (
    clean_html_text,
    discover_html_feeds,
    extract_municipality,
    parse_ics_events,
    parse_jsonld_events,
    parse_tribe_json_events,
)
from python_scraper.sources.municipal_feeds import FeedSource

DEFAULT_COMMUNITY_URL = "https://tourismestevan.ca/events/"

_SURROUNDING_VILLAGE_ALIASES = (
    ("Macoun", ("village of macoun", "macoun")),
    ("Bienfait", ("town of bienfait", "bienfait")),
    ("Benson", ("rm of benson", "benson")),
    ("Lampman", ("town of lampman", "lampman")),
    ("Midale", ("town of midale", "midale")),
)

_CANONICAL_VENUE_RULES = (
    (
        re.compile(
            r"\b(?:royal\s+canadian\s+legion\s*(?:br\.?|branch|#)\s*60|estevan\s+legion(?:\s*br\.?\s*60)?|legion\s*(?:br\.?|branch|#)\s*60)\b",
            re.IGNORECASE,
        ),
        "Royal Canadian Legion Br. 60",
        "Estevan",
    ),
    (
        re.compile(
            r"\b(?:royal\s+canadian\s+legion\s*(?:br\.?|branch|#)\s*169|bienfait\s+legion(?:\s*br\.?\s*169)?)\b",
            re.IGNORECASE,
        ),
        "Bienfait Legion",
        "Bienfait",
    ),
    (
        re.compile(r"\bsouris\s+valley\s+museum\b", re.IGNORECASE),
        "Souris Valley Museum",
        "Estevan",
    ),
    (
        re.compile(r"\bestevan\s+art\s+gallery\s*(?:&|and)?\s*museum\b", re.IGNORECASE),
        "Estevan Art Gallery & Museum",
        "Estevan",
    ),
    (
        re.compile(r"\bst\.?\s*paul'?s\s+united\s+church\b", re.IGNORECASE),
        "St. Paul's United Church",
        None,
    ),
    (
        re.compile(r"\btrinity\s+lutheran\s+church\b", re.IGNORECASE),
        "Trinity Lutheran Church",
        "Estevan",
    ),
    (
        re.compile(r"\bst\.?\s*john\s+the\s+baptist\b", re.IGNORECASE),
        "St. John the Baptist Roman Catholic Church",
        "Estevan",
    ),
    (
        re.compile(r"\bestevan\s+alliance\s+church\b", re.IGNORECASE),
        "Estevan Alliance Church",
        "Estevan",
    ),
    (
        re.compile(r"\bst\.?\s*giles\s+anglican\b", re.IGNORECASE),
        "St. Giles Anglican Church",
        "Estevan",
    ),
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
_VENUE_SEGMENT_RE = re.compile(
    r"\b(?:legion|church|parish|chapel|museum|hall|centre|center|rink|auditorium|school|park)\b",
    re.IGNORECASE,
)


def normalize_community_venue(
    location=None,
    title=None,
    description=None,
    municipality=None,
    address=None,
):
    """Normalize Estevan & surrounding Legions, churches, museums, and village venues."""
    raw_location = clean_html_text(location)
    combined_venue = " ".join(
        part for part in (raw_location, clean_html_text(title), clean_html_text(address)) if part
    )
    resolved_location = raw_location
    rule_municipality = None

    for pattern, canonical_name, forced_muni in _CANONICAL_VENUE_RULES:
        if pattern.search(combined_venue):
            resolved_location = canonical_name
            rule_municipality = forced_muni
            break

    # Resolve municipality in priority order: explicit municipality, location/address, surrounding town cues, venue default.
    resolved_muni = extract_municipality(municipality, resolved_location, address)
    if not resolved_muni:
        full_text = " ".join(
            part
            for part in (
                resolved_location,
                clean_html_text(address),
                clean_html_text(title),
                clean_html_text(description),
            )
            if part
        ).lower()
        for canonical, aliases in _SURROUNDING_VILLAGE_ALIASES:
            if any(re.search(rf"\b{re.escape(alias)}\b", full_text) for alias in aliases):
                resolved_muni = canonical
                break
        if not resolved_muni:
            resolved_muni = extract_municipality(None, clean_html_text(title), clean_html_text(description))

    if not resolved_muni and rule_municipality:
        resolved_muni = rule_municipality
    elif rule_municipality == "Bienfait" and (not municipality or resolved_muni == "Estevan"):
        resolved_muni = "Bienfait"

    if not resolved_muni and resolved_location and re.search(r"\bchurch\b", resolved_location, re.IGNORECASE):
        if "estevan" in (clean_html_text(title) or "").lower() or "estevan" in (clean_html_text(description) or "").lower():
            resolved_muni = "Estevan"

    return resolved_location, resolved_muni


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


class _CommunityBlockParser(HTMLParser):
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
            and any(k in cls for k in ("event", "community", "calendar", "card", "listing", "row"))
        )
        if is_block:
            self._stack.append([tag_lower, []])
        if self._stack and tag_lower in {"td", "th", "span", "p", "h2", "h3", "h4", "strong", "time", "div"}:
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


def parse_community_html_events(html_text, default_source_url=DEFAULT_COMMUNITY_URL):
    """Extract community events from JSON-LD or structured HTML event cards/lists."""
    if not html_text:
        return []

    jsonld = parse_jsonld_events(html_text, default_source_url=default_source_url)
    if jsonld:
        return jsonld

    parser = _CommunityBlockParser()
    parser.feed(html_text)
    parser.close()

    events = []
    seen = set()
    for block in parser.blocks:
        date_match = _DATE_IN_TEXT_RE.search(block)
        if not date_match:
            continue
        date_iso = _parse_date_only(date_match.group(1))
        if not date_iso:
            continue

        start_clock = "00:00"
        end_clock = None
        range_match = _TIME_RANGE_RE.search(block)
        if range_match:
            end_raw = range_match.group(2)
            mer_match = re.search(r"(a\.?m\.?|p\.?m\.?)", end_raw, re.IGNORECASE)
            fallback_mer = mer_match.group(1).lower().replace(".", "") if mer_match else None
            parsed_start = _parse_clock_token(range_match.group(1), fallback_meridiem=fallback_mer)
            if parsed_start:
                start_clock = parsed_start
                end_clock = _parse_clock_token(end_raw)
        else:
            single_match = _SINGLE_TIME_RE.search(block)
            if single_match:
                parsed_start = _parse_clock_token(single_match.group(1))
                if parsed_start:
                    start_clock = parsed_start

        segments = [re.sub(r"\s+", " ", seg).strip() for seg in block.split("|") if seg.strip()]
        title = None
        location = None
        desc_parts = []
        for seg in segments:
            if _DATE_IN_TEXT_RE.fullmatch(seg) or _TIME_RANGE_RE.fullmatch(seg) or _SINGLE_TIME_RE.fullmatch(seg):
                continue
            if title is None and not _DATE_IN_TEXT_RE.search(seg):
                title = seg
            elif location is None and _VENUE_SEGMENT_RE.search(seg):
                location = seg
            elif seg != title:
                desc_parts.append(seg)

        if not title and segments:
            candidate = _DATE_IN_TEXT_RE.sub("", segments[0])
            candidate = _TIME_RANGE_RE.sub("", candidate)
            title = clean_html_text(candidate)
        if not title or len(title) < 3:
            continue

        start_time = f"{date_iso}T{start_clock}"
        end_time = f"{date_iso}T{end_clock}" if end_clock else None
        resolved_loc, resolved_muni = normalize_community_venue(
            location=location,
            title=title,
            description=" ".join(desc_parts),
        )
        key = (title.lower(), start_time, (resolved_loc or resolved_muni or "").lower())
        if key in seen:
            continue
        seen.add(key)

        digest = hashlib.sha1(f"{title.lower()}|{start_time}|{resolved_loc or ''}".encode("utf-8")).hexdigest()[:12]
        events.append(
            {
                "title": title,
                "description": " — ".join(desc_parts) if desc_parts else None,
                "start_time": start_time,
                "end_time": end_time,
                "location": resolved_loc,
                "municipality": resolved_muni,
                "province_code": "SK",
                "source_url": default_source_url,
                "external_uid": f"community-{digest}",
            }
        )
    return events


class EstevanCommunitySource(FeedSource):
    """Collector for Estevan Legions, churches, museums, and surrounding villages via permitted feeds."""

    def __init__(
        self,
        *,
        name="Estevan/Regional Legions & Community",
        source_id="estevan-regional-community",
        municipality="Estevan",
        feed_url=DEFAULT_COMMUNITY_URL,
        extra_feed_urls=None,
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
            format="community_regional",
            enabled=enabled,
        )
        extra = extra_feed_urls if isinstance(extra_feed_urls, (list, tuple)) else []
        self.EXTRA_FEED_URLS = [str(u).strip() for u in extra if str(u or "").strip()]
        del kwargs

    def _collect_single_url(self, target_url, fetcher):
        body = fetcher.fetch_text(target_url)
        url_path = target_url.lower().split("?", 1)[0]
        if url_path.endswith(".ics") or "BEGIN:VCALENDAR" in body:
            return parse_ics_events(body, default_source_url=target_url)

        stripped = (body or "").lstrip()
        if stripped.startswith("{") or stripped.startswith("["):
            try:
                parsed = json.loads(stripped)
                if isinstance(parsed, dict) and isinstance(parsed.get("events"), list):
                    return parse_tribe_json_events(stripped, default_source_url=target_url)
            except json.JSONDecodeError:
                pass

        events = parse_community_html_events(body, default_source_url=target_url)
        discovered_feeds = discover_html_feeds(body, target_url)
        seen_uids = {ev.get("external_uid") for ev in events if ev.get("external_uid")}
        for sub_url in discovered_feeds[:3]:
            try:
                sub_body = fetcher.fetch_text(sub_url)
            except BlockedDomainError:
                raise
            except Exception:
                continue
            if "BEGIN:VCALENDAR" in sub_body:
                for ev in parse_ics_events(sub_body, default_source_url=sub_url):
                    uid = ev.get("external_uid")
                    if uid and uid in seen_uids:
                        continue
                    if uid:
                        seen_uids.add(uid)
                    events.append(ev)
        return events

    def collect(self, fetcher):
        """Fetch permitted regional feeds, normalize venues/villages, and preserve policy denylist."""
        if not self.ENABLED:
            return []

        urls = []
        if self.FEED_URL:
            urls.append(self.FEED_URL)
        for url in self.EXTRA_FEED_URLS:
            if url not in urls:
                urls.append(url)
        if not urls:
            return []

        collected = []
        seen = set()
        failures = []

        for target_url in urls:
            try:
                raw_events = self._collect_single_url(target_url, fetcher)
            except BlockedDomainError:
                raise
            except Exception as exc:
                failures.append((target_url, exc))
                continue

            for item in raw_events:
                loc, muni = normalize_community_venue(
                    location=item.get("location"),
                    title=item.get("title"),
                    description=item.get("description"),
                    municipality=item.get("municipality"),
                    address=item.get("address"),
                )
                if loc:
                    item["location"] = loc
                if muni:
                    item["municipality"] = muni
                elif self.MUNICIPALITY and not item.get("municipality"):
                    item["municipality"] = self.MUNICIPALITY

                dedup_key = (
                    (item.get("title") or "").strip().lower(),
                    (item.get("start_time") or "").strip(),
                    (item.get("municipality") or item.get("location") or "").strip().lower(),
                )
                if dedup_key in seen:
                    continue
                seen.add(dedup_key)
                collected.append(item)

        if not collected and len(failures) == len(urls):
            raise failures[0][1]
        return collected
