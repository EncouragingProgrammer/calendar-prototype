"""Automatic quality filters and classification rules applied before human review."""

from datetime import datetime, timezone
import re

from python_scraper.ollama_classifier import classify_with_ollama
from python_scraper.text_quality import is_garbled_text

REQUIRED_FIELDS = ("title", "start_time", "source_url")
BLOCKED_WORDS = ("buy cheap", "casino", "crypto giveaway")

_PLACEHOLDER_NOISE_RE = re.compile(
    r"(?<![a-z0-9])(?:"
    r"advertise\s+your\s+event(?:\s+here)?|"
    r"(?:submit|add|post|promote)\s+your\s+event(?:\s+here)?|"
    r"(?:there\s+are\s+)?no\s+(?:upcoming\s+)?events(?:\s+(?:scheduled|found|listed|at\s+this\s+time))?|"
    r"nothing\s+scheduled|coming\s+soon|check\s+back\s+soon|"
    r"calendar\s+placeholder|view\s+full\s+calendar|see\s+all\s+events|"
    r"tba|tbd"
    r")(?![a-z0-9])",
    re.IGNORECASE,
)

_MUNICIPAL_UTILITY_ADMIN_NOISE_RE = re.compile(
    r"(?<![a-z0-9])(?:"
    r"(?:garbage|recycling|waste|curbside|compost|blue\s+bin|green\s+bin|black\s+bin)\s+(?:pickup|pick-up|collection|day|schedule)|"
    r"garbage\s*(?:&|and)\s*recycling(?:\s+(?:pickup|pick-up|collection|day))?|"
    r"transfer\s+station\s+hours|landfill\s+hours|"
    r"street\s+sweeping|water\s+meter\s+reading|water\s+main\s+flushing|hydrant\s+flushing|"
    r"(?:town|city|municipal|village|rm)\s+(?:office|hall)\s+(?:closed|closure)|"
    r"office\s+(?:closed|closure)|closed\s+for\s+(?:stat(?:utory)?\s+)?holiday|"
    r"holiday\s+office\s+hours|hours\s+of\s+operation|"
    r"(?:property\s+)?tax\s+(?:payment\s+deadline|deadline|due\s+date|penalty)|"
    r"(?:property\s+)?taxes\s+(?:are\s+)?due|(?:utility|water)\s+bill(?:s|\s+are)?\s+due|"
    r"billing\s+deadline|assessment\s+notice|(?:dog|business)\s+licen[cs]e\s+renewal"
    r")(?![a-z0-9])",
    re.IGNORECASE,
)

