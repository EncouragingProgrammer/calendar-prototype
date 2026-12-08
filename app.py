"""Flask web server and API for the Discover Estevan community calendar."""

# I now import the standard-library tools needed for safe timestamps and configuration.
import ipaddress
import io
import json
import os
import secrets
import sqlite3
from functools import wraps
from datetime import date, datetime, time, timedelta, timezone
from email.utils import parseaddr
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

# I now import Flask helpers for pages, JSON responses, request data, and error responses.
from dateutil.rrule import DAILY, MONTHLY, WEEKLY, FR, MO, SA, SU, TH, TU, WE, rrule
from flask import Flask, Response, abort, current_app, g, jsonify, request, send_file, session
from werkzeug.security import check_password_hash, generate_password_hash
from werkzeug.utils import secure_filename

# I now reuse the database module so the API and scraper share one persistence design.
import db
from scraper.run import run_collector
from scraper.sources import LIVE_SOURCES


EVENT_SELECT = """SELECT events.*,
                         communities.name AS community_name,
                         communities.region AS community_region,
                         communities.area_note AS community_area_note,
                         communities.is_primary_hub AS community_is_primary_hub
                  FROM events
                  LEFT JOIN communities ON communities.slug = events.community_slug"""
ORGANIZER_EVENT_FIELDS = (
    "title",
    "description",
    "start_time",
    "end_time",
    "location",
    "category",
    "source_url",
    "community_slug",
    "recurrence_frequency",
    "recurrence_interval",
    "recurrence_until",
    "recurrence_weekdays",
)
WEEKDAYS = {
    "MO": MO,
    "TU": TU,
    "WE": WE,
    "TH": TH,
    "FR": FR,
    "SA": SA,
    "SU": SU,
}
RECURRENCE_RULES = {"daily": DAILY, "weekly": WEEKLY, "monthly": MONTHLY}
MAX_RECURRENCE_DAYS = 366
MAX_FLYER_BYTES = 12_000_000
PRACTICAL_TAGS = {
    "free": "Free",
    "family-friendly": "Family-friendly",
    "accessibility": "Accessibility information",
}
SASKATCHEWAN_TZ = ZoneInfo("America/Regina")
FLYER_TYPES = {
    ".pdf": (b"%PDF-", "application/pdf"),
    ".png": (b"\x89PNG\r\n\x1a\n", "image/png"),
    ".jpg": (b"\xff\xd8\xff", "image/jpeg"),
    ".jpeg": (b"\xff\xd8\xff", "image/jpeg"),
    ".webp": (b"RIFF", "image/webp"),
}


def serialize_event(row, include_owner=False, include_review=False):
    """Convert an event row into the public API shape."""

    event = dict(row)
    try:
        stored_tags = json.loads(event.get("verified_tags") or "[]")
    except (TypeError, json.JSONDecodeError):
        stored_tags = []
    event["verified_tags"] = [
        tag for tag in stored_tags
        if isinstance(tag, str) and tag in PRACTICAL_TAGS
    ] if isinstance(stored_tags, list) else []
    if not include_review:
        event.pop("verified_tag_evidence", None)
    organizer_id = event.pop("organizer_id", None)
    if include_owner:
        event["organizer_id"] = organizer_id
    if str(event.get("source_url", "")).startswith("organizer://"):
        event["source_url"] = None
    event["coordinates_verified"] = bool(event.get("coordinates_verified"))
    if not event["coordinates_verified"]:
        event["latitude"] = None
        event["longitude"] = None
    community_slug = event.pop("community_slug")
    if community_slug is None:
        community = None
        for field in (
            "community_name",
            "community_region",
            "community_area_note",
            "community_is_primary_hub",
        ):
            event.pop(field)
    else:
        community = {
            "slug": community_slug,
            "name": event.pop("community_name"),
            "region": event.pop("community_region"),
            "area_note": event.pop("community_area_note"),
            "is_primary_hub": bool(event.pop("community_is_primary_hub")),
        }
    event["community"] = community
    return event


def _validated_flyer(upload):
    """Read an optional flyer after checking its size, extension, and file signature."""

    if upload is None or not upload.filename:
        return None, None
    filename = secure_filename(upload.filename)
    if not filename or len(filename) > 160:
        return None, "flyer filename is invalid or too long"
    extension = os.path.splitext(filename)[1].lower()
    expected = FLYER_TYPES.get(extension)
    if expected is None:
        return None, "flyer must be a PDF, PNG, JPG, JPEG, or WEBP file"

    content = upload.stream.read(MAX_FLYER_BYTES + 1)
    if not content:
        return None, "flyer file is empty"
    if len(content) > MAX_FLYER_BYTES:
        return None, "flyer must be 12 MB or smaller"
    signature, content_type = expected
    if not content.startswith(signature):
        return None, "flyer contents do not match the selected file type"
    if extension == ".webp" and content[8:12] != b"WEBP":
        return None, "flyer contents do not match the selected file type"
    return {
        "filename": filename,
        "content_type": content_type,
        "content": content,
    }, None


def _flyer_response(event_id, organizer_id=None):
    """Return a private attachment only to its event owner or an authenticated reviewer."""

    query = """SELECT flyers.filename, flyers.content_type, flyers.content
               FROM event_flyers AS flyers
               JOIN events ON events.id = flyers.event_id
               WHERE events.id = ?"""
    parameters = [event_id]
    if organizer_id is not None:
        query += " AND events.organizer_id = ?"
        parameters.append(organizer_id)
    with db.connect(current_app.config["DB_PATH"]) as connection:
        flyer = connection.execute(query, parameters).fetchone()
    if flyer is None:
        abort(404)

    response = send_file(
        io.BytesIO(flyer["content"]),
        mimetype=flyer["content_type"],
        as_attachment=True,
        download_name=flyer["filename"],
        max_age=0,
    )
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    return response


def organizer_required(function):
    """Require a verified organizer account on the local prototype."""

    @wraps(function)
    def wrapped(*args, **kwargs):
        if not is_local_request():
            return jsonify(error="organizer access is available from this computer only"), 403
        organizer_id = session.get("organizer_id")
        if not isinstance(organizer_id, int):
            return jsonify(error="organizer sign-in required"), 401
        with db.connect(current_app.config["DB_PATH"]) as connection:
            organizer = connection.execute(
                """SELECT id, organization_name, contact_name, email, status
                   FROM organizer_accounts WHERE id = ?""",
                [organizer_id],
            ).fetchone()
        if organizer is None or organizer["status"] != "verified":
            session.pop("organizer_id", None)
            return jsonify(error="verified organizer account required"), 403
        g.organizer = organizer
        return function(*args, **kwargs)

    return wrapped


