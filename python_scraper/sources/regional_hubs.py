"""Pattern 2: Reusable regional aggregator hub adapter routing events to true municipalities & First Nations."""

from datetime import datetime
import hashlib
import html
from html.parser import HTMLParser
import json
import re
import urllib.parse

from python_scraper.fetcher import BlockedDomainError
from python_scraper.parsers import (
    clean_html_text,
    discover_html_feeds,
    extract_layered_html_events,
    parse_ics_events,
    parse_jsonld_events,
    parse_tribe_json_events,
)
from python_scraper.sources.municipal_feeds import FeedSource
from python_scraper.venues import normalize_venue_and_municipality, resolve_municipality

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
    r"\b(?:legion|church|parish|chapel|museum|hall|cent(?:re|er)|rink|arena|"
    r"auditorium|theat(?:re|er)|library|park|grounds|school|casino|club|campground|beach|lake)\b",
    re.IGNORECASE,
)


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


class _RegionalCardParser(HTMLParser):
    """Extract regional hub event cards preserving field role hints from semantic tags/classes."""

    def __init__(self, base_url):
        super().__init__()
        self.base_url = base_url
        self.cards = []
        self._stack = []

    @staticmethod
    def _classify_field(tag_lower, cls_lower):
        if any(k in cls_lower for k in ("municipality", "community", "town", "city")):
            return "municipality"
        if any(k in cls_lower for k in ("address", "street")):
            return "address"
        if any(k in cls_lower for k in ("location", "venue", "place", "facility")):
            return "location"
        if any(k in cls_lower for k in ("desc", "summary", "excerpt", "body")):
            return "description"
        if tag_lower in {"h1", "h2", "h3", "h4"} or "title" in cls_lower:
            return "title"
        return "text"

    def handle_starttag(self, tag, attrs):
        tag_lower = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        cls = attr_map.get("class", "").lower()
        is_card = tag_lower in {"article", "tr", "li"} or (
            tag_lower == "div"
            and any(k in cls for k in ("event", "listing", "card", "item", "row"))
        )
        if is_card:
            self._stack.append(
                {
                    "tag": tag_lower,
                    "segments": [],
                    "href": None,
                    "role_stack": [],
                    "cur_buf": [],
                }
            )
            return

        if not self._stack:
            return
        card = self._stack[-1]
        if tag_lower == "a" and not card["href"]:
            href = attr_map.get("href", "").strip()
            if href and not href.startswith(("#", "javascript:", "mailto:")):
                card["href"] = urllib.parse.urljoin(self.base_url, href)
        if tag_lower == "time" and attr_map.get("datetime"):
            card["segments"].append(("text", attr_map["datetime"]))

        role = self._classify_field(tag_lower, cls)
        card["role_stack"].append((tag_lower, role))
        if card["cur_buf"]:
            prev_text = re.sub(r"\s+", " ", html.unescape("".join(card["cur_buf"]))).strip()
            if prev_text:
                prev_role = card["role_stack"][-2][1] if len(card["role_stack"]) >= 2 else "text"
                card["segments"].append((prev_role, prev_text))
            card["cur_buf"] = []

    def handle_endtag(self, tag):
        tag_lower = tag.lower()
        if not self._stack:
            return
        card = self._stack[-1]
        if card["tag"] == tag_lower and not card["role_stack"]:
            tail = re.sub(r"\s+", " ", html.unescape("".join(card["cur_buf"]))).strip()
            if tail:
                card["segments"].append(("text", tail))
            self._stack.pop()
            if card["segments"]:
                self.cards.append(card)
            return

        if card["role_stack"] and card["role_stack"][-1][0] == tag_lower:
            _, role = card["role_stack"].pop()
            seg_text = re.sub(r"\s+", " ", html.unescape("".join(card["cur_buf"]))).strip()
            card["cur_buf"] = []
            if seg_text:
                card["segments"].append((role, seg_text))
        elif card["tag"] == tag_lower:
            tail = re.sub(r"\s+", " ", html.unescape("".join(card["cur_buf"]))).strip()
            if tail:
                card["segments"].append(("text", tail))
            self._stack.pop()
            if card["segments"]:
                self.cards.append(card)

    def handle_data(self, data):
        if self._stack:
            self._stack[-1]["cur_buf"].append(data)


