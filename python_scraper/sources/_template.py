"""Stage 2 collector template for authorized Southeast Saskatchewan feeds.

Before enabling a new source:
  1. Confirm the feed is an open municipal/public feed or has a written partner agreement.
  2. Never target discoverestevan.com or estevan.gwevents.ca (blocked by PoliteFetcher).
  3. Prefer .ics or Schema.org JSON-LD endpoints over brittle CSS selectors.
"""

from python_scraper.parsers import parse_ics_events, parse_jsonld_events

NAME = "Example Municipal Calendar"
SOURCE_ID = "example-municipality-feed"
LICENSE_TYPE = "open_municipal_feed"  # or "written_partner_agreement"
FEED_URL = "https://example.org/events.ics"


def collect(fetcher):
    """Fetch an authorized feed politely and return raw parsed events."""
    body = fetcher.fetch_text(FEED_URL)
    if FEED_URL.lower().endswith(".ics") or "BEGIN:VCALENDAR" in body:
        return parse_ics_events(body, default_source_url=FEED_URL)
    return parse_jsonld_events(body, default_source_url=FEED_URL)