def _validated_organizer_event(body, connection, current=None):
    """Validate an organizer's event form or return a JSON-ready error."""

    if not isinstance(body, dict):
        return None, "request body must be a JSON object"

    current = dict(current or {})
    title = body.get("title", current.get("title"))
    description = body.get("description", current.get("description") or "")
    start_time = body.get("start_time", current.get("start_time"))
    end_time = body.get("end_time", current.get("end_time"))
    location = body.get("location", current.get("location") or "")
    category = body.get("category", current.get("category") or "Community")
    community_slug = body.get("community_slug", current.get("community_slug"))
    source_url = body.get("source_url") or current.get("source_url") or ""

    if not isinstance(title, str) or not title.strip() or len(title.strip()) > 200:
        return None, "title is required and must be 200 characters or fewer"
    if not isinstance(description, str) or len(description) > 5000:
        return None, "description must be 5000 characters or fewer"
    if not isinstance(location, str) or len(location) > 300:
        return None, "location must be 300 characters or fewer"
    if not isinstance(category, str) or not category.strip() or len(category) > 80:
        return None, "category is required and must be 80 characters or fewer"
    if not isinstance(start_time, str):
        return None, "start_time must be an ISO date or local datetime"
    try:
        start = datetime.fromisoformat(start_time)
    except ValueError:
        return None, "start_time must be an ISO date or local datetime"
    if start.tzinfo is not None:
        return None, "use Saskatchewan local time without a timezone suffix"
    if end_time:
        if not isinstance(end_time, str):
            return None, "end_time must be an ISO date or local datetime"
        try:
            end = datetime.fromisoformat(end_time)
        except ValueError:
            return None, "end_time must be an ISO date or local datetime"
        if end.tzinfo is not None or end <= start:
            return None, "end_time must be after start_time in Saskatchewan local time"
    else:
        end_time = None

    if community_slug:
        if not isinstance(community_slug, str) or connection.execute(
            "SELECT 1 FROM communities WHERE slug = ?", [community_slug]
        ).fetchone() is None:
            return None, "community_slug must be a known community slug or null"
    else:
        community_slug = None

    if source_url and not isinstance(source_url, str):
        return None, "source_url must be an HTTP or HTTPS URL"
    if source_url.startswith("organizer://"):
        if source_url != current.get("source_url"):
            return None, "source_url must be an HTTP or HTTPS URL"
    elif source_url:
        try:
            parsed_url = urlsplit(source_url)
        except (TypeError, ValueError):
            return None, "source_url must be an HTTP or HTTPS URL"
        if (
            not isinstance(source_url, str)
            or parsed_url.scheme not in {"http", "https"}
            or not parsed_url.netloc
            or len(source_url) > 2000
        ):
            return None, "source_url must be an HTTP or HTTPS URL"
    else:
        source_url = current.get("source_url") or ""

    recurrence = body.get("recurrence")
    if recurrence is None:
        recurrence = {
            "frequency": current.get("recurrence_frequency"),
            "interval": current.get("recurrence_interval") or 1,
            "until": current.get("recurrence_until"),
            "weekdays": (
                current.get("recurrence_weekdays", "").split(",")
                if current.get("recurrence_weekdays")
                else []
            ),
        }
    if not isinstance(recurrence, dict):
        return None, "recurrence must be an object"
    frequency = recurrence.get("frequency") or None
    interval = recurrence.get("interval", 1)
    until = recurrence.get("until") or None
    weekdays = recurrence.get("weekdays", [])
    if frequency is None:
        interval = until = None
        weekdays = []
    else:
        if not isinstance(frequency, str) or frequency not in RECURRENCE_RULES:
            return None, "recurrence frequency must be daily, weekly, or monthly"
        if isinstance(interval, bool) or not isinstance(interval, int) or not 1 <= interval <= 4:
            return None, "recurrence interval must be between 1 and 4"
        if not isinstance(until, str):
            return None, "recurrence end date is required"
        try:
            recurrence_end = date.fromisoformat(until)
        except ValueError:
            return None, "recurrence end date must be an ISO date"
        start_date = start.date()
        if not start_date < recurrence_end <= start_date + timedelta(days=MAX_RECURRENCE_DAYS):
            return None, "recurrence end date must be within 366 days after the start"
        if not isinstance(weekdays, list) or any(
            not isinstance(day, str) or day not in WEEKDAYS for day in weekdays
        ):
            return None, "recurrence weekdays must be valid weekday codes"
        weekdays = sorted(set(weekdays), key=list(WEEKDAYS).index)
        if frequency == "weekly" and not weekdays:
            return None, "choose at least one weekday for weekly recurrence"
        if frequency != "weekly":
            weekdays = []

    return {
        "title": title.strip(),
        "description": description.strip() or None,
        "start_time": start_time,
        "end_time": end_time,
        "location": location.strip() or None,
        "category": category.strip(),
        "source_url": source_url,
        "community_slug": community_slug,
        "recurrence_frequency": frequency,
        "recurrence_interval": interval,
        "recurrence_until": until,
        "recurrence_weekdays": ",".join(weekdays) or None,
    }, None


def _event_values(row):
    return {field: row[field] for field in ORGANIZER_EVENT_FIELDS}


def _expand_event(row):
    """Expand a bounded organizer recurrence for public calendar consumers."""

    event = serialize_event(row)
    frequency = row["recurrence_frequency"]
    if not frequency:
        return [event]

    start_value = datetime.fromisoformat(row["start_time"])
    until_value = date.fromisoformat(row["recurrence_until"])
    until_datetime = datetime.combine(until_value, time.max)
    weekdays = [day for day in (row["recurrence_weekdays"] or "").split(",") if day]
    recurrence = rrule(
        RECURRENCE_RULES[frequency],
        interval=row["recurrence_interval"] or 1,
        dtstart=start_value,
        until=until_datetime,
        byweekday=[WEEKDAYS[day] for day in weekdays] or None,
    )
    starts = list(recurrence)
    if len(starts) > 367:
        raise ValueError("recurrence exceeded the supported occurrence limit")

    original_end = datetime.fromisoformat(row["end_time"]) if row["end_time"] else None
    duration = original_end - start_value if original_end else None
    date_only = "T" not in row["start_time"]
    events = []
    for occurrence in starts:
        item = dict(event)
        item["occurrence_id"] = f"{row['id']}:{occurrence.isoformat(timespec='minutes')}"
        item["start_time"] = occurrence.date().isoformat() if date_only else occurrence.isoformat(timespec="minutes")
        if duration:
            event_end = occurrence + duration
            item["end_time"] = event_end.date().isoformat() if date_only else event_end.isoformat(timespec="minutes")
        events.append(item)
    return events


