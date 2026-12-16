"""Normalization and deduplication helpers matching the Express API contract."""

from datetime import datetime, timedelta, timezone
import hashlib
import json
import re
import urllib.parse

from python_scraper.filters import classify_event_hybrid, extract_event_status
from python_scraper.parsers import normalize_province_code
from python_scraper.text_quality import (
    build_pdf_fallback_description,
    build_pdf_fallback_title,
    is_garbled_text,
    sanitize_extracted_text,
)
from python_scraper.venues import (
    KNOWN_MUNICIPALITIES,
    normalize_venue_and_municipality,
    resolve_municipality,
)

REGINA_TZ = timezone(timedelta(hours=-6), name="America/Regina")

_STATUS_PREFIX_RE = re.compile(
    r"^\s*(?:[\[\(]\s*(?:cancelled|canceled|postponed|rescheduled)\s*[\]\)]|"
    r"(?:cancelled|canceled|postponed|rescheduled)\s*[:\-–—])\s*",
    re.IGNORECASE,
)
_STATUS_SUFFIX_RE = re.compile(
    r"\s*(?:[\[\(]\s*(?:cancelled|canceled|postponed|rescheduled)\s*[\]\)]|"
    r"[:\-–—]\s*(?:cancelled|canceled|postponed|rescheduled))\s*$",
    re.IGNORECASE,
)


def normalize_municipality(municipality=None, location=None, address=None, title=None, description=None):
    """Resolve canonical Southeast Saskatchewan municipality name when present."""
    return resolve_municipality(
        municipality=municipality,
        location=location,
        address=address,
        title=title,
        description=description,
    )


def normalize_local_datetime(value):
    """Convert an ISO 8601 date/datetime string into YYYY-MM-DDTHH:MM (America/Regina)."""
    if not isinstance(value, str) or not value.strip():
        return value
    raw = value.strip()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", raw):
        return f"{raw}T00:00"
    space_match = re.fullmatch(r"(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})(?::\d{2})?", raw)
    if space_match:
        return f"{space_match.group(1)}T{space_match.group(2)}"
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?", raw):
        return raw[:16]
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return raw
    if parsed.tzinfo is None:
        return parsed.strftime("%Y-%m-%dT%H:%M")
    return parsed.astimezone(REGINA_TZ).strftime("%Y-%m-%dT%H:%M")


def canonical_token(value):
    """Canonicalize text identically to services/validation.js canonicalToken()."""
    cleaned = _STATUS_PREFIX_RE.sub("", str(value or ""))
    cleaned = _STATUS_SUFFIX_RE.sub("", cleaned)
    return re.sub(r"[^a-z0-9]+", " ", cleaned.lower()).strip()


def compute_dedup_fingerprint(title, municipality=None, location=None, start_time=""):
    """Return SHA-256 fingerprint matching services/validation.js computeDedupFingerprint()."""
    canon_title = canonical_token(title)
    canon_place = canonical_token(municipality or location or "")
    start_minute = str(start_time or "")[:16]
    payload = f"{canon_title}|{canon_place}|{start_minute}".encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def compute_content_hash(title, start_time="", municipality=None, location=None):
    """Return SHA-256 content_hash matching services/validation.js computeContentHash()."""
    canon_title = canonical_token(title)
    start_minute = str(start_time or "").strip()[:16]
    canon_place = canonical_token(municipality or location or "")
    payload = f"{canon_title}|{start_minute}|{canon_place}".encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def serialize_raw_payload(raw, source_name=None, external_source_id=None):
    """Serialize original scraped fields to JSON so classification/parsing can re-run offline."""
    fields = (
        "title", "description", "start_time", "end_time", "location", "address",
        "municipality", "category", "categories", "source_name", "source_url",
        "external_source_id", "external_uid", "event_status", "rrule",
        "photo_url", "image_url", "image", "contact_name", "virtual_url", "attendance_mode", "source_meta",
    )
    snapshot = {}
    for field in fields:
        if field in raw and raw.get(field) is not None:
            snapshot[field] = raw.get(field)
    if source_name and "source_name" not in snapshot:
        snapshot["source_name"] = source_name
    if external_source_id and "external_source_id" not in snapshot:
        snapshot["external_source_id"] = external_source_id
    return json.dumps(snapshot, ensure_ascii=False)[:50000]


def _coerce_photo_candidate(value, source_url=None):
    if isinstance(value, list):
        for item in value:
            resolved = _coerce_photo_candidate(item, source_url=source_url)
            if resolved:
                return resolved
        return None
    if isinstance(value, dict):
        for key in ("url", "contentUrl", "src"):
            if value.get(key):
                resolved = _coerce_photo_candidate(value.get(key), source_url=source_url)
                if resolved:
                    return resolved
        return None
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    if not trimmed or trimmed.lower().startswith(("data:", "javascript:", "mailto:")):
        return None
    if re.fullmatch(r"/uploads/[A-Za-z0-9._-]+", trimmed):
        return trimmed
    if trimmed.startswith("//"):
        if source_url and source_url.lower().startswith(("http://", "https://")):
            scheme = urllib.parse.urlparse(source_url).scheme or "https"
            trimmed = f"{scheme}:{trimmed}"
        else:
            return None
    elif not trimmed.lower().startswith(("http://", "https://")):
        if source_url and source_url.lower().startswith(("http://", "https://")):
            trimmed = urllib.parse.urljoin(source_url, trimmed)
        else:
            return None
    parsed = urllib.parse.urlparse(trimmed)
    if parsed.scheme.lower() in {"http", "https"} and parsed.netloc:
        return trimmed[:2000]
    return None


