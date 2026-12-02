"""Automatic quality filters and classification rules applied before human review."""

from datetime import datetime, timezone
import re

REQUIRED_FIELDS = ("title", "start_time", "source_url")
BLOCKED_WORDS = ("buy cheap", "casino", "crypto giveaway")

_STATUS_PREFIX_RE = re.compile(
    r"^\s*(?:\[(cancelled|canceled|postponed|rescheduled)\]|"
    r"(cancelled|canceled|postponed|rescheduled)\s*[:\-–—])\s*",
    re.IGNORECASE,
)

_CATEGORY_KEYWORDS = (
    (
        "Sports",
        (
            "hockey", "curling", "skating", "skate", "soccer", "basketball",
            "baseball", "softball", "rodeo", "tournament", "marathon", "5k",
            "run", "golf", "volleyball", "fitness",
        ),
    ),
    (
        "Arts",
        (
            "concert", "music", "acoustic", "jam", "theatre", "theater", "art",
            "gallery", "painting", "pottery", "film", "choir", "symphony",
            "museum", "poetry", "open mic",
        ),
    ),
    (
        "Family",
        (
            "family", "kids", "children", "youth", "storytime", "craft",
            "santa", "carnival", "playground", "easter", "halloween",
            "farmers market", "market",
        ),
    ),
    (
        "Community",
        (
            "community", "council", "town hall", "fundraiser", "feast",
            "supper", "bingo", "volunteer", "legion", "workshop", "webinar",
            "library", "festival", "round dance", "powwow",
        ),
    ),
)


def _as_utc(value):
    """Convert an ISO timestamp into a timezone-aware UTC datetime."""
    normalized = value.strip().replace("Z", "+00:00")
    parsed = datetime.fromisoformat(normalized)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def extract_event_status(title, description=None):
    """Extract explicit event status from title prefixes or description cues."""
    raw_title = (title or "").strip()
    match = _STATUS_PREFIX_RE.match(raw_title)
    if match:
        token = (match.group(1) or match.group(2) or "").lower()
        status = "cancelled" if token == "canceled" else token
        cleaned = raw_title[match.end() :].strip() or raw_title
        return status, cleaned

    combined = f"{raw_title} {description or ''}".lower()
    if re.search(r"\b(event\s+cancelled|has\s+been\s+cancelled|cancelled\s+due\s+to)\b", combined):
        return "cancelled", raw_title
    if re.search(r"\b(postponed\s+until|has\s+been\s+postponed)\b", combined):
        return "postponed", raw_title
    if re.search(r"\b(rescheduled\s+to|has\s+been\s+rescheduled)\b", combined):
        return "rescheduled", raw_title
    return "scheduled", raw_title


def classify_category(event):
    """Classify an event into Arts, Community, Family, Sports, or Other."""
    current = (event.get("category") or "").strip()
    if current in {"Arts", "Community", "Family", "Sports"}:
        return current
    haystack = " ".join(
        str(event.get(field) or "") for field in ("title", "description", "location")
    ).lower()
    for category, keywords in _CATEGORY_KEYWORDS:
        if any(keyword in haystack for keyword in keywords):
            return category
    return current or "Other"


def keep_event(event, now=None):
    """Return (keep?, reason) after checking required fields, blocklist, and date."""
    for field in REQUIRED_FIELDS:
        if not isinstance(event.get(field), str) or not event[field].strip():
            return False, f"missing {field}"

    text = " ".join(
        str(event.get(field) or "") for field in ("title", "description")
    ).lower()
    for word in BLOCKED_WORDS:
        if word in text:
            return False, f"blocked word '{word}'"

    try:
        start = _as_utc(event["start_time"])
    except (TypeError, ValueError):
        return False, "invalid start_time"

    reference_now = now if now is not None else datetime.now(timezone.utc)
    if start <= reference_now:
        return False, "event is in the past"

    return True, "ok"
