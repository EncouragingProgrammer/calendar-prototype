"""Reusable Stage 2 feed collectors for verified Southeast Saskatchewan municipal & community feeds."""

import json
import os
from pathlib import Path

from python_scraper.parsers import (
    discover_html_feeds,
    parse_ics_events,
    parse_jsonld_events,
    parse_tribe_json_events,
)

REGIONAL_MUNICIPALITIES = (
    "RM of Estevan",
    "Estevan",
    "Weyburn",
    "Bienfait",
    "Macoun",
    "Ocean Man First Nation",
    "Lampman",
    "Midale",
    "Torquay",
    "Benson",
    "Oxbow",
    "Alameda",
    "Carnduff",
    "Stoughton",
    "Carlyle",
)

DEFAULT_LOCAL_CONFIG_PATH = Path(__file__).resolve().parent / "sources.json"
DEFAULT_EXAMPLE_CONFIG_PATH = Path(__file__).resolve().parent / "sources.example.json"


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
        format=None,
        enabled=False,
    ):
        self.NAME = name
        self.SOURCE_ID = source_id
        self.MUNICIPALITY = municipality
        self.FEED_URL = feed_url
        self.LICENSE_TYPE = license_type
        self.FORMAT = (format or feed_type or "auto").lower()
        self.FEED_TYPE = self.FORMAT
        self.ENABLED = bool(enabled)

    def _collect_auto(self, body, fetcher):
        url_path = self.FEED_URL.lower().split("?", 1)[0]
        if url_path.endswith(".ics") or "BEGIN:VCALENDAR" in body:
            return parse_ics_events(body, default_source_url=self.FEED_URL)

        stripped = body.lstrip()
        if stripped.startswith("{") or stripped.startswith("["):
            try:
                parsed = json.loads(stripped)
                if isinstance(parsed, dict) and isinstance(parsed.get("events"), list):
                    return parse_tribe_json_events(stripped, default_source_url=self.FEED_URL)
            except json.JSONDecodeError:
                pass

        events = parse_jsonld_events(body, default_source_url=self.FEED_URL)
        discovered_feeds = discover_html_feeds(body, self.FEED_URL)
        seen_uids = {ev.get("external_uid") for ev in events if ev.get("external_uid")}
        for feed_url in discovered_feeds[:2]:
            feed_body = fetcher.fetch_text(feed_url)
            if "BEGIN:VCALENDAR" in feed_body:
                for ev in parse_ics_events(feed_body, default_source_url=feed_url):
                    uid = ev.get("external_uid")
                    if uid and uid in seen_uids:
                        continue
                    if uid:
                        seen_uids.add(uid)
                    events.append(ev)
        return events

    def collect(self, fetcher):
        """Fetch an authorized feed politely and extract events across ics/jsonld/tribe_json/auto."""
        if not self.ENABLED or not self.FEED_URL:
            return []
        body = fetcher.fetch_text(self.FEED_URL)
        mode = self.FORMAT

        if mode == "ics":
            events = parse_ics_events(body, default_source_url=self.FEED_URL)
        elif mode == "jsonld":
            events = parse_jsonld_events(body, default_source_url=self.FEED_URL)
        elif mode == "tribe_json":
            if "BEGIN:VCALENDAR" in body:
                events = parse_ics_events(body, default_source_url=self.FEED_URL)
            else:
                events = parse_tribe_json_events(body, default_source_url=self.FEED_URL)
        else:
            events = self._collect_auto(body, fetcher)

        if self.MUNICIPALITY:
            for item in events:
                if not item.get("municipality"):
                    item["municipality"] = self.MUNICIPALITY
        return events


DEFAULT_REGIONAL_SLOTS = (
    {"source_id": "estevan-arts-council", "name": "Estevan Arts Council Events", "municipality": "Estevan"},
    {"source_id": "weyburn-tourism", "name": "Weyburn Tourism Events", "municipality": "Weyburn"},
    {"source_id": "bienfait-prairie-town", "name": "Town of Bienfait Events", "municipality": "Bienfait"},
    {"source_id": "macoun-prairie-town", "name": "Village of Macoun Events", "municipality": "Macoun"},
    {"source_id": "ocean-man-first-nation", "name": "Ocean Man First Nation Community Events", "municipality": "Ocean Man First Nation"},
    {"source_id": "lampman-prairie-town", "name": "Town of Lampman Events", "municipality": "Lampman"},
    {"source_id": "midale-prairie-town", "name": "Town of Midale Events", "municipality": "Midale"},
    {"source_id": "torquay-prairie-town", "name": "Village of Torquay Events", "municipality": "Torquay"},
    {"source_id": "benson-prairie-town", "name": "RM of Benson Events", "municipality": "Benson"},
    {"source_id": "oxbow-prairie-town", "name": "Town of Oxbow Events", "municipality": "Oxbow"},
    {"source_id": "alameda-prairie-town", "name": "Town of Alameda Events", "municipality": "Alameda"},
    {"source_id": "carnduff-prairie-town", "name": "Town of Carnduff Events", "municipality": "Carnduff"},
    {"source_id": "stoughton-prairie-town", "name": "Town of Stoughton Events", "municipality": "Stoughton"},
    {"source_id": "carlyle-prairie-town", "name": "Town of Carlyle Events", "municipality": "Carlyle"},
)


def inspect_feed_sources(config_path=None):
    """Resolve and inspect configured feeds from config_path, SCRAPER_SOURCES_CONFIG, sources.json, or sources.example.json."""
    explicit_path = config_path or os.environ.get("SCRAPER_SOURCES_CONFIG")
    if explicit_path:
        path = Path(explicit_path)
        if not path.exists():
            raise FileNotFoundError(f"Sources config file not found: {path}")
    elif DEFAULT_LOCAL_CONFIG_PATH.exists():
        path = DEFAULT_LOCAL_CONFIG_PATH
    elif DEFAULT_EXAMPLE_CONFIG_PATH.exists():
        path = DEFAULT_EXAMPLE_CONFIG_PATH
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
        fmt = entry.get("format") or entry.get("feed_type") or "auto"
        sources.append(
            FeedSource(
                name=entry["name"],
                source_id=entry["source_id"],
                municipality=entry.get("municipality", ""),
                feed_url=feed_url,
                license_type=entry.get("license_type", "open_municipal_feed"),
                feed_type=fmt,
                format=fmt,
                enabled=True,
            )
        )
    return {
        "config_path": str(path),
        "enabled": sources,
        "disabled_count": disabled_count,
    }


def load_feed_sources(config_path=None):
    """Load enabled FeedSource instances from config_path, env var, sources.json, or sources.example.json."""
    return inspect_feed_sources(config_path)["enabled"]