def _resolve_photo_url(raw, source_url=None):
    for key in ("photo_url", "image_url", "image", "thumbnail_url"):
        resolved = _coerce_photo_candidate(raw.get(key), source_url=source_url)
        if resolved:
            return resolved
    return None


def normalize_event(raw, source_name, external_source_id=None, license_type="open_municipal_feed"):
    """Normalize a parsed raw event dict for POST /api/ingest."""
    source_meta = raw.get("source_meta") if isinstance(raw.get("source_meta"), dict) else {}
    raw_source_url = (raw.get("source_url") or "").strip()
    pdf_url = str(source_meta.get("pdf_url") or raw_source_url or "").strip()
    is_pdf_source = (
        raw_source_url.lower().split("?", 1)[0].endswith(".pdf")
        or bool(source_meta.get("pdf_url"))
    )

    event_status, cleaned_title = extract_event_status(
        raw.get("title"),
        raw.get("description"),
        structured_status=raw.get("event_status") or raw.get("eventStatus"),
    )

    start_time = normalize_local_datetime(raw.get("start_time"))
    end_time = normalize_local_datetime(raw.get("end_time")) if raw.get("end_time") else None
    address = (raw.get("address") or "").strip() or None
    location, municipality = normalize_venue_and_municipality(
        location=raw.get("location"),
        municipality=raw.get("municipality"),
        address=address,
        title=cleaned_title or raw.get("title"),
        description=raw.get("description"),
    )
    virtual_url = (raw.get("virtual_url") or "").strip() or None
    attendance_mode = (raw.get("attendance_mode") or "").strip().lower()
    if attendance_mode not in {"offline", "online", "mixed"}:
        attendance_mode = "online" if virtual_url and not address else "offline"

    province_code = normalize_province_code(raw.get("province_code"), default="SK")
    photo_url = _resolve_photo_url(raw, source_url=raw_source_url)
    contact_name = (raw.get("contact_name") or "").strip() or None
    effective_license = raw.get("license_type") or license_type

    resolved_title = cleaned_title or raw.get("title")
    description = (raw.get("description") or "").strip() or None
    if is_pdf_source:
        title_is_garbled = bool(resolved_title and is_garbled_text(resolved_title))
        desc_is_garbled = bool(description and is_garbled_text(description))
        if title_is_garbled:
            resolved_title = build_pdf_fallback_title(
                pdf_url=pdf_url or raw_source_url,
                venue=location,
                municipality=municipality,
                source_name=source_name,
            )
            if not description or desc_is_garbled:
                description = build_pdf_fallback_description(
                    venue=location or source_name,
                    pdf_url=pdf_url or raw_source_url,
                )
        elif desc_is_garbled:
            description = build_pdf_fallback_description(
                venue=location or source_name,
                pdf_url=pdf_url or raw_source_url,
            )
        else:
            resolved_title = sanitize_extracted_text(resolved_title) or resolved_title
            if description:
                description = sanitize_extracted_text(description) or description

    category, classification_source, classifier_version = classify_event_hybrid({
        **raw,
        "title": resolved_title,
        "description": description,
        "location": location,
        "municipality": municipality,
        "source_name": source_name,
        "license_type": effective_license,
    })

    normalized = {
        "title": resolved_title,
        "description": description,
        "start_time": start_time,
        "end_time": end_time,
        "location": location,
        "address": address,
        "municipality": municipality,
        "province_code": province_code,
        "attendance_mode": attendance_mode,
        "virtual_url": virtual_url,
        "photo_url": photo_url,
        "contact_name": contact_name,
        "category": category,
        "classification_source": classification_source,
        "classifier_version": classifier_version,
        "category_locked": 0,
        "event_status": event_status,
        "rrule": (raw.get("rrule") or "").strip() or None,
        "timezone": (raw.get("timezone") or "America/Regina").strip(),
        "source_name": source_name,
        "source_url": raw_source_url,
        "external_source_id": raw.get("external_source_id") or external_source_id,
        "external_uid": raw.get("external_uid"),
        "license_type": effective_license,
        "raw_payload_json": serialize_raw_payload(raw, source_name, external_source_id),
        "content_hash": compute_content_hash(
            resolved_title or "",
            start_time,
            municipality,
            location,
        ),
        "dedup_fingerprint": compute_dedup_fingerprint(
            resolved_title or "",
            municipality,
            location,
            start_time,
        ),
    }
    return normalized
