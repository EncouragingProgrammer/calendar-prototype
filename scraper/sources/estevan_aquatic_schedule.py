"""OCR adapter for the City of Estevan's published aquatic drop-in schedule."""

import re
from datetime import date, datetime, time, timedelta
from urllib.parse import urljoin
from zoneinfo import ZoneInfo

import requests
from bs4 import BeautifulSoup

from scraper.pdf_extract import extract_image_tokens

NAME = "Estevan Aquatic Centre Schedule"
PAGE_URL = "https://www.estevan.ca/aquatic-drop-in-schedule/"
HEADERS = {
    "Accept": "text/html,image/*",
    "User-Agent": "DiscoverEstevanCalendar/0.1 (local community-calendar test)",
}
MAX_PAGE_BYTES = 2_000_000
LOCAL_TIMEZONE = ZoneInfo("America/Regina")
MONTHS = (
    "January|February|March|April|May|June|July|August|September|October|"
    "November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec"
)
DATE_RANGE_RE = re.compile(
    rf"(?P<start_month>{MONTHS})\.?\s+(?P<start_day>\d{{1,2}})"
    rf"\s*(?:to|[-–—])\s*(?P<end_month>{MONTHS})\.?\s+"
    r"(?P<end_day>\d{1,2}),?\s+(?P<year>20\d{2})",
    re.IGNORECASE,
)
TIME_RANGE_RE = re.compile(
    r"\b(?P<start>1[0-2]|0?[1-9])(?::(?P<start_min>[0-5]\d))?\s*"
    r"(?P<start_period>a\.?m\.?|p\.?m\.?)\s*"
    r"(?:-|–|—|to)\s*"
    r"(?P<end>1[0-2]|0?[1-9])(?::(?P<end_min>[0-5]\d))?\s*"
    r"(?P<end_period>a\.?m\.?|p\.?m\.?)",
    re.IGNORECASE,
)
NO_DATE_RE = re.compile(
    rf"\bno\s+(?:(?P<month>{MONTHS})\.?\s*)?"
    r"(?P<day>\d{1,2})(?:st|nd|rd|th)?",
    re.IGNORECASE,
)
WEEKDAYS = {
    "SUNDAY": 6,
    "MONDAY": 0,
    "TUESDAY": 1,
    "WEDNESDAY": 2,
    "THURSDAY": 3,
    "FRIDAY": 4,
    "SATURDAY": 5,
}
ACTIVITIES = (
    ("STARFISH SWIMMING LESSONS", "Starfish Swimming Lessons"),
    ("WATER POLO SHARKS", "Water Polo Sharks"),
    ("DEEP WATER POWER", "Deep Water Power"),
    ("MERMAID SYNCHRO", "Mermaid Synchro"),
    ("VIRTUAL AQUAFIT", "Virtual Aquafit"),
    ("SURF & SWIM", "Surf & Swim"),
    ("FAMILY SWIM", "Family Swim"),
    ("PUBLIC SWIM", "Public Swim"),
    ("LANE SWIM", "Lane Swim"),
    ("AQUAFIT", "Aquafit"),
)


def _month_number(value):
    return datetime.strptime(value[:3].title(), "%b").month


def _schedule_dates(label):
    match = DATE_RANGE_RE.search(label)
    if match is None:
        raise ValueError("schedule image must identify its active date range")
    start = date(
        int(match["year"]),
        _month_number(match["start_month"]),
        int(match["start_day"]),
    )
    end = date(
        int(match["year"]),
        _month_number(match["end_month"]),
        int(match["end_day"]),
    )
    if end < start:
        raise ValueError("schedule end date precedes its start date")
    if (end - start).days > 180:
        raise ValueError("schedule date range exceeds six months")
    return start, end


def _get_schedule_image(content, page_url):
    soup = BeautifulSoup(content, "html.parser")
    for image in soup.select("a img[alt]"):
        alt = image.get("alt", "")
        if "schedule" not in alt.lower() or "leisure centre" not in alt.lower():
            continue
        image_link = image.find_parent("a")
        image_url = (
            image_link.get("href") if image_link and image_link.get("href")
            else image.get("src")
        )
        if image_url:
            return alt, urljoin(page_url, image_url)
    raise ValueError("City of Estevan page did not contain a dated schedule image")


def _clock(hour, minute, period):
    hour = int(hour) % 12 + (12 if period.lower().startswith("p") else 0)
    return time(hour, int(minute or 0), tzinfo=LOCAL_TIMEZONE)