def _parse_regional_html_cards(html_text, source_url):
    parser = _RegionalCardParser(source_url)
    parser.feed(html_text)
    parser.close()

    events = []
    seen = set()
    for card in parser.cards:
        full_text = " | ".join(text for _, text in card["segments"])
        date_match = _DATE_IN_TEXT_RE.search(full_text)
        if not date_match:
            continue
        date_iso = _parse_date_only(date_match.group(1))
        if not date_iso:
            continue

        start_clock = "00:00"
        end_clock = None
        range_match = _TIME_RANGE_RE.search(full_text)
        if range_match:
            end_raw = range_match.group(2)
            mer_match = re.search(r"(a\.?m\.?|p\.?m\.?)", end_raw, re.IGNORECASE)
            fallback_mer = mer_match.group(1).lower().replace(".", "") if mer_match else None
            parsed_start = _parse_clock_token(range_match.group(1), fallback_meridiem=fallback_mer)
            if parsed_start:
                start_clock = parsed_start
                end_clock = _parse_clock_token(end_raw)
        else:
            single_match = _SINGLE_TIME_RE.search(full_text)
            if single_match:
                parsed_start = _parse_clock_token(single_match.group(1))
                if parsed_start:
                    start_clock = parsed_start

        title = None
        location = None
        address = None
        municipality = None
        desc_parts = []

        for role, seg in card["segments"]:
            if (
                _DATE_IN_TEXT_RE.fullmatch(seg)
                or _TIME_RANGE_RE.fullmatch(seg)
                or _SINGLE_TIME_RE.fullmatch(seg)
                or re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?", seg)
            ):
                continue
            if role == "title" and not title:
                title = seg
            elif role == "municipality" and not municipality:
                municipality = seg
            elif role == "address" and not address:
                address = seg
            elif role == "location" and not location:
                location = seg
            elif role == "description":
                desc_parts.append(seg)
            elif not title and not _DATE_IN_TEXT_RE.search(seg):
                title = seg
            elif not location and _VENUE_HINT_RE.search(seg):
                location = seg
            elif not municipality and resolve_municipality(seg):
                municipality = seg
            elif seg != title:
                desc_parts.append(seg)

        if not title or len(title) < 3:
            continue

        start_time = f"{date_iso}T{start_clock}"
        end_time = f"{date_iso}T{end_clock}" if end_clock else None
        description = " — ".join(desc_parts) if desc_parts else None
        key = (title.lower(), start_time)
        if key in seen:
            continue
        seen.add(key)

        digest = hashlib.sha1(f"{title.lower()}|{start_time}|{(location or municipality or '').lower()}".encode("utf-8")).hexdigest()[:12]
        events.append(
            {
                "title": title,
                "description": description,
                "start_time": start_time,
                "end_time": end_time,
                "location": location,
                "address": address,
                "municipality": municipality,
                "province_code": "SK",
                "source_url": card["href"] or source_url,
                "external_uid": f"regional-hub-{digest}",
            }
        )
    return events


def parse_regional_hub_events(body, source_url, default_municipality=""):
    """Parse regional hub payloads (.ics/Tribe JSON/JSON-LD/HTML) and route every event cleanly."""
    if not body:
        return []

    url_path = (source_url or "").lower().split("?", 1)[0]
    stripped = body.lstrip()
    raw_events = []

    if url_path.endswith(".ics") or "BEGIN:VCALENDAR" in body:
        raw_events = parse_ics_events(body, default_source_url=source_url)
    elif stripped.startswith("{") or stripped.startswith("["):
        try:
            parsed = json.loads(stripped)
            if isinstance(parsed, dict) and isinstance(parsed.get("events"), list):
                raw_events = parse_tribe_json_events(stripped, default_source_url=source_url)
        except json.JSONDecodeError:
            raw_events = []
    else:
        layer1_and_cards = parse_jsonld_events(body, default_source_url=source_url)
        seen_jsonld = {
            ((ev.get("title") or "").strip().lower(), str(ev.get("start_time") or "")[:10])
            for ev in layer1_and_cards
        }
        for html_ev in _parse_regional_html_cards(body, source_url):
            key = ((html_ev.get("title") or "").strip().lower(), str(html_ev.get("start_time") or "")[:10])
            if key not in seen_jsonld:
                seen_jsonld.add(key)
                layer1_and_cards.append(html_ev)
        raw_events = extract_layered_html_events(
            body,
            source_url,
            layer1_events=layer1_and_cards,
            default_municipality=default_municipality,
        )

    routed = []
    for item in raw_events:
        orig_loc = item.get("location")
        orig_muni = item.get("municipality")
        clean_loc, resolved_muni = normalize_venue_and_municipality(
            location=orig_loc,
            municipality=orig_muni,
            address=item.get("address"),
            title=item.get("title"),
            description=item.get("description"),
            prefer_text_over_default=True,
        )
        if clean_loc:
            item["location"] = clean_loc
        item["municipality"] = resolved_muni or (default_municipality or None)
        meta = dict(item.get("source_meta") or {})
        meta.setdefault("hub_url", source_url)
        if orig_loc is not None:
            meta.setdefault("original_location", orig_loc)
        if orig_muni is not None:
            meta.setdefault("original_municipality", orig_muni)
        item["source_meta"] = meta
        routed.append(item)
    return routed


class RegionalHubSource(FeedSource):
    """Reusable adapter for multi-town regional aggregators (Tourism Estevan, Explore SE Sask, South East District)."""

    def __init__(
        self,
        *,
        name="Southeast Saskatchewan Regional Hub",
        source_id="se-sk-regional-hub",
        municipality="",
        feed_url="",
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
            format="regional_hub",
            enabled=enabled,
        )
        extra = extra_feed_urls if isinstance(extra_feed_urls, (list, tuple)) else []
        self.EXTRA_FEED_URLS = [str(u).strip() for u in extra if str(u or "").strip()]
        del kwargs

    def collect(self, fetcher):
        """Fetch regional hub pages/feeds and route each event to its true town or First Nation."""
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
                body = fetcher.fetch_text(target_url)
            except BlockedDomainError:
                raise
            except Exception as exc:
                failures.append((target_url, exc))
                continue

            events = parse_regional_hub_events(
                body,
                source_url=target_url,
                default_municipality=self.MUNICIPALITY,
            )
            seen_uids = {ev.get("external_uid") for ev in events if ev.get("external_uid")}
            if not (target_url.lower().split("?", 1)[0].endswith(".ics") or "BEGIN:VCALENDAR" in body):
                for sub_url in discover_html_feeds(body, target_url)[:2]:
                    try:
                        sub_body = fetcher.fetch_text(sub_url)
                    except BlockedDomainError:
                        raise
                    except Exception:
                        continue
                    for ev in parse_regional_hub_events(
                        sub_body,
                        source_url=sub_url,
                        default_municipality=self.MUNICIPALITY,
                    ):
                        uid = ev.get("external_uid")
                        if uid and uid in seen_uids:
                            continue
                        if uid:
                            seen_uids.add(uid)
                        events.append(ev)

            for item in events:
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
