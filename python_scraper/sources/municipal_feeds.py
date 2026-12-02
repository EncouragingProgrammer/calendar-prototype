"""Reusable Stage 2 feed collectors for verified Southeast Saskatchewan municipal & community feeds."""

import json
import os
from pathlib import Path

from python_scraper.parsers import parse_ics_events, parse_jsonld_events

REGIONAL_MUNICIPALITIES = (
    "Estevan",
    "Weyburn",
    "Bienfait",
    "Macoun",
    "Ocean Man First Nation",
)


class FeedSource:
    """Polite collector for a verified municipal, library, recreation, or community feed."""

    def __init__(
        self,
        *,
        name,
        source_id,
        municipality,
        feed_url,
        license_type="open_municipal_feed",
        feed_type="auto",
        enabled=False,
    ):
        self.NAME = name
        self.SOURCE_ID = source_id
        self.MUNICIPALITY = municipality
        self.FEED_URL = feed_url
        self.LICENSE_TYPE = license_type
        self.FEED_TYPE = feed_type
        self.ENABLED = bool(enabled)

    def collect(self, fetcher):
        """Fetch an authorized feed politely and parse Schema.org JSON-LD or RFC 5545 .ics events."""
        if not self.ENABLED or not self.FEED_URL:
            return []
        body = fetcher.fetch_text(self.FEED_URL)
        kind = (self.FEED_TYPE or "auto").lower()
        if kind == "ics" or (
            kind == "auto"
            and (
                self.FEED_URL.lower().split("?", 1)[0].endswith(".ics")
                or "BEGIN:VCALENDAR" in body
            )
        ):
            events = parse_ics_events(body, default_source_url=self.FEED_URL)
        else:
            events = parse_jsonld_events(body, default_source_url=self.FEED_URL)

        if self.MUNICIPALITY:
            for item in events:
                if not item.get("municipality"):
                    item["municipality"] = self.MUNICIPALITY
        return events


# Standard regional source slots across the five Southeast Saskatchewan communities.
# Each slot stays disabled by default until an operator supplies a verified live feed URL
# in a deployment JSON config (--sources-config / SCRAPER_SOURCES_CONFIG).
DEFAULT_REGIONAL_SLOTS = (
    {
        "source_id": "estevan-municipal-rec",
        "name": "City of Estevan Municipal & Recreation Calendar",
        "municipality": "Estevan",
        "license_type": "open_municipal_feed",
        "feed_type": "auto",
        "feed_url": "",
        "enabled": False,
    },
    {
        "source_id": "estevan-public-library",
        "name": "Estevan Public Library Programs",
        "municipality": "Estevan",
        "license_type": "open_municipal_feed",
        "feed_type": "auto",
        "feed_url": "",
        "enabled": False,
    },
    {
        "source_id": "weyburn-municipal-rec",
        "name": "City of Weyburn Community & Recreation Schedule",
        "municipality": "Weyburn",
        "license_type": "open_municipal_feed",
        "feed_type": "auto",
        "feed_url": "",
        "enabled": False,
    },
    {
        "source_id": "weyburn-public-library",
        "name": "Weyburn Public Library Events",
        "municipality": "Weyburn",
        "license_type": "open_municipal_feed",
        "feed_type": "auto",
        "feed_url": "",
        "enabled": False,
    },
    {
        "source_id": "bienfait-community",
        "name": "Town of Bienfait Community & Arena Schedule",
        "municipality": "Bienfait",
        "license_type": "open_municipal_feed",
        "feed_type": "auto",
        "feed_url": "",
        "enabled": False,
    },
    {
        "source_id": "macoun-community-library",
        "name": "Village of Macoun & Library Programs",
        "municipality": "Macoun",
        "license_type": "open_municipal_feed",
        "feed_type": "auto",
        "feed_url": "",
        "enabled": False,
    },
    {
        "source_id": "ocean-man-first-nation",
        "name": "Ocean Man First Nation Community & Cultural Events",
        "municipality": "Ocean Man First Nation",
        "license_type": "written_partner_agreement",
        "feed_type": "auto",
        "feed_url": "",
        "enabled": False,
    },
)


DEFAULT_LOCAL_CONFIG_PATH = Path(__file__).resolve().parent / "sources.json"


def inspect_feed_sources(config_path=None):
    """Resolve and inspect configured feeds from config_path, SCRAPER_SOURCES_CONFIG, or local sources.json."""
    explicit_path = config_path or os.environ.get("SCRAPER_SOURCES_CONFIG")
    if explicit_path:
        path = Path(explicit_path)
        if not path.exists():
            raise FileNotFoundError(f"Sources config file not found: {path}")
    elif DEFAULT_LOCAL_CONFIG_PATH.exists():
        path = DEFAULT_LOCAL_CONFIG_PATH
    else:
        return {"config_path": None, "enabled": [], "disabled_count": 0}

    payload = json.loads(path.read_text(encoding="utf-8"))
    raw_entries = payload.get("sources", []) if isinstance(payload, dict) else payload
    if not isinstance(raw_entries, list):
        raise ValueError("Sources config must be a JSON array or object with a 'sources' list")

    sources = []
    disabled_count = 0
    for entry in raw_entries:
        if not isinstance(entry, dict):
            continue
        feed_url = (entry.get("feed_url") or "").strip()
        if not entry.get("enabled") or not feed_url:
            disabled_count += 1
            continue
        sources.append(
            FeedSource(
                name=entry["name"],
                source_id=entry["source_id"],
                municipality=entry.get("municipality", ""),
                feed_url=feed_url,
                license_type=entry.get("license_type", "open_municipal_feed"),
                feed_type=entry.get("feed_type", "auto"),
                enabled=True,
            )
        )
    return {
        "config_path": str(path),
        "enabled": sources,
        "disabled_count": disabled_count,
    }


def load_feed_sources(config_path=None):
    """Load enabled FeedSource instances from a JSON config path, env var, or local sources.json."""
    return inspect_feed_sources(config_path)["enabled"]