_STATUS_PREFIX_RE = re.compile(
    r"^\s*(?:[\[\(]\s*(cancelled|canceled|postponed|rescheduled)\s*[\]\)]|"
    r"(cancelled|canceled|postponed|rescheduled)\s*[:\-–—])\s*",
    re.IGNORECASE,
)
_STATUS_SUFFIX_RE = re.compile(
    r"\s*(?:[\[\(]\s*(cancelled|canceled|postponed|rescheduled)\s*[\]\)]|"
    r"[:\-–—]\s*(cancelled|canceled|postponed|rescheduled))\s*$",
    re.IGNORECASE,
)
_POLICY_SENTENCE_RE = re.compile(
    r"(?:"
    r"cancellation\s+policy|cancellation\s*:|refund\s+policy|refunds?\s*:|"
    r"\brefund(?:s|ed|able)?\b|\bnotice\s+prior\s+to\s+(?:class|event|workshop|the\s+start)\b|"
    r"\bprior\s+to\s+(?:class|event|workshop)\b|\binsufficient\s+registration\b|"
    r"\bminimum\s+(?:enrollment|enrolment|registration|participants)\b|\bcredit\s+towards?\b|"
    r"\breserves?\s+the\s+right\s+to\s+cancel\b|\bmay\s+be\s+(?:cancelled|canceled)\b|"
    r"\bsubject\s+to\s+cancellation\b|"
    r"\b(?:if|should|in\s+the\s+event\s+that?|unless)\b[^.!?\n]*\b(?:cancel|cancelled|canceled|postpone|postponed|reschedule|rescheduled)\b"
    r")",
    re.IGNORECASE,
)
_ACTIVE_CANCELLED_RE = re.compile(
    r"(?:"
    r"\b(?:(?:this|the)\s+(?:event|class|workshop|session|program|game|show|concert|meeting)|"
    r"(?:event|class|workshop|session|program|game|show|concert|meeting))\s+(?:has\s+been|is|was)\s+(?:cancelled|canceled)\b|"
    r"\b(?:unfortunately|regret\s+to\s+inform|please\s+note)\b[^.!?\n]{0,40}\b(?:has\s+been|is)\s+(?:cancelled|canceled)\b|"
    r"\b(?:event|class|workshop|session)\s+(?:cancelled|canceled)\b"
    r")",
    re.IGNORECASE,
)
_ACTIVE_POSTPONED_RE = re.compile(
    r"(?:"
    r"\b(?:(?:this|the)\s+(?:event|class|workshop|session|program|game|show|concert|meeting)|"
    r"(?:event|class|workshop|session))\s+(?:has\s+been|is|was)\s+postponed\b|"
    r"\b(?:has\s+been\s+postponed|postponed\s+until)\b"
    r")",
    re.IGNORECASE,
)
_ACTIVE_RESCHEDULED_RE = re.compile(
    r"(?:"
    r"\b(?:(?:this|the)\s+(?:event|class|workshop|session|program|game|show|concert|meeting)|"
    r"(?:event|class|workshop|session))\s+(?:has\s+been|is|was)\s+rescheduled\b|"
    r"\b(?:has\s+been\s+rescheduled|rescheduled\s+(?:to|for))\b"
    r")",
    re.IGNORECASE,
)

