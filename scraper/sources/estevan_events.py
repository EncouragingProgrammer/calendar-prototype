"""Local-test adapter for the Estevan Events iCalendar subscription feed."""

import threading
import time
from datetime import date, datetime, time as datetime_time, timedelta, timezone

import requests
from icalendar import Calendar
from dateutil.rrule import rrulestr

NAME = "Estevan Events"
URL = "https://estevanevents.ca/calendar.ics"
HEADERS = {
    "Accept": "text/calendar",
    "User-Agent": "DiscoverEstevanCalendar/0.1 (local community-calendar test)",
}
MAX_FEED_BYTES = 2_000_000
CRAWL_DELAY_SECONDS = 10
RECURRENCE_HORIZON_DAYS = 366
MAX_RECURRENCES_PER_SERIES = 500

_LAST_FETCH = None
_FETCH_LOCK = threading.Lock()


def _wait_for_crawl_delay():
    """Keep requests at least ten seconds apart, as the site's robots.txt requests."""

    global _LAST_FETCH
    with _FETCH_LOCK:
        now = time.monotonic()
        if _LAST_FETCH is not None:
            time.sleep(max(0, CRAWL_DELAY_SECONDS - (now - _LAST_FETCH)))
        _LAST_FETCH = time.monotonic()


def _format_ical_datetime(component, property_name):
    """Format an iCalendar date or datetime as the backend's ISO timestamp."""

    value = component.get(property_name)
    if value is None:
        return None

    value = value.dt
    if isinstance(value, datetime):
        return value.isoformat(timespec="seconds")
    if isinstance(value, date):
        return value.isoformat()
    raise ValueError(f"{property_name} must be an iCalendar date or datetime")


def _format_category(component):
    categories = component.get("CATEGORIES")
    values = categories.cats if categories is not None else []
    return ", ".join(str(value) for value in values) or "Other"


def _event_for_occurrence(component, start, duration=None):
    """Create one normalized event from a recurring or single VEVENT."""

    all_day = isinstance(component.get("DTSTART").dt, date) and not isinstance(
        component.get("DTSTART").dt, datetime
    )
    event_start = start.date() if all_day and isinstance(start, datetime) else start
    event = {
        "title": str(component.get("SUMMARY", "")).strip(),
        "description": str(component.get("DESCRIPTION", "")).strip(),
        "start_time": event_start.isoformat(timespec="seconds")
        if isinstance(event_start, datetime)
        else event_start.isoformat(),
        "location": str(component.get("LOCATION", "")).strip(),
        "category": _format_category(component),
        "source_url": str(component.get("URL", URL)),
    }

    end = component.get("DTEND")
    if end is not None:
        original_start = component.get("DTSTART").dt
        original_end = end.dt
        if isinstance(original_start, date) and not isinstance(original_start, datetime):
            original_start = datetime.combine(original_start, datetime_time.min)
            original_end = datetime.combine(original_end, datetime_time.min)
        end_value = start + (duration or (original_end - original_start))
        if all_day:
            end_value = end_value.date()
        event["end_time"] = (
            end_value.isoformat(timespec="seconds")
            if isinstance(end_value, datetime)
            else end_value.isoformat()
        )
    else:
        event["end_time"] = None
    return event


def _recurrence_datetime(value):
    if isinstance(value, datetime):
        return value
    return datetime.combine(value, datetime_time.min)


def _recurrence_key(value):
    return _recurrence_datetime(value).isoformat()


def _component_exclusions(component):
    excluded = set()
    property_values = component.get("EXDATE", [])
    if not isinstance(property_values, (list, tuple)):
        property_values = [property_values]
    for property_value in property_values:
        values = getattr(property_value, "dts", ())
        excluded.update(_recurrence_key(item.dt) for item in values)
    return excluded


def parse_calendar(content, now=None, recurrence_horizon_days=RECURRENCE_HORIZON_DAYS):
    """Convert iCalendar entries, expanding recurring series over a bounded horizon."""

    calendar = Calendar.from_ical(content)
    events = []
    components = calendar.walk("VEVENT")
    overrides = {}
    cancelled = {}
    for component in components:
        recurrence_id = component.get("RECURRENCE-ID")
        if recurrence_id is None:
            continue
        uid = str(component.get("UID", ""))
        cancelled.setdefault(uid, set()).add(_recurrence_key(recurrence_id.dt))
        if str(component.get("STATUS", "")).upper() != "CANCELLED":
            overrides.setdefault(uid, []).append(component)

    now = now or datetime.now(timezone.utc)
    horizon = timedelta(days=recurrence_horizon_days)
    for component in components:
        if component.get("RECURRENCE-ID") is not None:
            continue
        if str(component.get("STATUS", "")).upper() == "CANCELLED":
            continue

        start_value = component.get("DTSTART")
        if start_value is None:
            continue
        original_start = start_value.dt
        rule_value = component.get("RRULE")
        if rule_value is None:
            events.append(_event_for_occurrence(component, original_start))
            continue

        start_datetime = _recurrence_datetime(original_start)
        if now.tzinfo is not None and start_datetime.tzinfo is not None:
            window_start = now.astimezone(start_datetime.tzinfo)
        elif now.tzinfo is not None:
            window_start = now.replace(tzinfo=None)
        else:
            window_start = now
        window_end = window_start + horizon

        rule = rrulestr(rule_value.to_ical().decode("utf-8"), dtstart=start_datetime)
        occurrences = rule.between(window_start, window_end, inc=True)
        excluded = _component_exclusions(component) | cancelled.get(
            str(component.get("UID", "")), set()
        )

        original_end = component.get("DTEND")
        duration = None
        if original_end is not None:
            end_value = original_end.dt
            duration = _recurrence_datetime(end_value) - start_datetime

        for occurrence in occurrences[:MAX_RECURRENCES_PER_SERIES]:
            if _recurrence_key(occurrence) in excluded:
                continue
            events.append(_event_for_occurrence(component, occurrence, duration))

    for uid_overrides in overrides.values():
        for component in uid_overrides:
            start_value = component.get("DTSTART")
            if start_value is not None:
                events.append(_event_for_occurrence(component, start_value.dt))
    return events


def scrape():
    """Fetch the public subscription feed once and parse its events."""

    _wait_for_crawl_delay()
    response = requests.get(URL, headers=HEADERS, timeout=20)
    response.raise_for_status()
    if len(response.content) > MAX_FEED_BYTES:
        raise ValueError("Estevan Events calendar feed exceeded the 2 MB safety limit")
    return parse_calendar(response.content)
