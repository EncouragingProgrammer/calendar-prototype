"""Regional Venue, Town & First Nation Normalization Dictionary for Southeast Saskatchewan."""

import re

from python_scraper.parsers import clean_html_text

# Order "RM of Estevan" before "Estevan" so rural municipality names are not truncated.
KNOWN_MUNICIPALITIES = (
    "RM of Estevan",
    "Estevan",
    "Weyburn",
    "Macoun",
    "Bienfait",
    "Carlyle",
    "Oxbow",
    "Lampman",
    "Midale",
    "Stoughton",
    "Carnduff",
    "Alameda",
    "Torquay",
    "Benson",
    "Ocean Man First Nation",
    "Pheasant Rump Nakota First Nation",
    "White Bear First Nations",
)

# Aliases are checked before KNOWN_MUNICIPALITIES so e.g. "Carlyle Lake" routes
# to "White Bear First Nations" instead of "Carlyle".
MUNICIPALITY_ALIASES = (
    (
        "RM of Estevan",
        ("rm of estevan", "r.m. of estevan", "rural municipality of estevan"),
    ),
    (
        "Pheasant Rump Nakota First Nation",
        (
            "pheasant rump nakota first nation",
            "pheasant rump nakota nation",
            "pheasant rump first nation",
            "pheasant rump nakota",
            "pheasant rump",
        ),
    ),
    (
        "White Bear First Nations",
        (
            "white bear first nations",
            "white bear first nation",
            "white bear lake",
            "white bear band",
            "white bear",
            "bear claw casino",
            "bear claw hotel",
            "bear claw resort",
            "bear claw",
            "carlyle lake",
        ),
    ),
    (
        "Ocean Man First Nation",
        ("ocean man first nation", "ocean man band", "ocean man"),
    ),
)

