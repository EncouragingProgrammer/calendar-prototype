"""Structured Schema.org Event JSON-LD and RFC 5545 .ics parsers (stdlib only)."""

from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser
import json
import re

REGINA_TZ = timezone(timedelta(hours=-6), name="America/Regina")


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


def _iter_event_nodes(payload):
    if isinstance(payload, list):
        for item in payload:
            yield from _iter_event_nodes(item)
        return
    if not isinstance(payload, dict):
        return
    if "@graph" in payload:
        yield from _iter_event_nodes(payload["@graph"])
    node_type = payload.get("@type")
    types = node_type if isinstance(node_type, list) else [node_type]
    if any(isinstance(t, str) and "Event" in t for t in types):
        yield payload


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
        return {"location": loc, "address": None, "municipality": None, "virtual_url": None}
    if not isinstance(loc, dict):
        return {"location": None, "address": None, "municipality": None, "virtual_url": None}

    loc_type = str(loc.get("@type") or "")
    if "VirtualLocation" in loc_type:
        return {
            "location": loc.get("name") or "Online",
            "address": None,
            "municipality": None,
            "virtual_url": loc.get("url"),
        }

    addr = loc.get("address")
    if isinstance(addr, dict):
        street = addr.get("streetAddress")
        city = addr.get("addressLocality")
        region = addr.get("addressRegion")
        postal = addr.get("postalCode")
        parts = [p for p in (street, city, region, postal) if p]
        return {
            "location": loc.get("name"),
            "address": ", ".join(parts) if parts else None,
            "municipality": city,
            "virtual_url": None,
        }
    return {
        "location": loc.get("name"),
        "address": addr if isinstance(addr, str) else None,
        "municipality": None,
        "virtual_url": None,
    }


def parse_jsonld_events(html_text, default_source_url):
    """Extract Schema.org Event objects from <script type='application/ld+json'> tags."""
    parser = _JsonLdScriptParser()
    parser.feed(html_text)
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
            events.append(
                {
                    "title": node.get("name"),
                    "description": node.get("description"),
                    "start_time": node.get("startDate"),
                    "end_time": node.get("endDate"),
                    "location": loc_info["location"],
                    "address": loc_info["address"],
                    "municipality": loc_info["municipality"],
                    "attendance_mode": attendance_mode,
                    "virtual_url": loc_info["virtual_url"],
                    "event_status": _map_schema_status(node.get("eventStatus")),
                    "source_url": node.get("url") or default_source_url,
                    "external_uid": node.get("identifier") or node.get("@id") or node.get("url"),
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
                events.append(
                    {
                        "title": current.get("SUMMARY"),
                        "description": current.get("DESCRIPTION"),
                        "start_time": current.get("DTSTART"),
                        "end_time": current.get("DTEND"),
                        "location": current.get("LOCATION"),
                        "category": current.get("CATEGORIES"),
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
            current[prop] = _unescape_ics_text(value).split(",")[0].strip()
        elif prop in {"SUMMARY", "DESCRIPTION", "LOCATION"}:
            current[prop] = _unescape_ics_text(value).strip()
        elif prop in {"UID", "URL", "STATUS", "RRULE"}:
            current[prop] = value.strip()

    return events