def _group_lines(tokens, day_centres, header_bottom, image_height):
    grouped = {weekday: [] for weekday in WEEKDAYS.values()}
    for token in tokens:
        text = token["text"].strip()
        top = token["top"]
        if top <= header_bottom or top >= image_height:
            continue
        centre = token["left"] + token["width"] / 2
        weekday, day_centre = min(
            day_centres.items(), key=lambda item: abs(item[1] - centre)
        )
        grouped[weekday].append((top, token["left"], text))

    lines_by_day = {}
    for weekday, words in grouped.items():
        lines = []
        for top, left, text in sorted(words):
            if not lines or top - lines[-1]["top"] > 12:
                lines.append({"top": top, "words": []})
            lines[-1]["words"].append((left, text))
        lines_by_day[weekday] = [
            {
                "top": line["top"],
                "text": " ".join(text for _, text in sorted(line["words"])),
            }
            for line in lines
        ]
    return lines_by_day


def _activity_title(lines):
    text = " ".join(line["text"] for line in lines).upper()
    text = re.sub(r"\([^)]*\)", " ", text)
    for phrase, title in ACTIVITIES:
        if phrase in text:
            return title
    return None


def _excluded_dates(lines, schedule_start, schedule_end):
    excluded = set()
    for line in lines:
        for match in NO_DATE_RE.finditer(line):
            month = (
                _month_number(match["month"])
                if match["month"]
                else schedule_start.month
            )
            for year in {schedule_start.year, schedule_end.year}:
                try:
                    excluded.add(date(year, month, int(match["day"])))
                except ValueError:
                    continue
    return excluded


def parse_schedule_tokens(image_size, tokens, schedule_label, source_url):
    """Turn OCR-recognized aquatic timetable cells into dated, reviewable events."""

    schedule_start, schedule_end = _schedule_dates(schedule_label)
    width, height = image_size
    header_tokens = {}
    for token in tokens:
        label = re.sub(r"[^A-Z]", "", token["text"].upper())
        if label in WEEKDAYS and token["top"] < height * 0.3:
            header_tokens[label] = token
    if len(header_tokens) < 5:
        raise ValueError("OCR could not identify the schedule's weekday columns")

    centres = {
        WEEKDAYS[label]: token["left"] + token["width"] / 2
        for label, token in header_tokens.items()
    }
    header_bottom = max(token["top"] + token["height"] for token in header_tokens.values())
    lines_by_day = _group_lines(tokens, centres, header_bottom, height)
    events = []
    seen = set()

    for weekday, lines in lines_by_day.items():
        for line_index, line in enumerate(lines):
            time_matches = list(TIME_RANGE_RE.finditer(line["text"]))
            for time_match in time_matches:
                nearby = [
                    previous
                    for previous in lines[max(0, line_index - 4):line_index + 1]
                    if line["top"] - previous["top"] <= 75
                ]
                title = _activity_title(nearby)
                if title is None:
                    continue

                note_lines = [line["text"]]
                note_lines.extend(
                    future["text"]
                    for future in lines[line_index + 1:line_index + 3]
                    if future["top"] - line["top"] <= 40
                )
                excluded = _excluded_dates(note_lines, schedule_start, schedule_end)
                first_time = _clock(
                    time_match["start"],
                    time_match["start_min"],
                    time_match["start_period"],
                )
                last_time = _clock(
                    time_match["end"],
                    time_match["end_min"],
                    time_match["end_period"],
                )

                occurrence = schedule_start + timedelta(
                    days=(weekday - schedule_start.weekday()) % 7
                )
                while occurrence <= schedule_end:
                    if occurrence not in excluded:
                        start = datetime.combine(occurrence, first_time)
                        end = datetime.combine(occurrence, last_time)
                        if end <= start:
                            end += timedelta(days=1)
                        key = (title, start.isoformat(timespec="minutes"))
                        if key not in seen:
                            events.append(
                                {
                                    "title": title,
                                    "description": (
                                        f"Recurring aquatic schedule entry; "
                                        f"schedule valid {schedule_start.isoformat()} "
                                        f"through {schedule_end.isoformat()}."
                                    ),
                                    "start_time": start.isoformat(timespec="minutes"),
                                    "end_time": end.isoformat(timespec="minutes"),
                                    "location": "Estevan Aquatic Centre, 701 Souris Avenue North",
                                    "category": "Sports & Recreation",
                                    "source_url": source_url,
                                }
                            )
                            seen.add(key)
                    occurrence += timedelta(days=7)
    return events


def scrape():
    """Fetch the current City schedule and OCR only its published schedule image."""

    page_response = requests.get(PAGE_URL, headers=HEADERS, timeout=20)
    page_response.raise_for_status()
    if len(page_response.content) > MAX_PAGE_BYTES:
        raise ValueError("City of Estevan aquatic schedule page exceeded 2 MB")
    label, image_url = _get_schedule_image(page_response.content, page_response.url)

    image_response = requests.get(image_url, headers=HEADERS, timeout=20)
    image_response.raise_for_status()
    content_type = image_response.headers.get("Content-Type", "").lower()
    if not content_type.startswith("image/"):
        raise ValueError("City of Estevan schedule link is not an image")

    image_size, tokens = extract_image_tokens(image_response.content)
    return parse_schedule_tokens(image_size, tokens, label, image_url)