# Ordered venue rules: Power Dodge Curling Centre MUST precede Power Dodge Arena.
VENUE_RULES = (
    (
        re.compile(
            r"\b(?:power\s+dodge\s+curling\s+(?:centre|center|club|rink)|"
            r"estevan\s+curling\s+(?:club|centre|center|rink))\b",
            re.IGNORECASE,
        ),
        "Power Dodge Curling Centre",
        "Estevan",
    ),
    (
        re.compile(
            r"\b(?:power\s+dodge\s+arena|power\s+dodge\s+ice\s+(?:centre|center)|"
            r"estevan\s+civic\s+auditorium|civic\s+auditorium)\b",
            re.IGNORECASE,
        ),
        "Power Dodge Arena",
        "Estevan",
    ),
    (
        re.compile(
            r"\b(?:access\s+communications\s+aquatic\s*(?:centre|center)?|"
            r"estevan\s+aquatic\s+(?:centre|center)|estevan\s+pool|"
            r"indoor\s+pool|lap\s+pool|leisure\s+pool|aquatic\s+(?:centre|center))\b",
            re.IGNORECASE,
        ),
        "Access Communications Aquatic Centre",
        "Estevan",
    ),
    (
        re.compile(
            r"\b(?:estevan\s+leisure\s+(?:centre|center|complex)|"
            r"city\s+of\s+estevan\s+leisure\s+(?:centre|center))\b",
            re.IGNORECASE,
        ),
        "Estevan Leisure Centre",
        "Estevan",
    ),
    (
        re.compile(r"\b(?:affinity\s+place|spectra\s+place)\b", re.IGNORECASE),
        "Affinity Place",
        "Estevan",
    ),
    (
        re.compile(r"\bsouris\s+valley\s+museum\b", re.IGNORECASE),
        "Souris Valley Museum",
        "Estevan",
    ),
    (
        re.compile(r"\b(?:estevan\s+)?orpheum\s+theat(?:re|er)\b", re.IGNORECASE),
        "Orpheum Theatre",
        "Estevan",
    ),
    (
        re.compile(r"\bestevan\s+arts?\s+council(?:\s+art\s+room)?\b", re.IGNORECASE),
        "Estevan Arts Council",
        "Estevan",
    ),
    (
        re.compile(
            r"\b(?:royal\s+canadian\s+legion\s*(?:br\.?|branch|#)\s*60|"
            r"estevan\s+legion(?:\s*(?:br\.?|branch|#)\s*60)?|"
            r"legion\s*(?:br\.?|branch|#)\s*60)\b",
            re.IGNORECASE,
        ),
        "Royal Canadian Legion Br. 60",
        "Estevan",
    ),
    (
        re.compile(r"\bestevan\s+public\s+library\b", re.IGNORECASE),
        "Estevan Public Library",
        "Estevan",
    ),
    (
        re.compile(r"\bestevan\s+art\s+gallery\s*(?:&|and)?\s*museum\b", re.IGNORECASE),
        "Estevan Art Gallery & Museum",
        "Estevan",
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
    (
        re.compile(
            r"\b(?:royal\s+canadian\s+legion\s*(?:br\.?|branch|#)\s*169|"
            r"bienfait\s+legion(?:\s*(?:br\.?|branch|#)\s*169)?)\b",
            re.IGNORECASE,
        ),
        "Bienfait Legion",
        "Bienfait",
    ),
    (
        re.compile(r"\bst\.?\s*paul'?s\s+united\s+church\b", re.IGNORECASE),
        "St. Paul's United Church",
        None,
    ),
    (
        re.compile(
            r"\b(?:whitecap\s+resources\s+(?:centre|center)|crescent\s+point\s+place)\b",
            re.IGNORECASE,
        ),
        "Whitecap Resources Centre",
        "Weyburn",
    ),
    (
        re.compile(r"\bcredit\s+union\s+spark\s+(?:centre|center)\b", re.IGNORECASE),
        "Credit Union Spark Centre",
        "Weyburn",
    ),
    (
        re.compile(r"\bweyburn\s+leisure\s+(?:centre|center)\b", re.IGNORECASE),
        "Weyburn Leisure Centre",
        "Weyburn",
    ),
    (
        re.compile(r"\bsignal\s+hill\s+arts\s+(?:centre|center)\b", re.IGNORECASE),
        "Signal Hill Arts Centre",
        "Weyburn",
    ),
    (
        re.compile(
            r"\b(?:royal\s+canadian\s+legion\s*(?:br\.?|branch|#)\s*47|"
            r"weyburn\s+legion(?:\s*(?:br\.?|branch|#)\s*47)?)\b",
            re.IGNORECASE,
        ),
        "Weyburn Legion",
        "Weyburn",
    ),
    (
        re.compile(r"\bbear\s+claw\s+(?:casino|hotel|casino\s*(?:&|and)\s*hotel)\b", re.IGNORECASE),
        "Bear Claw Casino & Hotel",
        "White Bear First Nations",
    ),
)

_COMPILED_ALIAS_PATTERNS = tuple(
    (
        canonical,
        tuple(
            re.compile(rf"(?<![a-z0-9]){re.escape(alias)}(?![a-z0-9])", re.IGNORECASE)
            for alias in sorted(aliases, key=len, reverse=True)
        ),
    )
    for canonical, aliases in MUNICIPALITY_ALIASES
)

_COMPILED_MUNI_PATTERNS = tuple(
    (known, re.compile(rf"(?<![a-z0-9]){re.escape(known)}(?![a-z0-9])", re.IGNORECASE))
    for known in KNOWN_MUNICIPALITIES
)


def _match_municipality_text(text):
    cleaned = clean_html_text(text)
    if not cleaned:
        return None
    for canonical, patterns in _COMPILED_ALIAS_PATTERNS:
        if any(pattern.search(cleaned) for pattern in patterns):
            return canonical
    for known, pattern in _COMPILED_MUNI_PATTERNS:
        if pattern.search(cleaned):
            return known
    return None


def _match_venue_rule(text):
    cleaned = clean_html_text(text)
    if not cleaned:
        return None, None
    for pattern, canonical_venue, venue_muni in VENUE_RULES:
        if pattern.search(cleaned):
            return canonical_venue, venue_muni
    return None, None


def normalize_venue_name(location=None, address=None):
    """Canonicalize known Southeast SK facility/venue names while keeping unknown venues intact."""
    raw_loc = clean_html_text(location)
    if raw_loc:
        canonical, _ = _match_venue_rule(raw_loc)
        return canonical or raw_loc
    raw_addr = clean_html_text(address)
    if raw_addr:
        canonical, _ = _match_venue_rule(raw_addr)
        return canonical
    return None


def resolve_municipality(
    municipality=None,
    location=None,
    address=None,
    title=None,
    description=None,
    *,
    prefer_text_over_default=False,
):
    """Resolve canonical Southeast Saskatchewan town or First Nation across explicit & text cues."""
    explicit = clean_html_text(municipality)
    explicit_resolved = None
    if explicit:
        explicit_resolved = _match_municipality_text(explicit) or explicit

    # When prefer_text_over_default is False and explicit municipality is set, honour it first
    # unless the explicit location explicitly specifies a known First Nation/venue override
    # like Bienfait Legion overriding an Estevan feed default.
    venue_from_loc, venue_muni = _match_venue_rule(
        " ".join(part for part in (clean_html_text(location), clean_html_text(address)) if part)
    )
    loc_addr_text = " ".join(
        part for part in (clean_html_text(location), clean_html_text(address)) if part
    )
    muni_from_loc_addr = _match_municipality_text(loc_addr_text)
    muni_from_title_desc = _match_municipality_text(
        " ".join(part for part in (clean_html_text(title), clean_html_text(description)) if part)
    )

    if prefer_text_over_default:
        return (
            muni_from_loc_addr
            or venue_muni
            or muni_from_title_desc
            or explicit_resolved
        )

    if explicit_resolved:
        # Preserve explicit municipality, except let specific location aliases like
        # Bienfait Legion or White Bear Lake override a generic parent city if needed?
        # Keep backward compatibility: if explicit municipality is explicitly set, return it,
        # unless it wasn't recognized and text yields a canonical municipality.
        if explicit_resolved in KNOWN_MUNICIPALITIES:
            return explicit_resolved
        return muni_from_loc_addr or venue_muni or explicit_resolved

    return muni_from_loc_addr or venue_muni or muni_from_title_desc


def normalize_venue_and_municipality(
    location=None,
    municipality=None,
    address=None,
    title=None,
    description=None,
    *,
    prefer_text_over_default=False,
):
    """Return (clean_venue, canonical_municipality) using the regional venue & town dictionary."""
    raw_loc = clean_html_text(location)
    raw_addr = clean_html_text(address)

    canonical_venue, venue_muni = _match_venue_rule(raw_loc)
    if not canonical_venue and not raw_loc and raw_addr:
        canonical_venue, venue_muni = _match_venue_rule(raw_addr)

    clean_location = canonical_venue or raw_loc
    resolved_muni = resolve_municipality(
        municipality=municipality,
        location=clean_location or raw_loc,
        address=raw_addr,
        title=title,
        description=description,
        prefer_text_over_default=prefer_text_over_default,
    )
    if not resolved_muni and venue_muni:
        resolved_muni = venue_muni
    return clean_location, resolved_muni