def _approved_events(db_path, category="", query="", community_slug="", from_date=None,
                     to_date=None, tag="", event_id=None):
    """Return approved events using the same filtering and recurrence rules as the API."""

    sql = EVENT_SELECT + " WHERE events.status = 'approved'"
    parameters = []
    if event_id is not None:
        sql += " AND events.id = ?"
        parameters.append(event_id)
    if category:
        sql += " AND TRIM(events.category) = ? COLLATE NOCASE"
        parameters.append(category)
    if query:
        sql += """ AND (events.title LIKE ? OR events.description LIKE ?
                  OR events.location LIKE ?)"""
        search_value = f"%{query}%"
        parameters.extend([search_value, search_value, search_value])
    if community_slug:
        sql += " AND events.community_slug = ?"
        parameters.append(community_slug)
    sql += " ORDER BY events.start_time ASC, events.id ASC"

    with db.connect(db_path) as connection:
        rows = connection.execute(sql, parameters).fetchall()
    events = [
        event
        for row in rows
        for event in _expand_event(row)
    ]
    if from_date or to_date:
        events = [
            event for event in events
            if (from_date is None or event["start_time"][:10] >= from_date.isoformat())
            and (to_date is None or event["start_time"][:10] <= to_date.isoformat())
        ]
    if tag:
        events = [event for event in events if tag in event["verified_tags"]]
    return events


def _ical_text(value):
    """Escape text according to the iCalendar TEXT value rules."""

    return (
        str(value or "")
        .replace("\\", "\\\\")
        .replace("\r\n", "\n")
        .replace("\r", "\n")
        .replace("\n", "\\n")
        .replace(",", "\\,")
        .replace(";", "\\;")
    )


def _fold_ical_line(line):
    """Fold UTF-8 content lines to the iCalendar 75-octet limit."""

    folded = []
    current = ""
    for character in line:
        if current and len((current + character).encode("utf-8")) > 75:
            folded.append(current)
            current = " " + character
        else:
            current += character
    folded.append(current)
    return "\r\n".join(folded)


def _ical_time_line(name, value):
    """Convert a stored local/date-only event time into a valid iCalendar property."""

    if not value:
        return None
    if "T" not in value:
        parsed_date = date.fromisoformat(value)
        return f"{name};VALUE=DATE:{parsed_date:%Y%m%d}"
    parsed_time = datetime.fromisoformat(value)
    if parsed_time.tzinfo is None:
        parsed_time = parsed_time.replace(tzinfo=SASKATCHEWAN_TZ)
    utc_time = parsed_time.astimezone(timezone.utc)
    return f"{name}:{utc_time:%Y%m%dT%H%M%SZ}"


def _ical_event_lines(event):
    start_value = event.get("start_time")
    start_date_only = bool(start_value and "T" not in start_value)
    uid_time = str(start_value or "").replace("-", "").replace(":", "")
    lines = [
        "BEGIN:VEVENT",
        f"UID:{event.get('id')}-{uid_time}@discover-estevan.local",
        f"DTSTAMP:{datetime.now(timezone.utc):%Y%m%dT%H%M%SZ}",
        f"SUMMARY:{_ical_text(event.get('title'))}",
    ]
    start_line = _ical_time_line("DTSTART", start_value)
    if start_line:
        lines.append(start_line)
    end_value = event.get("end_time")
    if start_date_only and start_value:
        start_date = date.fromisoformat(start_value)
        end_date = date.fromisoformat(end_value) if end_value and "T" not in end_value else start_date
        if end_date < start_date:
            end_date = start_date
        lines.append(f"DTEND;VALUE=DATE:{end_date + timedelta(days=1):%Y%m%d}")
    elif end_value:
        end_line = _ical_time_line("DTEND", end_value)
        if end_line and ";VALUE=DATE:" not in end_line:
            lines.append(end_line)
    if event.get("description"):
        lines.append(f"DESCRIPTION:{_ical_text(event['description'])}")
    if event.get("location"):
        lines.append(f"LOCATION:{_ical_text(event['location'])}")
    source_url = event.get("source_url")
    if source_url:
        parsed_url = urlsplit(source_url)
        if parsed_url.scheme.lower() in {"http", "https"} and parsed_url.netloc:
            lines.append(f"URL:{source_url}")
    lines.append(f"STATUS:{'CANCELLED' if event.get('event_state') == 'cancelled' else 'CONFIRMED'}")
    lines.append("END:VEVENT")
    return lines


def _calendar_response(events, filename):
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Discover Estevan//Community Calendar//EN",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
    ]
    for event in events:
        lines.extend(_ical_event_lines(event))
    lines.append("END:VCALENDAR")
    content = "\r\n".join(_fold_ical_line(line) for line in lines) + "\r\n"
    response = Response(content, content_type="text/calendar")
    response.headers["Content-Disposition"] = f'attachment; filename="{filename}"'
    response.headers["Cache-Control"] = "public, max-age=300"
    return response


def is_local_request():
    """Return whether the request originated from a loopback address."""

    try:
        return ipaddress.ip_address(request.remote_addr).is_loopback
    except (TypeError, ValueError):
        return False


def reviewer_required(function):
    """Restrict reviewer actions to authenticated requests from the local machine."""

    @wraps(function)
    def wrapped(*args, **kwargs):
        if not is_local_request():
            return jsonify(error="reviewer actions are available from this computer only"), 403
        if not session.get("reviewer_authenticated"):
            return jsonify(error="reviewer sign-in required"), 401
        return function(*args, **kwargs)

    return wrapped


