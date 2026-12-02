"""Normalization and deduplication helpers matching the Express API contract."""

from datetime import datetime, timedelta, timezone
import hashlib
import re

from python_scraper.filters import classify_category, extract_event_status
from python_scraper.parsers import (
    KNOWN_MUNICIPALITIES,
    extract_municipality,
    normalize_province_code,
)

REGINA_TZ = timezone(timedelta(hours=-6), name="America/Regina")

_STATUS_PREFIX_RE = re.compile(
    r"^\s*(?:\[(?:cancelled|canceled|postponed|rescheduled)\]|"
    r"(?:cancelled|canceled|postponed|rescheduled)\s*[:\-–—])\s*",
    re.IGNORECASE,
)


def normalize_municipality(municipality=None, location=None, address=None):
    """Resolve canonical Southeast Saskatchewan municipality name when present."""
    return extract_municipality(municipality, location, address)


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
    return re.sub(r"[^a-z0-9]+", " ", cleaned.lower()).strip()


def compute_dedup_fingerprint(title, municipality=None, location=None, start_time=""):
    """Return SHA-256 fingerprint matching services/validation.js computeDedupFingerprint()."""
    canon_title = canonical_token(title)
    canon_place = canonical_token(municipality or location or "")
    start_minute = str(start_time or "")[:16]
    payload = f"{canon_title}|{canon_place}|{start_minute}".encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def normalize_event(raw, source_name, external_source_id=None, license_type="open_municipal_feed"):
    """Normalize a parsed raw event dict for POST /api/ingest."""
    extracted_status, cleaned_title = extract_event_status(
        raw.get("title"), raw.get("description")
    )
    explicit_status = (raw.get("event_status") or "").strip().lower()
    event_status = (
        explicit_status
        if explicit_status in {"scheduled", "cancelled", "postponed", "rescheduled"}
        else extracted_status
    )

    start_time = normalize_local_datetime(raw.get("start_time"))
    end_time = normalize_local_datetime(raw.get("end_time")) if raw.get("end_time") else None
    municipality = normalize_municipality(
        raw.get("municipality"), raw.get("location"), raw.get("address")
    )
    virtual_url = (raw.get("virtual_url") or "").strip() or None
    attendance_mode = (raw.get("attendance_mode") or "").strip().lower()
    if attendance_mode not in {"offline", "online", "mixed"}:
        attendance_mode = "online" if virtual_url and not raw.get("address") else "offline"

    province_code = normalize_province_code(raw.get("province_code"), default="SK")
    location = (raw.get("location") or "").strip() or None
    address = (raw.get("address") or "").strip() or None
    photo_url = (raw.get("photo_url") or "").strip() or None
    if photo_url and not photo_url.startswith(("http://", "https://")):
        photo_url = None
    contact_name = (raw.get("contact_name") or "").strip() or None
    effective_license = raw.get("license_type") or license_type
    category = classify_category({
        **raw,
        "title": cleaned_title,
        "source_name": source_name,
        "license_type": effective_license,
    })

    normalized = {
        "title": cleaned_title or raw.get("title"),
        "description": (raw.get("description") or "").strip() or None,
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
        "event_status": event_status,
        "rrule": (raw.get("rrule") or "").strip() or None,
        "timezone": (raw.get("timezone") or "America/Regina").strip(),
        "source_name": source_name,
        "source_url": (raw.get("source_url") or "").strip(),
        "external_source_id": raw.get("external_source_id") or external_source_id,
        "external_uid": raw.get("external_uid"),
        "license_type": effective_license,
        "dedup_fingerprint": compute_dedup_fingerprint(
            cleaned_title or raw.get("title") or "",
            municipality,
            location,
            start_time,
        ),
    }
    return normalized
