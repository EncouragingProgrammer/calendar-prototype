"""Stage 1 offline fixture collector using Schema.org JSON-LD and RFC 5545 .ics fixtures."""

from pathlib import Path

from python_scraper.parsers import parse_ics_events, parse_jsonld_events

NAME = "Stage 1 Southeast SK Fixtures"
SOURCE_ID = "stage1-fixtures"
LICENSE_TYPE = "open_municipal_feed"

_FIXTURES_DIR = Path(__file__).resolve().parent.parent / "fixtures"


def collect(fetcher=None):
    """Parse offline HTML JSON-LD and iCalendar fixtures without network calls."""
    del fetcher
    html_text = (_FIXTURES_DIR / "sample_events.html").read_text(encoding="utf-8")
    ics_text = (_FIXTURES_DIR / "sample_events.ics").read_text(encoding="utf-8")

    html_events = parse_jsonld_events(
        html_text, default_source_url="https://example.org/se-sk/fixtures.html"
    )
    ics_events = parse_ics_events(
        ics_text, default_source_url="https://example.org/se-sk/fixtures.ics"
    )
    return html_events + ics_events
