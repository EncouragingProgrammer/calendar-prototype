"""Shared settings for the calendar backend, scraper and Golden West submitter.

Settings come from environment variables. A .env file in the repo folder is
loaded first when python-dotenv is installed. Copy .env.example to .env to start.
"""

import os
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parent

try:
    from dotenv import load_dotenv
except ImportError:  # python-dotenv is optional. Real environment variables still work.
    load_dotenv = None

if load_dotenv:
    load_dotenv(ROOT / ".env")

MIN_SUBMIT_DELAY_SECONDS = 2.0


def _text(name, default=""):
    return (os.environ.get(name) or "").strip() or default


def _flag(name, default):
    value = _text(name)
    if not value:
        return default
    return value.lower() in {"1", "true", "yes", "on"}


def _number(name, default):
    value = _text(name)
    try:
        return float(value) if value else default
    except ValueError as error:
        raise RuntimeError(f"{name} must be a number, got {value!r}") from error


@dataclass(frozen=True)
class GWEventsSettings:
    base_url: str
    email: str
    password: str = field(repr=False)  # never printed in logs
    dry_run: bool
    dry_run_dir: Path
    submit_delay_seconds: float
    user_agent: str

    def require_login(self):
        """Stop early with a clear message when the login details are missing."""
        missing = [name for name, value in (
            ("GWEVENTS_EMAIL", self.email),
            ("GWEVENTS_PASSWORD", self.password),
        ) if not value]
        if missing:
            raise RuntimeError("Missing settings in .env: " + ", ".join(missing))


def calendar_api_url():
    """Where the JavaScript web app is running. The scraper sends events there."""
    return _text("CALENDAR_API_URL", "http://127.0.0.1:3000").rstrip("/")


def ingest_token():
    """Shared secret the scraper uses to send events. Must match the web app's INGEST_TOKEN."""
    return os.environ.get("INGEST_TOKEN", "").strip()


def scraper_user_agent():
    return _text("SCRAPER_USER_AGENT", "SoutheastCollege-CSI-CalendarBot/0.1")


def gwevents_settings():
    dry_run_dir = Path(_text("GWEVENTS_DRY_RUN_DIR", "output/gwevents_dry_run"))
    if not dry_run_dir.is_absolute():
        dry_run_dir = ROOT / dry_run_dir
    return GWEventsSettings(
        base_url=_text("GWEVENTS_BASE_URL", "https://estevan.gwevents.ca").rstrip("/"),
        email=_text("GWEVENTS_EMAIL"),
        password=os.environ.get("GWEVENTS_PASSWORD", ""),
        # Dry run is the default. Posting for real must be switched on on purpose.
        dry_run=_flag("GWEVENTS_DRY_RUN", True),
        dry_run_dir=dry_run_dir,
        submit_delay_seconds=max(MIN_SUBMIT_DELAY_SECONDS, _number("GWEVENTS_SUBMIT_DELAY_SECONDS", 5.0)),
        user_agent=scraper_user_agent(),
    )