_CANONICAL_CATEGORIES = ("Arts", "Community", "Family", "Sports")
_CANONICAL_LOWER = {name.lower(): name for name in _CANONICAL_CATEGORIES}
CLASSIFIER_VERSION = "rule-v3"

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
        "events", "featured", "notice", "notices",
    ),
    "Arts": (
        "arts", "art", "arts & culture", "arts and culture", "culture", "music",
        "concert", "concerts", "theatre", "theater", "visual arts", "performing arts",
        "exhibition", "exhibitions", "gallery", "film", "musicevent", "theaterevent",
        "visualartsevent", "danceevent", "comedyevent",
    ),
    "Sports": (
        "sports", "sport", "recreation", "athletics", "hockey", "sjhl", "whl",
        "curling", "fitness", "golf", "rodeo", "sportsevent",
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

_SPECIFIC_KEYWORDS = (
    (
        "Sports",
        (
            "hockey", "curling", "skating", "skate", "soccer", "basketball",
            "baseball", "softball", "fastball", "slowpitch", "slo-pitch",
            "rodeo", "bull riding", "barrel racing", "team roping",
            "tournament", "marathon", "half marathon", "5k", "10k",
            "fun run", "road race", "golf", "volleyball", "fitness",
            "yoga", "pilates", "zumba", "swimming", "swim meet",
            "pickleball", "bowling", "lacrosse", "football", "rugby",
            "wrestling", "boxing", "mma", "karate", "taekwondo",
            "jiu-jitsu", "archery", "track and field", "cross country",
            "triathlon", "cycling", "bike race", "motocross", "speedway",
            "stock car", "drag racing", "derby", "figure skating",
            "ringette", "broomball", "badminton", "tennis", "squash",
            "disc golf", "darts", "trap shoot", "trapshooting",
            "gymnastics", "shinny", "bonspiel",
            "vs", "vs.", "v.s.", "sjhl", "whl", "nhl", "cfl",
            "u18", "u15", "u13", "u11", "aaa", "playoff", "playoffs",
            "championship", "championships", "home opener", "puck drop",
            "faceoff", "face-off", "exhibition game", "regular season",
            "regular season game", "preseason", "pre-season", "home game",
            "away game", "doubleheader", "scrimmage", "tryout", "tryouts",
            "league game", "all-star game", "game day", "gameday",
            "red wings", "bruins", "broncos", "millionaires", "terriers",
            "bombers", "mustangs", "klippers", "north stars", "ice wolves",
            "warman wolverines", "wolverines", "hawks", "gold wings",
            "estevan bears", "regina pats", "moose jaw warriors",
            "saskatoon blades", "prince albert raiders", "roughriders",
            "saskatchewan rush",
            "aquatic", "aquatics", "lane swim", "public swim", "aquafit",
            "aqua fit", "water aerobics", "swim lessons", "swimming lessons",
            "lifeguard", "public skating", "public skate", "holiday swim",
            "holiday skate", "stick & puck", "stick and puck",
            "drop-in hockey", "drop-in basketball",
            "drop-in volleyball", "drop-in pickleball",
            "drop-in fitness", "group fitness", "spin class",
        ),
    ),
    (
        "Arts",
        (
            "concert", "concerts", "music", "musical", "acoustic", "jam session",
            "open mic", "theatre", "theater", "art", "arts", "artist", "artists",
            "gallery", "painting", "paint", "watercolour", "watercolor",
            "oil pastel", "pastel", "stencil", "stencils", "pottery", "clay",
            "ceramics", "sculpture", "henna", "film", "cinema", "choir",
            "symphony", "orchestra", "museum", "poetry", "author reading",
            "comedy show", "dance recital", "ballet", "beadwork",
        ),
    ),
    (
        "Family",
        (
            "family", "families", "kids", "kid-friendly", "children", "youth",
            "storytime", "story time", "toddler", "preschool", "santa",
            "carnival", "playground", "easter", "halloween", "trick or treat",
            "day camp", "summer camp", "kids craft", "family craft", "craft afternoon",
            "family swim", "parent & tot swim", "tot swim", "kids swim",
            "vacation bible school", "vbs",
        ),
    ),
)

_TITLE_COMMUNITY_KEYWORDS = (
    "parade of lights", "parade", "farmers market", "farmer's market",
    "winter market", "winter markets", "market", "markets", "holiday train",
    "sparkles", "sparkle", "festival", "council", "town hall", "public hearing",
    "fundraiser", "supper", "feast", "pancake breakfast", "bingo", "dart night",
    "bible study", "powwow", "round dance", "agm", "sidewalk days",
    "block party", "trade show", "swap meet", "bake sale", "garage sale",
    "rummage sale",
)

_COMMUNITY_KEYWORDS = (
    "community", "council", "municipal", "municipality", "civic",
    "town hall", "public hearing", "public notice", "public meeting",
    "open house", "open to the public", "bylaw", "election", "committee",
    "board meeting", "agm", "annual general meeting", "garbage", "recycling",
    "transfer station", "water main", "street sweeping", "snow removal",
    "town office", "village office", "rm office", "chamber of commerce",
    "farmers market", "farmer's market", "winter market", "winter markets",
    "market", "markets", "trade show", "craft sale", "bake sale",
    "garage sale", "rummage sale", "swap meet", "festival", "fair",
    "exhibition", "parade of lights", "parade", "holiday lights",
    "light display", "sparkles", "sparkle", "holiday train", "holiday season",
    "celebration", "canada day", "remembrance day", "memorial",
    "ceremony", "heritage", "cultural", "round dance", "powwow",
    "pow wow", "fundraiser", "fundraising", "charity", "benefit",
    "telethon", "food bank", "blood donor", "donation", "volunteer",
    "feast", "supper", "pancake breakfast", "breakfast", "brunch",
    "luncheon", "banquet", "gala", "potluck", "bbq", "barbecue",
    "picnic", "tea", "social", "gathering", "bingo", "dart night", "chase the ace",
    "raffle", "auction", "legion", "rotary", "lions club", "kinette",
    "kinsmen", "elks", "knights of columbus", "4-h", "seniors",
    "senior centre", "senior center", "library", "public library",
    "estevan public library", "weyburn public library", "southeast regional library",
    "book club", "author talk", "reading club",
    "workshop", "webinar",
    "seminar", "info session", "information session", "job fair",
    "career fair", "cleanup", "clean-up", "neighbourhood",
    "neighborhood", "block party", "sidewalk days", "mixer", "street fair",
    "church", "parish", "cathedral", "chapel", "united church",
    "catholic", "anglican", "lutheran", "baptist", "presbyterian",
    "pentecostal", "alliance church", "gospel", "fellowship", "ministry",
    "vespers", "christmas eve service", "easter service", "fowl supper",
    "fall supper", "church supper", "mosque", "masjid", "islamic centre",
    "islamic center", "muslim", "eid", "eid al-fitr", "eid al-adha",
    "iftar", "ramadan", "jumuah", "jummah", "synagogue", "temple",
    "gurdwara", "sikh", "diwali", "vaisakhi", "hanukkah", "chanukah",
    "passover", "buddhist", "interfaith", "multi-faith", "multifaith",
    "faith community", "worship", "prayer", "bible study", "memorial service",
)


def _normalize_match_text(value):
    return (
        str(value or "")
        .replace("\u2018", "'")
        .replace("\u2019", "'")
        .replace("\u201c", '"')
        .replace("\u201d", '"')
        .lower()
    )


def _compile_keyword_pattern(keywords):
    escaped = "|".join(re.escape(kw) for kw in sorted(keywords, key=len, reverse=True))
    return re.compile(rf"(?<![a-z0-9])(?:{escaped})(?![a-z0-9])", re.IGNORECASE)


_SPECIFIC_PATTERNS = tuple(
    (category, _compile_keyword_pattern(keywords))
    for category, keywords in _SPECIFIC_KEYWORDS
)
_TITLE_COMMUNITY_PATTERN = _compile_keyword_pattern(_TITLE_COMMUNITY_KEYWORDS)
_COMMUNITY_PATTERN = _compile_keyword_pattern(_COMMUNITY_KEYWORDS)

_ARTS_VENUE_RE = re.compile(
    r"(?:estevan arts council|signal hill arts centre|orpheum theatre|crocus 80 theatre|tommy douglas centre|weyburn concert series|souris valley museum|art gallery|museum)",
    re.IGNORECASE,
)
_SPORTS_AQUATICS_VENUE_RE = re.compile(
    r"(?:whitecap resources centre|access communications aquatic centre|estevan leisure centre|power dodge curling centre|power dodge arena|weyburn leisure centre|credit union spark centre)",
    re.IGNORECASE,
)
_FAMILY_RECREATION_RE = re.compile(
    r"(?<![a-z0-9])(?:family public swim|family public skate|family swim|family skate|parent\s*(?:&|and)\s*tot(?:\s+(?:swim|skate))?|tot swim|kids swim)(?![a-z0-9])",
    re.IGNORECASE,
)
_AFFINITY_PLACE_RE = re.compile(r"\baffinity place\b", re.IGNORECASE)
_SPORTS_CUE_RE = re.compile(
    r"\b(?:hockey|skate|skating|game|matchup|vs\.?|bruins|bears|tournament|curling|bonspiel|ice|rink)\b",
    re.IGNORECASE,
)
_FAMILY_CUE_RE = re.compile(
    r"\b(?:family|families|tot|tots|kids|children|youth)\b",
    re.IGNORECASE,
)


def normalize_category_label(value):
    """Map an external category label or alias into a canonical category or None."""
    cleaned = re.sub(r"\s+", " ", _normalize_match_text(value).strip())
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


def normalize_structured_status(value):
    """Map Schema.org eventStatus, iCalendar STATUS, or canonical status strings."""
    if not value:
        return None
    text = str(value).strip().lower()
    if not text:
        return None
    if "cancelled" in text or "canceled" in text:
        return "cancelled"
    if "postponed" in text or text == "tentative":
        return "postponed"
    if "rescheduled" in text:
        return "rescheduled"
    if "scheduled" in text or "confirmed" in text:
        return "scheduled"
    return None


def _strip_title_status_marker(raw_title):
    cleaned = raw_title
    matched_status = None
    for pattern in (_STATUS_PREFIX_RE, _STATUS_SUFFIX_RE):
        match = pattern.search(cleaned)
        if match:
            token = (match.group(1) or match.group(2) or "").lower()
            matched_status = matched_status or ("cancelled" if token == "canceled" else token)
            if pattern is _STATUS_PREFIX_RE:
                cleaned = cleaned[match.end() :].strip()
            else:
                cleaned = cleaned[: match.start()].strip()
    return matched_status, (cleaned or raw_title)


def extract_event_status(title, description=None, structured_status=None):
    """Extract event status using strict priority: structured field -> title marker -> active description notice."""
    raw_title = (title or "").strip()
    marker_status, cleaned_title = _strip_title_status_marker(raw_title)

    # (a) Structured status fields take first priority for cancellation/postponement/rescheduling.
    mapped_structured = normalize_structured_status(structured_status)
    if mapped_structured in {"cancelled", "postponed", "rescheduled"}:
        return mapped_structured, cleaned_title

    # (b) Explicit leading/trailing title markers (honored even if feed defaulted to EventScheduled).
    if marker_status:
        return marker_status, cleaned_title

    # (c) Description fallback ONLY for explicit active-tense notices after ignoring policy boilerplate.
    raw_desc = str(description or "").strip()
    if raw_desc:
        sentences = [
            segment.strip()
            for segment in re.split(r"[.!?\n;]+", raw_desc)
            if segment.strip()
        ]
        non_policy_sentences = [
            sentence for sentence in sentences if not _POLICY_SENTENCE_RE.search(sentence)
        ]
        if non_policy_sentences:
            filtered_desc = " . ".join(non_policy_sentences)
            if _ACTIVE_CANCELLED_RE.search(filtered_desc):
                return "cancelled", raw_title
            if _ACTIVE_POSTPONED_RE.search(filtered_desc):
                return "postponed", raw_title
            if _ACTIVE_RESCHEDULED_RE.search(filtered_desc):
                return "rescheduled", raw_title

    return "scheduled", raw_title


def classify_category_with_meta(event):
    """Classify an event and return (category, classification_source, classifier_version)."""
    hints = []
    if event.get("category"):
        hints.append(event.get("category"))
    extra_categories = event.get("categories")
    if isinstance(extra_categories, (list, tuple)):
        hints.extend(extra_categories)

    normalized_hints = [normalize_category_label(hint) for hint in hints]

    # Tier 1: Explicit Sports, Arts, or Family category/tag hints.
    for normalized in normalized_hints:
        if normalized in {"Sports", "Arts", "Family"}:
            return normalized, "keyword_rule", CLASSIFIER_VERSION

    # Tier 2a: Title-first checks so strong community titles are not masked by
    # incidental description text, while family recreation & sports/arts/family titles win cleanly.
    title_text = _normalize_match_text(event.get("title"))
    if _FAMILY_RECREATION_RE.search(title_text):
        return "Family", "keyword_rule", CLASSIFIER_VERSION
    for category, pattern in _SPECIFIC_PATTERNS:
        if pattern.search(title_text):
            return category, "keyword_rule", CLASSIFIER_VERSION
    if _TITLE_COMMUNITY_PATTERN.search(title_text):
        return "Community", "keyword_rule", CLASSIFIER_VERSION

    # Tier 2b: Specific Sports, Arts, or Family keyword matches across full text.
    haystack = _normalize_match_text(
        " ".join(str(event.get(field) or "") for field in ("title", "description", "location"))
    )
    for category, pattern in _SPECIFIC_PATTERNS:
        if pattern.search(haystack):
            return category, "keyword_rule", CLASSIFIER_VERSION

    # Tier 2c: Dedicated Arts presenters take precedence over church/hall venue names in location.
    presenter_text = _normalize_match_text(
        " ".join(str(event.get(field) or "") for field in ("source_name", "source_url"))
    )
    if _ARTS_VENUE_RE.search(presenter_text):
        return "Arts", "venue_rule", CLASSIFIER_VERSION

    # Tier 3: Community keyword matches across full event text.
    if _COMMUNITY_PATTERN.search(haystack):
        return "Community", "keyword_rule", CLASSIFIER_VERSION

    # Tier 4: Deterministic venue/organization fallback (Arts venues -> Arts, Sports/Aquatics venues -> Sports/Family), otherwise Community.
    venue_text = _normalize_match_text(
        " ".join(str(event.get(field) or "") for field in ("source_name", "source_url", "location"))
    )
    if _ARTS_VENUE_RE.search(venue_text):
        return "Arts", "venue_rule", CLASSIFIER_VERSION
    if _SPORTS_AQUATICS_VENUE_RE.search(venue_text):
        sub_category = "Family" if _FAMILY_CUE_RE.search(haystack) else "Sports"
        return sub_category, "venue_rule", CLASSIFIER_VERSION
    if _AFFINITY_PLACE_RE.search(venue_text) and _SPORTS_CUE_RE.search(haystack):
        return "Sports", "venue_rule", CLASSIFIER_VERSION
    return "Community", "default_community", CLASSIFIER_VERSION


def classify_event_hybrid(event, *, ollama_enabled=None, ollama_url=None, ollama_model=None, ollama_timeout=None):
    """Run Layer 1 deterministic rules and opt-in Layer 2 Ollama fallback for ambiguous events."""
    category, source, version = classify_category_with_meta(event)
    if source != "default_community":
        return category, source, version
    llm_result = classify_with_ollama(
        event,
        enabled=ollama_enabled,
        url=ollama_url,
        model=ollama_model,
        timeout=ollama_timeout,
    )
    return llm_result or (category, source, version)


def classify_category(event):
    """Classify an event into Arts, Community, Family, or Sports using title-first rules."""
    return classify_category_with_meta(event)[0]


def is_noise_or_non_event(title, description=""):
    """Return (True, reason) for empty placeholders, garbled text, or routine municipal utility/admin notices."""
    cleaned_title = re.sub(r"\s+", " ", str(title or "")).strip()
    if is_garbled_text(cleaned_title):
        return True, "noise: garbled text"
    if len(re.sub(r"[^a-zA-Z0-9]+", "", cleaned_title)) < 3:
        return True, "noise: placeholder"

    cleaned_desc = re.sub(r"\s+", " ", str(description or "")).strip()
    combined = f"{cleaned_title} {cleaned_desc}".strip()
    if _PLACEHOLDER_NOISE_RE.search(cleaned_title) or _PLACEHOLDER_NOISE_RE.search(combined):
        return True, "noise: placeholder"
    if _MUNICIPAL_UTILITY_ADMIN_NOISE_RE.search(combined):
        return True, "noise: municipal utility/admin notice"
    return False, None


def keep_event(event, now=None):
    """Return (keep?, reason) after checking required fields, blocklist, noise, and date."""
    for field in REQUIRED_FIELDS:
        if not isinstance(event.get(field), str) or not event[field].strip():
            return False, f"missing {field}"

    text = " ".join(
        str(event.get(field) or "") for field in ("title", "description")
    ).lower()
    for word in BLOCKED_WORDS:
        if word in text:
            return False, f"blocked word '{word}'"

    is_noise, noise_reason = is_noise_or_non_event(event.get("title"), event.get("description"))
    if is_noise:
        return False, noise_reason

    try:
        start = _as_utc(event["start_time"])
    except (TypeError, ValueError):
        return False, "invalid start_time"

    reference_now = now if now is not None else datetime.now(timezone.utc)
    if start <= reference_now:
        return False, "event is in the past"

    return True, "ok"