def create_app(test_config=None):
    """Create a Flask application that can run locally or inside automated tests."""

    # I now create the app with the existing public folder as its static web root.
    application = Flask(__name__, static_folder="public", static_url_path="")

    # I now keep configuration in one place and allow tests or deployments to override it.
    application.config.from_mapping(
        DB_PATH=db.get_db_path(),
        JSON_SORT_KEYS=False,
        SECRET_KEY=os.environ.get("CALENDAR_SECRET_KEY") or secrets.token_urlsafe(32),
        REVIEW_PASSWORD=os.environ.get(
            "CALENDAR_REVIEW_PASSWORD", "local-review-pass"
        ),
        MAX_CONTENT_LENGTH=MAX_FLYER_BYTES + 128_000,
        SESSION_COOKIE_HTTPONLY=True,
        SESSION_COOKIE_SAMESITE="Lax",
    )
    if test_config:
        application.config.update(test_config)

    @application.errorhandler(413)
    def request_too_large(_error):
        return jsonify(error="request exceeds the 12 MB flyer upload limit"), 413

    # I now initialize the local SQLite schema before the first request can use it.
    db.init_db(application.config["DB_PATH"])

    @application.get("/")
    def home():
        # I now serve the public calendar page from the same origin as the API.
        return application.send_static_file("index.html")

    @application.get("/health")
    def health():
        # I now provide a small endpoint that makes local startup checks easy.
        return jsonify(status="ok", service="discover-estevan-calendar")

    @application.get("/api/categories")
    def list_categories():
        status = request.args.get("status", "approved").strip().lower()
        if status not in {"pending", "approved", "rejected"}:
            return jsonify(error="status must be pending, approved, or rejected"), 400
        if status != "approved":
            response = _reviewer_access_error()
            if response is not None:
                return response

        with db.connect(application.config["DB_PATH"]) as connection:
            rows = connection.execute(
                """SELECT DISTINCT TRIM(category) AS category
                   FROM events
                   WHERE status = ? AND category IS NOT NULL AND TRIM(category) <> ''
                   ORDER BY category COLLATE NOCASE ASC""",
                [status],
            ).fetchall()
        return jsonify([row["category"] for row in rows])

    @application.get("/api/reviewer/session")
    def reviewer_session():
        if not is_local_request():
            return jsonify(error="reviewer sign-in is available from this computer only"), 403
        return jsonify(authenticated=bool(session.get("reviewer_authenticated")))

    @application.post("/api/reviewer/login")
    def reviewer_login():
        if not is_local_request():
            return jsonify(error="reviewer sign-in is available from this computer only"), 403

        body = request.get_json(silent=True)
        if not isinstance(body, dict) or not isinstance(body.get("password"), str):
            return jsonify(error="password is required"), 400
        if not secrets.compare_digest(
            body["password"], str(application.config["REVIEW_PASSWORD"])
        ):
            return jsonify(error="invalid password"), 401

        session.clear()
        session["reviewer_authenticated"] = True
        return jsonify(authenticated=True)

    @application.post("/api/reviewer/logout")
    def reviewer_logout():
        if not is_local_request():
            return jsonify(error="reviewer sign-out is available from this computer only"), 403
        session.clear()
        return jsonify(authenticated=False)

    @application.post("/api/organizer/register")
    def organizer_register():
        if not is_local_request():
            return jsonify(error="organizer registration is available from this computer only"), 403
        body = request.get_json(silent=True)
        if not isinstance(body, dict):
            return jsonify(error="request body must be a JSON object"), 400
        organization_name = body.get("organization_name")
        contact_name = body.get("contact_name")
        email = body.get("email")
        password = body.get("password")
        if not isinstance(organization_name, str) or not organization_name.strip() or len(organization_name.strip()) > 160:
            return jsonify(error="organization_name is required and must be 160 characters or fewer"), 400
        if not isinstance(contact_name, str) or not contact_name.strip() or len(contact_name.strip()) > 120:
            return jsonify(error="contact_name is required and must be 120 characters or fewer"), 400
        if not isinstance(email, str) or len(email.strip()) > 254:
            return jsonify(error="a valid email address is required"), 400
        parsed_email = parseaddr(email.strip())[1]
        if parsed_email != email.strip() or "@" not in parsed_email or "." not in parsed_email.rsplit("@", 1)[-1]:
            return jsonify(error="a valid email address is required"), 400
        if not isinstance(password, str) or not 12 <= len(password) <= 1024:
            return jsonify(error="password must be between 12 and 1024 characters"), 400

        try:
            with db.connect(application.config["DB_PATH"]) as connection:
                cursor = connection.execute(
                    """INSERT INTO organizer_accounts
                       (organization_name, contact_name, email, password_hash)
                       VALUES (?, ?, ?, ?)""",
                    [
                        organization_name.strip(),
                        contact_name.strip(),
                        parsed_email.lower(),
                        generate_password_hash(password),
                    ],
                )
        except sqlite3.IntegrityError:
            return jsonify(error="an organizer account already uses that email"), 409
        return jsonify(
            ok=True,
            organizer_id=cursor.lastrowid,
            status="pending",
            message="Registration submitted for local reviewer verification.",
        ), 201

    @application.get("/api/organizer/session")
    def organizer_session():
        if not is_local_request():
            return jsonify(error="organizer sign-in is available from this computer only"), 403
        organizer_id = session.get("organizer_id")
        if not isinstance(organizer_id, int):
            return jsonify(authenticated=False)
        with db.connect(application.config["DB_PATH"]) as connection:
            organizer = connection.execute(
                """SELECT id, organization_name, contact_name, email, status
                   FROM organizer_accounts WHERE id = ?""",
                [organizer_id],
            ).fetchone()
        if organizer is None:
            session.clear()
            return jsonify(authenticated=False)
        if organizer["status"] != "verified":
            session.pop("organizer_id", None)
            return jsonify(authenticated=False)
        return jsonify(authenticated=True, organizer=dict(organizer))

    @application.post("/api/organizer/login")
    def organizer_login():
        if not is_local_request():
            return jsonify(error="organizer sign-in is available from this computer only"), 403
        body = request.get_json(silent=True)
        if not isinstance(body, dict):
            return jsonify(error="request body must be a JSON object"), 400
        email = body.get("email")
        password = body.get("password")
        if not isinstance(email, str) or not isinstance(password, str):
            return jsonify(error="email and password are required"), 400
        with db.connect(application.config["DB_PATH"]) as connection:
            organizer = connection.execute(
                "SELECT * FROM organizer_accounts WHERE email = ? COLLATE NOCASE",
                [email.strip()],
            ).fetchone()
        if organizer is None or not check_password_hash(organizer["password_hash"], password):
            return jsonify(error="invalid email or password"), 401
        if organizer["status"] != "verified":
            return jsonify(error="organizer account is awaiting reviewer verification or is inactive"), 403
        session.clear()
        session["organizer_id"] = organizer["id"]
        return jsonify(
            authenticated=True,
            organizer={
                "id": organizer["id"],
                "organization_name": organizer["organization_name"],
                "contact_name": organizer["contact_name"],
                "email": organizer["email"],
                "status": organizer["status"],
            },
        )

    @application.post("/api/organizer/logout")
    def organizer_logout():
        if not is_local_request():
            return jsonify(error="organizer sign-out is available from this computer only"), 403
        session.clear()
        return jsonify(authenticated=False)

    @application.get("/api/reviewer/organizers")
    @reviewer_required
    def list_organizer_applications():
        status = request.args.get("status", "pending").strip().lower()
        if status not in {"pending", "verified", "rejected", "suspended"}:
            return jsonify(error="status must be pending, verified, rejected, or suspended"), 400
        with db.connect(application.config["DB_PATH"]) as connection:
            rows = connection.execute(
                """SELECT id, organization_name, contact_name, email, status,
                          created_at, verified_at
                   FROM organizer_accounts WHERE status = ?
                   ORDER BY created_at ASC, id ASC""",
                [status],
            ).fetchall()
        return jsonify([dict(row) for row in rows])

    @application.patch("/api/reviewer/organizers/<int:organizer_id>")
    @reviewer_required
    def review_organizer_application(organizer_id):
        body = request.get_json(silent=True)
        if not isinstance(body, dict) or body.get("status") not in {"verified", "rejected", "suspended"}:
            return jsonify(error="status must be verified, rejected, or suspended"), 400
        status = body["status"]
        verified_at = datetime.now(timezone.utc).isoformat(timespec="seconds") if status == "verified" else None
        with db.connect(application.config["DB_PATH"]) as connection:
            result = connection.execute(
                """UPDATE organizer_accounts
                   SET status = ?, verified_at = ?
                   WHERE id = ? AND status IN ('pending', 'verified', 'suspended')""",
                [status, verified_at, organizer_id],
            )
            if result.rowcount == 0:
                exists = connection.execute(
                    "SELECT 1 FROM organizer_accounts WHERE id = ?", [organizer_id]
                ).fetchone()
                if exists is None:
                    abort(404)
                return jsonify(error="rejected accounts cannot be changed"), 409
            organizer = connection.execute(
                """SELECT id, organization_name, contact_name, email, status,
                          created_at, verified_at
                   FROM organizer_accounts WHERE id = ?""",
                [organizer_id],
            ).fetchone()
        return jsonify(ok=True, organizer=dict(organizer))

    @application.get("/api/reviewer/organizer-requests")
    @reviewer_required
    def list_organizer_event_requests():
        status = request.args.get("status", "pending").strip().lower()
        if status not in {"pending", "approved", "rejected"}:
            return jsonify(error="status must be pending, approved, or rejected"), 400
        with db.connect(application.config["DB_PATH"]) as connection:
            rows = connection.execute(
                """SELECT requests.*, events.title AS current_title,
                          events.start_time AS current_start_time,
                          events.status AS event_status,
                          organizers.organization_name
                   FROM organizer_event_requests AS requests
                   JOIN events ON events.id = requests.event_id
                   JOIN organizer_accounts AS organizers ON organizers.id = requests.organizer_id
                   WHERE requests.status = ?
                   ORDER BY requests.submitted_at ASC, requests.id ASC""",
                [status],
            ).fetchall()
        results = []
        for row in rows:
            item = dict(row)
            item["proposed"] = json.loads(item.pop("proposed_json"))
            results.append(item)
        return jsonify(results)

    @application.get("/api/organizer/events")
    @organizer_required
    def list_organizer_events():
        with db.connect(application.config["DB_PATH"]) as connection:
            event_rows = connection.execute(
                EVENT_SELECT.replace(
                    "SELECT events.*,",
                    """SELECT events.*,
                              EXISTS(SELECT 1 FROM event_flyers
                                     WHERE event_id = events.id) AS has_flyer,""",
                )
                + " WHERE events.organizer_id = ? ORDER BY events.start_time DESC, events.id DESC",
                [g.organizer["id"]],
            ).fetchall()
            request_rows = connection.execute(
                """SELECT id, event_id, request_type, status, reviewer_notes,
                          submitted_at, resolved_at
                   FROM organizer_event_requests
                   WHERE organizer_id = ?
                   ORDER BY submitted_at DESC, id DESC""",
                [g.organizer["id"]],
            ).fetchall()
        return jsonify(
            events=[serialize_event(row, include_owner=True) for row in event_rows],
            requests=[dict(row) for row in request_rows],
        )

    @application.post("/api/organizer/events")
    @organizer_required
    def create_organizer_event():
        flyer = None
        if request.mimetype == "multipart/form-data":
            try:
                body = json.loads(request.form.get("event", ""))
            except json.JSONDecodeError:
                return jsonify(error="event must contain valid JSON"), 400
            flyer, flyer_error = _validated_flyer(request.files.get("flyer"))
            if flyer_error:
                return jsonify(error=flyer_error), 400
        else:
            body = request.get_json(silent=True)

        with db.connect(application.config["DB_PATH"]) as connection:
            values, error = _validated_organizer_event(body, connection)
            if error:
                return jsonify(error=error), 400
            if not values["source_url"]:
                values["source_url"] = f"organizer://{g.organizer['id']}/{secrets.token_urlsafe(16)}"
            try:
                cursor = connection.execute(
                    """INSERT INTO events
                       (title, description, start_time, end_time, location, category,
                        source_name, source_url, community_slug, organizer_id,
                        recurrence_frequency, recurrence_interval, recurrence_until,
                        recurrence_weekdays, status)
                       VALUES (:title, :description, :start_time, :end_time, :location,
                               :category, :source_name, :source_url, :community_slug,
                               :organizer_id, :recurrence_frequency, :recurrence_interval,
                               :recurrence_until, :recurrence_weekdays, 'pending')""",
                    {
                        **values,
                        "source_name": g.organizer["organization_name"],
                        "organizer_id": g.organizer["id"],
                    },
                )
                if flyer:
                    connection.execute(
                        """INSERT INTO event_flyers
                           (event_id, filename, content_type, content)
                           VALUES (?, ?, ?, ?)""",
                        [
                            cursor.lastrowid,
                            flyer["filename"],
                            flyer["content_type"],
                            flyer["content"],
                        ],
                    )
            except sqlite3.IntegrityError:
                return jsonify(error="an event with the same source, title, and start already exists"), 409
            row = connection.execute(
                EVENT_SELECT + " WHERE events.id = ?", [cursor.lastrowid]
            ).fetchone()
        event = serialize_event(row, include_owner=True)
        event["has_flyer"] = flyer is not None
        return jsonify(ok=True, event=event), 201

    @application.get("/api/organizer/events/<int:event_id>/flyer")
    @organizer_required
    def organizer_event_flyer(event_id):
        return _flyer_response(event_id, g.organizer["id"])

    @application.get("/api/reviewer/events/<int:event_id>/flyer")
    @reviewer_required
    def reviewer_event_flyer(event_id):
        return _flyer_response(event_id)

    @application.post("/api/organizer/events/<int:event_id>/requests")
    @organizer_required
    def create_organizer_event_request(event_id):
        body = request.get_json(silent=True)
        if not isinstance(body, dict) or body.get("type") not in {"edit", "cancellation"}:
            return jsonify(error="type must be edit or cancellation"), 400
        with db.connect(application.config["DB_PATH"]) as connection:
            event = connection.execute(
                """SELECT * FROM events
                   WHERE id = ? AND organizer_id = ?""",
                [event_id, g.organizer["id"]],
            ).fetchone()
            if event is None:
                abort(404)
            if event["status"] != "approved" or event["event_state"] != "scheduled":
                return jsonify(error="only approved, scheduled events can be changed"), 409
            pending = connection.execute(
                """SELECT 1 FROM organizer_event_requests
                   WHERE event_id = ? AND status = 'pending'""",
                [event_id],
            ).fetchone()
            if pending:
                return jsonify(error="this event already has a request awaiting review"), 409

            values, error = _validated_organizer_event(body, connection, event)
            if error:
                return jsonify(error=error), 400
            request_type = body["type"]
            if request_type == "edit" and values == _event_values(event):
                return jsonify(error="the edit request does not change any event fields"), 400
            try:
                cursor = connection.execute(
                    """INSERT INTO organizer_event_requests
                       (event_id, organizer_id, request_type, proposed_json)
                       VALUES (?, ?, ?, ?)""",
                    [
                        event_id,
                        g.organizer["id"],
                        request_type,
                        json.dumps(values, sort_keys=True),
                    ],
                )
            except sqlite3.IntegrityError:
                return jsonify(error="this event already has a request awaiting review"), 409
        return jsonify(ok=True, request_id=cursor.lastrowid, status="pending"), 201

    @application.get("/api/organizer/events/<int:event_id>/history")
    @organizer_required
    def organizer_event_history(event_id):
        with db.connect(application.config["DB_PATH"]) as connection:
            exists = connection.execute(
                "SELECT 1 FROM events WHERE id = ? AND organizer_id = ?",
                [event_id, g.organizer["id"]],
            ).fetchone()
            if exists is None:
                abort(404)
            rows = connection.execute(
                """SELECT id, request_id, change_type, decision, previous_json,
                          proposed_json, reviewer_notes, created_at
                   FROM organizer_event_revisions
                   WHERE event_id = ? ORDER BY id DESC""",
                [event_id],
            ).fetchall()
        history = []
        for row in rows:
            item = dict(row)
            item["previous"] = json.loads(item.pop("previous_json"))
            item["proposed"] = json.loads(item.pop("proposed_json"))
            history.append(item)
        return jsonify(history)

    @application.post("/api/reviewer/organizer-requests/<int:request_id>/review")
    @reviewer_required
    def review_organizer_event_request(request_id):
        body = request.get_json(silent=True)
        if not isinstance(body, dict) or body.get("status") not in {"approved", "rejected"}:
            return jsonify(error="status must be approved or rejected"), 400
        notes = body.get("notes", "")
        if not isinstance(notes, str) or len(notes) > 2000:
            return jsonify(error="notes must be 2000 characters or fewer"), 400

        resolved_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
        with db.connect(application.config["DB_PATH"]) as connection:
            event_request = connection.execute(
                """SELECT * FROM organizer_event_requests
                   WHERE id = ? AND status = 'pending'""",
                [request_id],
            ).fetchone()
            if event_request is None:
                exists = connection.execute(
                    "SELECT 1 FROM organizer_event_requests WHERE id = ?", [request_id]
                ).fetchone()
                if exists is None:
                    abort(404)
                return jsonify(error="request has already been reviewed"), 409
            event = connection.execute(
                "SELECT * FROM events WHERE id = ?", [event_request["event_id"]]
            ).fetchone()
            if event is None:
                abort(404)
            if (
                body["status"] == "approved"
                and (event["status"] != "approved" or event["event_state"] != "scheduled")
            ):
                return jsonify(error="only active approved events can receive changes"), 409
            previous = {**_event_values(event), "event_state": event["event_state"]}
            proposed = json.loads(event_request["proposed_json"])
            revision_proposed = {
                **proposed,
                "event_state": (
                    "cancelled"
                    if body["status"] == "approved"
                    and event_request["request_type"] == "cancellation"
                    else event["event_state"]
                ),
            }
            if body["status"] == "approved":
                if event_request["request_type"] == "edit":
                    try:
                        connection.execute(
                            """UPDATE events SET title = :title, description = :description,
                                      start_time = :start_time, end_time = :end_time,
                                      location = :location, category = :category,
                                      source_url = :source_url, community_slug = :community_slug,
                                      recurrence_frequency = :recurrence_frequency,
                                      recurrence_interval = :recurrence_interval,
                                      recurrence_until = :recurrence_until,
                                      recurrence_weekdays = :recurrence_weekdays
                               WHERE id = :event_id""",
                            {**proposed, "event_id": event["id"]},
                        )
                    except sqlite3.IntegrityError:
                        return jsonify(error="approved edit conflicts with another event"), 409
                else:
                    connection.execute(
                        "UPDATE events SET event_state = 'cancelled' WHERE id = ?",
                        [event["id"]],
                    )
            connection.execute(
                """UPDATE organizer_event_requests
                   SET status = ?, reviewer_notes = ?, resolved_at = ?
                   WHERE id = ?""",
                [body["status"], notes.strip() or None, resolved_at, request_id],
            )
            connection.execute(
                """INSERT INTO organizer_event_revisions
                   (event_id, request_id, organizer_id, change_type, decision,
                    previous_json, proposed_json, reviewer_notes)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                [
                    event["id"],
                    request_id,
                    event_request["organizer_id"],
                    event_request["request_type"],
                    body["status"],
                    json.dumps(previous, sort_keys=True),
                    json.dumps(revision_proposed, sort_keys=True),
                    notes.strip() or None,
                ],
            )
        return jsonify(ok=True, request_id=request_id, status=body["status"], resolved_at=resolved_at)

    @application.get("/api/events")
    def list_events():
        # I now read optional filters while keeping approved events as the safe public default.
        status = request.args.get("status", "approved").strip().lower()
        category = request.args.get("category", "").strip()
        query = request.args.get("q", "").strip()
        community_slug = request.args.get("community", "").strip()
        from_value = request.args.get("from", "").strip()
        to_value = request.args.get("to", "").strip()
        tag = request.args.get("tag", "").strip()

        # I now reject unsupported workflow states instead of returning ambiguous data.
        if status not in {"pending", "approved", "rejected"}:
            return jsonify(error="status must be pending, approved, or rejected"), 400
        if status != "approved":
            response = _reviewer_access_error()
            if response is not None:
                return response
        if tag and tag not in PRACTICAL_TAGS:
            return jsonify(error="tag must be free, family-friendly, or accessibility"), 400

        try:
            from_date = date.fromisoformat(from_value) if from_value else None
            to_date = date.fromisoformat(to_value) if to_value else None
        except ValueError:
            return jsonify(error="from and to must use YYYY-MM-DD dates"), 400
        if (
            (from_date and from_date.isoformat() != from_value)
            or (to_date and to_date.isoformat() != to_value)
        ):
            return jsonify(error="from and to must use YYYY-MM-DD dates"), 400
        if from_date and to_date and from_date > to_date:
            return jsonify(error="from must be on or before to"), 400

        if community_slug:
            with db.connect(application.config["DB_PATH"]) as connection:
                community = connection.execute(
                    "SELECT 1 FROM communities WHERE slug = ?", [community_slug]
                ).fetchone()
            if community is None:
                return jsonify(error="community must be a known community slug"), 400

        if status == "approved":
            return jsonify(_approved_events(
                application.config["DB_PATH"],
                category=category,
                query=query,
                community_slug=community_slug,
                from_date=from_date,
                to_date=to_date,
                tag=tag,
            ))

        # I now build a parameterized query so search text cannot become SQL code.
        select = EVENT_SELECT
        select = select.replace(
            "SELECT events.*,",
            """SELECT events.*,
                      EXISTS(SELECT 1 FROM event_flyers
                             WHERE event_id = events.id) AS has_flyer,""",
        )
        sql = select + " WHERE events.status = ?"
        parameters = [status]
        if category:
            sql += " AND TRIM(events.category) = ? COLLATE NOCASE"
            parameters.append(category)
        if query:
            sql += """ AND (events.title LIKE ? OR events.description LIKE ?
                      OR events.location LIKE ?)"""
            search_value = f"%{query}%"
            parameters.extend([search_value, search_value, search_value])
        if community_slug:
            sql += " AND events.community_slug = ?"
            parameters.append(community_slug)
        sql += " ORDER BY events.start_time ASC, events.id ASC"

        # I now read the filtered rows and convert SQLite rows into JSON dictionaries.
        with db.connect(application.config["DB_PATH"]) as connection:
            rows = connection.execute(sql, parameters).fetchall()
        events = []
        for row in rows:
            events.append(serialize_event(row, include_review=True))
        if from_date or to_date:
            events = [
                event
                for event in events
                if (from_date is None or event["start_time"][:10] >= from_date.isoformat())
                and (to_date is None or event["start_time"][:10] <= to_date.isoformat())
            ]
        if tag:
            events = [event for event in events if tag in event["verified_tags"]]
        return jsonify(events)

    @application.get("/events.ics")
    def export_filtered_calendar():
        category = request.args.get("category", "").strip()
        query = request.args.get("q", "").strip()
        community_slug = request.args.get("community", "").strip()
        from_value = request.args.get("from", "").strip()
        to_value = request.args.get("to", "").strip()
        tag = request.args.get("tag", "").strip()
        if tag and tag not in PRACTICAL_TAGS:
            return jsonify(error="tag must be free, family-friendly, or accessibility"), 400
        try:
            from_date = date.fromisoformat(from_value) if from_value else None
            to_date = date.fromisoformat(to_value) if to_value else None
        except ValueError:
            return jsonify(error="from and to must use YYYY-MM-DD dates"), 400
        if (
            (from_date and from_date.isoformat() != from_value)
            or (to_date and to_date.isoformat() != to_value)
        ):
            return jsonify(error="from and to must use YYYY-MM-DD dates"), 400
        if from_date and to_date and from_date > to_date:
            return jsonify(error="from must be on or before to"), 400
        if community_slug:
            with db.connect(application.config["DB_PATH"]) as connection:
                community = connection.execute(
                    "SELECT 1 FROM communities WHERE slug = ?", [community_slug]
                ).fetchone()
            if community is None:
                return jsonify(error="community must be a known community slug"), 400
        events = _approved_events(
            application.config["DB_PATH"],
            category=category,
            query=query,
            community_slug=community_slug,
            from_date=from_date,
            to_date=to_date,
            tag=tag,
        )
        return _calendar_response(events, "discover-estevan-filtered.ics")

    @application.get("/events/<int:event_id>.ics")
    def export_event_calendar(event_id):
        events = _approved_events(application.config["DB_PATH"], event_id=event_id)
        if not events:
            abort(404)
        return _calendar_response(events, f"discover-estevan-event-{event_id}.ics")

    @application.get("/api/communities")
    def list_communities():
        # Return the canonical choices so clients can use valid community slugs.
        with db.connect(application.config["DB_PATH"]) as connection:
            rows = connection.execute(
                """SELECT slug, name, region, area_note, is_primary_hub
                   FROM communities
                   ORDER BY is_primary_hub DESC, name COLLATE NOCASE ASC"""
            ).fetchall()
        return jsonify(
            [
                {**dict(row), "is_primary_hub": bool(row["is_primary_hub"])}
                for row in rows
            ]
        )

    @application.get("/api/reviewer/map-events")
    @reviewer_required
    def list_reviewer_map_events():
        with db.connect(application.config["DB_PATH"]) as connection:
            rows = connection.execute(
                """SELECT events.id, events.title, events.start_time, events.location,
                          events.community_slug,
                          events.latitude, events.longitude, events.coordinates_verified,
                          communities.name AS community_name
                   FROM events
                   LEFT JOIN communities ON communities.slug = events.community_slug
                   WHERE events.status = 'approved' AND events.event_state = 'scheduled'
                   ORDER BY events.start_time ASC, events.id ASC"""
            ).fetchall()
        return jsonify(
            [
                {
                    **dict(row),
                    "latitude": row["latitude"] if row["coordinates_verified"] else None,
                    "longitude": row["longitude"] if row["coordinates_verified"] else None,
                    "coordinates_verified": bool(row["coordinates_verified"]),
                }
                for row in rows
            ]
        )

    @application.patch("/api/reviewer/map-events/<int:event_id>")
    @reviewer_required
    def update_reviewer_map_event(event_id):
        body = request.get_json(silent=True)
        if (
            not isinstance(body, dict)
            or "latitude" not in body
            or "longitude" not in body
        ):
            return jsonify(error="latitude and longitude are required"), 400

        latitude = body["latitude"]
        longitude = body["longitude"]
        if latitude is None and longitude is None:
            verified = 0
        else:
            if (
                isinstance(latitude, bool)
                or not isinstance(latitude, (int, float))
                or not -90 <= latitude <= 90
                or isinstance(longitude, bool)
                or not isinstance(longitude, (int, float))
                or not -180 <= longitude <= 180
            ):
                return jsonify(error="coordinates must be valid latitude/longitude values"), 400
            if body.get("verified") is not True:
                return jsonify(error="confirm that the exact event location was verified"), 400
            verified = 1

        with db.connect(application.config["DB_PATH"]) as connection:
            event = connection.execute(
                "SELECT status, event_state FROM events WHERE id = ?", [event_id]
            ).fetchone()
            if event is None:
                abort(404)
            if event["status"] != "approved" or event["event_state"] != "scheduled":
                return jsonify(error="only active approved events can be mapped"), 409
            connection.execute(
                """UPDATE events
                   SET latitude = ?, longitude = ?, coordinates_verified = ?
                   WHERE id = ?""",
                [latitude, longitude, verified, event_id],
            )
            row = connection.execute(
                EVENT_SELECT + " WHERE events.id = ?", [event_id]
            ).fetchone()
        return jsonify(ok=True, event=serialize_event(row))

    @application.get("/api/events/<int:event_id>")
    def get_event(event_id):
        # I now look up one event by its numeric identifier.
        with db.connect(application.config["DB_PATH"]) as connection:
            row = connection.execute(
                EVENT_SELECT + " WHERE events.id = ?", [event_id]
            ).fetchone()

        # I now use a normal 404 response when the requested event does not exist.
        if row is None:
            abort(404)
        if row["status"] != "approved":
            response = _reviewer_access_error()
            if response is not None:
                return response
        return jsonify(serialize_event(row))

    @application.patch("/api/events/<int:event_id>/community")
    @reviewer_required
    def assign_event_community(event_id):
        body = request.get_json(silent=True)
        if not isinstance(body, dict) or "community_slug" not in body:
            return jsonify(error="community_slug is required"), 400

        community_slug = body["community_slug"]
        if community_slug is not None and not isinstance(community_slug, str):
            return jsonify(error="community_slug must be a known community slug or null"), 400

        with db.connect(application.config["DB_PATH"]) as connection:
            if community_slug is not None:
                community = connection.execute(
                    "SELECT 1 FROM communities WHERE slug = ?", [community_slug]
                ).fetchone()
                if community is None:
                    return jsonify(error="community_slug must be a known community slug"), 400

            result = connection.execute(
                """UPDATE events SET community_slug = ?
                   WHERE id = ? AND status IN ('pending', 'approved')""",
                [community_slug, event_id],
            )
            if result.rowcount == 0:
                existing = connection.execute(
                    "SELECT status FROM events WHERE id = ?", [event_id]
                ).fetchone()
                if existing is None:
                    abort(404)
                return jsonify(error="community can only be changed for pending or approved events"), 409

            row = connection.execute(
                EVENT_SELECT + " WHERE events.id = ?", [event_id]
            ).fetchone()
        return jsonify(ok=True, event=serialize_event(row))

    @application.patch("/api/reviewer/events/<int:event_id>/tags")
    @reviewer_required
    def set_verified_event_tags(event_id):
        body = request.get_json(silent=True)
        if not isinstance(body, dict) or not isinstance(body.get("tags"), list):
            return jsonify(error="tags must be a list"), 400
        if any(not isinstance(tag, str) or tag not in PRACTICAL_TAGS for tag in body["tags"]):
            return jsonify(error="tags may contain only free, family-friendly, or accessibility"), 400
        tags = list(dict.fromkeys(body["tags"]))
        evidence = body.get("evidence", "")
        if not isinstance(evidence, str):
            return jsonify(error="evidence must be a string"), 400
        evidence = evidence.strip()
        if len(evidence) > 500:
            return jsonify(error="evidence must be 500 characters or fewer"), 400
        if tags and not evidence:
            return jsonify(error="evidence is required when verifying practical tags"), 400

        with db.connect(application.config["DB_PATH"]) as connection:
            existing = connection.execute(
                "SELECT status FROM events WHERE id = ?", [event_id]
            ).fetchone()
            if existing is None:
                abort(404)
            if existing["status"] == "rejected":
                return jsonify(error="practical tags can only be set for pending or approved events"), 409
            connection.execute(
                """UPDATE events SET verified_tags = ?, verified_tag_evidence = ?
                   WHERE id = ?""",
                [json.dumps(tags), evidence or None, event_id],
            )
            row = connection.execute(
                EVENT_SELECT.replace(
                    "SELECT events.*,",
                    """SELECT events.*,
                              EXISTS(SELECT 1 FROM event_flyers
                                     WHERE event_id = events.id) AS has_flyer,""",
                ) + " WHERE events.id = ?",
                [event_id],
            ).fetchone()
        return jsonify(ok=True, event=serialize_event(row, include_review=True))

    @application.post("/api/events/<int:event_id>/review")
    @reviewer_required
    def review_event(event_id):
        # I now require a JSON object so malformed review requests fail clearly.
        body = request.get_json(silent=True)
        if not isinstance(body, dict):
            return jsonify(error="request body must be a JSON object"), 400

        # I now validate the only workflow transitions allowed by the review contract.
        status = body.get("status")
        if status not in {"approved", "rejected"}:
            return jsonify(error="status must be approved or rejected"), 400

        # I now validate optional notes so unexpected values are not stored as text accidentally.
        notes = body.get("notes")
        if notes is not None and not isinstance(notes, str):
            return jsonify(error="notes must be a string when provided"), 400
        if isinstance(notes, str) and len(notes) > 2000:
            return jsonify(error="notes must be 2000 characters or fewer"), 400

        # I now record a timezone-aware UTC timestamp for an auditable decision.
        reviewed_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
        with db.connect(application.config["DB_PATH"]) as connection:
            result = connection.execute(
                """UPDATE events
                   SET status = ?, review_notes = ?, reviewed_at = ?
                   WHERE id = ?""",
                [status, notes, reviewed_at, event_id],
            )

        # I now return 404 when a reviewer submits an unknown event identifier.
        if result.rowcount == 0:
            abort(404)
        return jsonify(ok=True, event_id=event_id, status=status, reviewed_at=reviewed_at)

    @application.post("/api/collector/run")
    @reviewer_required
    def run_collection():
        result = run_collector(
            path=application.config["DB_PATH"],
            sources=LIVE_SOURCES,
        )
        return jsonify(result)

    @application.errorhandler(404)
    def not_found(error):
        # I now return JSON for missing API resources while preserving HTML page behavior.
        if request.path.startswith("/api/"):
            return jsonify(error="resource not found"), 404
        return error

    return application


def _reviewer_access_error():
    """Return an auth error for private event APIs, or None for a local reviewer."""

    if not is_local_request():
        return jsonify(error="reviewer actions are available from this computer only"), 403
    if not session.get("reviewer_authenticated"):
        return jsonify(error="reviewer sign-in required"), 401
    return None


# I now expose a default application object for Flask tools and simple imports.
app = create_app()


if __name__ == "__main__":
    # I now read host and port settings so each computer can choose its local server address.
    host = os.environ.get("CALENDAR_HOST", "127.0.0.1")
    port = int(os.environ.get("CALENDAR_PORT", "3000"))
    debug = os.environ.get("CALENDAR_DEBUG", "0").lower() in {"1", "true", "yes"}

    # I now start Flask only when this file is executed directly.
    app.run(host=host, port=port, debug=debug)
