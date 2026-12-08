# Discover Estevan Community Calendar

This repository contains a portable Python backend for a community event calendar. It collects candidate events, validates them, stores them in SQLite, sends them to a human review queue, and publishes only approved events.

The backend is a local demonstration prototype. Reviewer sign-in and collection controls are intended for loopback testing only; this is not production-ready until production-grade identity, HTTPS, backups, monitoring, accessibility testing, and source agreements are in place.

## What is included

```text
app.py                    Flask web server and API
db.py                     Portable SQLite connection and persistence helpers
data/schema.sql           Database schema
data/sample_news_page.html Offline demonstration source
scraper/run.py            Collection pipeline
scraper/filters.py        Automatic quality checks
scraper/sources/          Isolated source adapters
public/                   Calendar, event, and review web pages
tests/test_backend.py     Standard-library backend tests
docs/API.md               Frontend/backend API contract
```

## Run on Windows

Open PowerShell in the repository folder:

```powershell
py -3 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
python app.py
```

If PowerShell blocks activation, run the commands with the virtual-environment interpreter directly:

```powershell
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe app.py
```

Open the review queue at <http://127.0.0.1:3000/review.html>, sign in with `local-review-pass`, then select **Run Collector Now**. Set `CALENDAR_REVIEW_PASSWORD` to use a different local test password.

## Run on macOS or Linux

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
python app.py
```

Open these pages:

- Public calendar: <http://127.0.0.1:3000/>
- Review queue: <http://127.0.0.1:3000/review.html>
- Health check: <http://127.0.0.1:3000/health>

The server stops with `Ctrl+C`.

## Run the tests

```powershell
python -m unittest discover -s tests -p "test_*.py" -v
```

The tests use a temporary SQLite database and do not modify the local `calendar.db`.

## Configuration

The default database is `calendar.db` in the repository. Optional environment variables are available:

| Variable | Default | Purpose |
|---|---|---|
| `CALENDAR_DB_PATH` | `calendar.db` | Store SQLite elsewhere |
| `CALENDAR_HOST` | `127.0.0.1` | Choose the server host |
| `CALENDAR_PORT` | `3000` | Choose the server port |
| `CALENDAR_DEBUG` | `0` | Enable Flask debug mode locally |
| `CALENDAR_REVIEW_PASSWORD` | `local-review-pass` | Local reviewer sign-in password |
| `CALENDAR_SECRET_KEY` | generated at startup | Flask session signing key |

Example:

```powershell
$env:CALENDAR_PORT = "5050"
python app.py
```

## Event workflow

1. A local reviewer signs in at `/review.html` and clicks **Run Collector Now** (or runs `python -m scraper.run` from a terminal).
2. `scraper/filters.py` rejects incomplete, blocked, malformed, or past events.
3. Valid events are stored as `pending`.
4. The reviewer checks each event and approves or rejects it.
5. The public calendar requests `status=approved` events only.

The Python API also provides `/api/communities` and an optional exact `community` filter for regional coverage. The live test adapter reads the Estevan Events iCalendar feed, which includes Estevan and some nearby events; it is not a feed for every registered community. Imported events stay pending. Community values remain unassigned unless a source explicitly provides them; the backend never derives them from venue text or the broader region. The feed is for local testing only; obtain permission before republishing its content elsewhere. See `docs/API.md` for source details and the canonical Southeast Saskatchewan registry.

Before adding a real source, check its terms of use and `robots.txt`. Prefer official RSS, iCalendar, or partner feeds, and always preserve the original source link.

## Organizer portal

Open <http://127.0.0.1:3000/organizer.html> to register an organization or sign in. Registrations stay pending until a local reviewer verifies the organization in the review queue. Passwords are stored as hashes; this prototype does not send verification or password-reset email.

Verified organizers can submit one-time or daily, weekly, and monthly events (recurrence is limited to one year), review their past and upcoming submissions, and request edits or cancellations. Submissions and changes are not published until a reviewer approves them. Approved cancellations remain visible on the public calendar with a cancellation label. Each reviewed edit or cancellation is retained in the event's revision history. Organizer access, like reviewer access, is restricted to the local computer.

## OCR and local sources

The collector includes the Southeast Regional Library events page and the City of Estevan aquatic schedule alongside the Estevan Events calendar feed. Library listings and schedule occurrences enter the same pending-review queue; the library page may have no current event cards. The aquatic schedule is published as an image, so it requires the Tesseract OCR executable in addition to the Python packages installed from `requirements.txt`.

On Windows, install Tesseract OCR. The extractor auto-detects the standard `C:\Program Files\Tesseract-OCR\tesseract.exe` location; for a custom installation, set `TESSERACT_CMD` to the full executable path or add its folder to `PATH`. In Command Prompt, add it for the current window with `set "PATH=%PATH%;C:\Program Files\Tesseract-OCR"`; in PowerShell, use `$env:Path += ';C:\Program Files\Tesseract-OCR'`. Verify with `tesseract --version`. If the executable cannot be found, the aquatic source reports an error while the other configured sources can still run. The PDF/image extraction helpers use embedded text when readable and OCR as a fallback; PDF and document sizes are bounded.

There is no direct Royal Canadian Legion collector. The official local Legion page points to Facebook, whose automated-collection policy requires express written permission. The existing Estevan Events feed may include Legion events, but it is not a Legion-specific collector. Do not collect directly from Facebook until permission is obtained.
