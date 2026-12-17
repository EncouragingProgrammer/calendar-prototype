"""Conservative date and event extraction from OCR or embedded flyer text."""

import re
from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo

LOCAL_TIMEZONE = ZoneInfo("America/Regina")
MONTHS = (
    "January|February|March|April|May|June|July|August|September|October|"
    "November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec"
)
DATE_RE = re.compile(
    rf"\b(?P<month>{MONTHS})\.?\s+(?P<day>\d{{1,2}})(?:st|nd|rd|th)?"
    r"(?:,?\s+(?P<year>20\d{2}))?\b",
    re.IGNORECASE,
)
ISO_DATE_RE = re.compile(r"\b(?P<year>20\d{2})-(?P<month>\d{1,2})-(?P<day>\d{1,2})\b")
NUMERIC_DATE_RE = re.compile(
    r"\b(?P<month>\d{1,2})/(?P<day>\d{1,2})(?:/(?P<year>20\d{2}))?\b"
)
TIME_RE = re.compile(
    r"\b(?P<hour>1[0-2]|0?[1-9])(?::(?P<minute>[0-5]\d))?\s*"
    r"(?P<period>a\.?m\.?|p\.?m\.?)\b",
    re.IGNORECASE,
)
TIME_RANGE_RE = re.compile(
    r"(?P<start>1[0-2]|0?[1-9])(?::(?P<start_min>[0-5]\d))?\s*"
    r"(?P<start_period>a\.?m\.?|p\.?m\.?)\s*(?:-|–|—|to)\s*"
    r"(?P<end>1[0-2]|0?[1-9])(?::(?P<end_min>[0-5]\d))?\s*"
    r"(?P<end_period>a\.?m\.?|p\.?m\.?)\b",
    re.IGNORECASE,
)
WEEKDAYS = (
    "Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|"
    "Mon|Tue|Wed|Thu|Fri|Sat|Sun"
)


def _date_matches(line):
    matches = list(DATE_RE.finditer(line))
    matches.extend(ISO_DATE_RE.finditer(line))
    matches.extend(NUMERIC_DATE_RE.finditer(line))
    return sorted(matches, key=lambda match: match.start())


def _parse_date_match(match, reference_date):
    month_value = match.group("month")
    if month_value.isdigit():
        month = int(month_value)
    else:
        month = datetime.strptime(month_value[:3].title(), "%b").month
    day = int(match.group("day"))
    year = match.groupdict().get("year")
    year = int(year) if year else reference_date.year
    candidate = date(year, month, day)
    if not match.groupdict().get("year") and candidate < reference_date:
        candidate = date(year + 1, month, day)
    return candidate


def _clock(hour, minute, period):
    hour = int(hour) % 12
    if period.lower().startswith("p"):
        hour += 12
    return time(hour, int(minute or 0), tzinfo=LOCAL_TIMEZONE)


def _date_and_time(line, event_date):
    match = TIME_RANGE_RE.search(line)
    if match:
        start = datetime.combine(
            event_date,
            _clock(match["start"], match["start_min"], match["start_period"]),
        )
        end = datetime.combine(
            event_date,
            _clock(match["end"], match["end_min"], match["end_period"]),
        )
        if end <= start:
            end += timedelta(days=1)
        return start.isoformat(timespec="minutes"), end.isoformat(timespec="minutes")

    match = TIME_RE.search(line)
    if match:
        start = datetime.combine(
            event_date,
            _clock(match["hour"], match["minute"], match["period"]),
        )
        return start.isoformat(timespec="minutes"), None
    return event_date.isoformat(), None


def _clean_line(value):
    value = re.sub(r"https?://\S+", "", value)
    value = re.sub(r"\s+", " ", value)
    return value.strip(" \t-*|•·,;:")


def parse_flyer_events(text, source_url, category="Community", reference_date=None):
    """Extract only events with a clear title and explicit date, preserving their source."""

    if not isinstance(text, str) or not text.strip():
        return []
    if not isinstance(source_url, str) or not source_url.startswith(("http://", "https://")):
        raise ValueError("source_url must be an HTTP(S) URL")

    lines = [_clean_line(line) for line in text.splitlines()]
    lines = [line for line in lines if line]
    reference_date = reference_date or date.today()
    events = []

    for line_index, line in enumerate(lines):
        date_matches = _date_matches(line)
        if not date_matches:
            continue

        if len(date_matches) > 1:
            between = line[date_matches[0].end():date_matches[1].start()]
            if re.fullmatch(r"\s*(?:-|–|—|to|through)\s*", between, re.IGNORECASE):
                continue

        for date_match in date_matches:
            try:
                event_date = _parse_date_match(date_match, reference_date)
            except ValueError:
                continue

            title_text = line[:date_match.start()] + " " + line[date_match.end():]
            title_text = TIME_RANGE_RE.sub("", title_text)
            title_text = TIME_RE.sub("", title_text)
            title_text = re.sub(rf"\b(?:{WEEKDAYS})\b", "", title_text, flags=re.IGNORECASE)
            title = _clean_line(title_text)

            if len(title) < 3:
                for prior_line in reversed(lines[max(0, line_index - 3):line_index]):
                    if not _date_matches(prior_line) and not TIME_RE.search(prior_line):
                        title = _clean_line(prior_line)
                        if len(title) >= 3:
                            break
            if len(title) < 3:
                continue

            description_lines = []
            for candidate in lines[line_index + 1:line_index + 6]:
                if _date_matches(candidate):
                    break
                if candidate.lower() != title.lower():
                    description_lines.append(candidate)

            start_time, end_time = _date_and_time(line, event_date)
            events.append(
                {
                    "title": title[:200],
                    "description": " ".join(description_lines)[:3000],
                    "start_time": start_time,
                    "end_time": end_time,
                    "category": category,
                    "source_url": source_url,
                }
            )

    unique = {}
    for event in events:
        unique[(event["title"], event["start_time"])] = event
    return list(unique.values())
