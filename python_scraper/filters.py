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

_CANONICAL_CATEGORIES = ("Arts", "Community", "Family", "Sports", "Other")
_CANONICAL_LOWER = {name.lower(): name for name in _CANONICAL_CATEGORIES}

_CATEGORY_ALIASES = {
    "Community": (
        "community", "community events", "community event", "municipal", "municipal notice",
        "municipal notices", "municipal events", "town", "town events", "town calendar",
        "town council", "council", "civic", "civic events", "public notice", "public notices",
        "public meeting", "public meetings", "government", "local", "local events", "market",
        "markets", "farmers market", "farmer's market", "festival", "festivals", "fundraiser",
        "fundraisers", "charity", "parade", "parades", "networking", "seniors", "volunteer",
        "library", "workshop", "workshops", "education", "meetings", "meeting", "agm",
        "social", "socialevent", "foodevent", "saleevent", "educationevent", "general",
        "events", "notice", "notices",
    ),
    "Arts": (
        "arts", "art", "arts & culture", "arts and culture", "culture", "music",
        "concert", "concerts", "theatre", "theater", "visual arts", "performing arts",
        "exhibition", "exhibitions", "gallery", "film", "musicevent", "theaterevent",
        "visualartsevent", "danceevent", "comedyevent",
    ),
    "Sports": (
        "sports", "sport", "recreation", "athletics", "hockey", "curling", "fitness",
        "golf", "rodeo", "sportsevent",
    ),
    "Family": (
        "family", "family friendly", "family-friendly", "kids", "children", "youth",
        "kids & family", "family & kids",
    ),
}
_ALIAS_LOOKUP = {
    alias: category
    for category, aliases in _CATEGORY_ALIASES.items()
    for alias in aliases
}

_CATEGORY_KEYWORDS = (
    (
        "Sports",
        (
            "hockey", "curling", "skating", "skate", "soccer", "basketball",
            "baseball", "softball", "rodeo", "tournament", "marathon", "5k",
            "10k", "fun run", "road race", "golf", "volleyball", "fitness",
            "yoga", "swimming", "pickleball", "bowling", "lacrosse", "football",
            "wrestling", "gymnastics", "shinny", "bonspiel",
        ),
    ),
    (
        "Arts",
        (
            "concert", "concerts", "music", "musical", "acoustic", "jam session",
            "open mic", "theatre", "theater", "art", "arts", "gallery",
            "painting", "pottery", "clay", "ceramics", "sculpture", "film",
            "cinema", "choir", "symphony", "orchestra", "museum", "poetry",
            "author reading", "comedy show", "dance recital", "ballet", "beadwork",
        ),
    ),
    (
        "Family",
        (
            "family", "families", "kids", "kid-friendly", "children", "youth",
            "storytime", "story time", "toddler", "preschool", "santa",
            "carnival", "playground", "easter", "halloween", "trick or treat",
            "day camp", "summer camp", "kids craft", "family craft", "craft afternoon",
        ),
    ),
    (
        "Community",
        (
            "community", "council", "municipal", "municipality", "civic",
            "town hall", "public hearing", "public notice", "public meeting",
            "open house", "bylaw", "election", "committee", "board meeting",
            "agm", "annual general meeting", "garbage", "recycling",
            "transfer station", "water main", "street sweeping", "snow removal",
            "town office", "village office", "rm office", "chamber of commerce",
            "farmers market", "farmer's market", "market", "trade show",
            "craft sale", "bake sale", "garage sale", "rummage sale",
            "swap meet", "festival", "fair", "exhibition", "parade",
            "celebration", "canada day", "remembrance day", "memorial",
            "ceremony", "heritage", "cultural", "round dance", "powwow",
            "pow wow", "fundraiser", "fundraising", "charity", "benefit",
            "telethon", "food bank", "blood donor", "donation", "volunteer",
            "feast", "supper", "pancake breakfast", "breakfast", "brunch",
            "luncheon", "banquet", "gala", "potluck", "bbq", "barbecue",
            "picnic", "tea", "social", "gathering", "bingo", "chase the ace",
            "raffle", "auction", "legion", "rotary", "lions club", "kinette",
            "kinsmen", "elks", "knights of columbus", "4-h", "seniors",
            "senior centre", "senior center", "library", "workshop", "webinar",
            "seminar", "info session", "information session", "job fair",
            "career fair", "cleanup", "clean-up", "neighbourhood",
            "neighborhood", "block party",
        ),
    ),
)


def _compile_keyword_pattern(keywords):
    escaped = "|".join(re.escape(kw) for kw in sorted(keywords, key=len, reverse=True))
    return re.compile(rf"(?<![a-z0-9])(?:{escaped})(?![a-z0-9])", re.IGNORECASE)


_CATEGORY_PATTERNS = tuple(
    (category, _compile_keyword_pattern(keywords))
    for category, keywords in _CATEGORY_KEYWORDS
)

_MUNICIPAL_SOURCE_RE = re.compile(
    r"(?:town of |village of |city of |rm of |rural municipality|prairie\.town|municipality|first nation)",
    re.IGNORECASE,
)
_ARTS_SOURCE_RE = re.compile(
    r"(?:arts council|art gallery|museum)",
    re.IGNORECASE,
)


def normalize_category_label(value):
    """Map an external category label or alias into a canonical category or None."""
    cleaned = re.sub(r"\s+", " ", str(value or "").strip()).lower()
    if not cleaned or cleaned in {"uncategorized", "other", "none"}:
        return None
    if cleaned in _CANONICAL_LOWER:
        return _CANONICAL_LOWER[cleaned]
    if cleaned in _ALIAS_LOOKUP:
        return _ALIAS_LOOKUP[cleaned]
    return None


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
    hints = []
    if event.get("category"):
        hints.append(event.get("category"))
    extra_categories = event.get("categories")
    if isinstance(extra_categories, (list, tuple)):
        hints.extend(extra_categories)

    for hint in hints:
        normalized = normalize_category_label(hint)
        if normalized in {"Arts", "Community", "Family", "Sports"}:
            return normalized

    haystack = " ".join(
        str(event.get(field) or "") for field in ("title", "description", "location")
    ).lower()
    for category, pattern in _CATEGORY_PATTERNS:
        if pattern.search(haystack):
            return category

    source_text = " ".join(
        str(event.get(field) or "") for field in ("source_name", "source_url")
    )
    if _MUNICIPAL_SOURCE_RE.search(source_text):
        return "Community"
    if _ARTS_SOURCE_RE.search(source_text):
        return "Arts"
    return "Other"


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
