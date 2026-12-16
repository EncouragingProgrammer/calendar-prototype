"""Pattern 4: Inbound .ics feed adapter with ETag/SHA-256 skip & 3-error source circuit breaker."""

from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path

from python_scraper.parsers import parse_ics_events
from python_scraper.sources.municipal_feeds import FeedSource
from python_scraper.venues import normalize_venue_and_municipality


class SourceHealthTracker:
    """Persist per-source health counters and auto-pause after max consecutive errors."""

    def __init__(self, state_path=None, max_consecutive_failures=3):
        self.state_path = Path(state_path) if state_path else None
        self.max_consecutive_failures = max(1, int(max_consecutive_failures or 3))
        self._state = self._load()

    def _load(self):
        if self.state_path and self.state_path.exists():
            try:
                data = json.loads(self.state_path.read_text(encoding="utf-8"))
                if isinstance(data, dict) and isinstance(data.get("sources"), dict):
                    return data
            except (OSError, json.JSONDecodeError):
                pass
        return {"sources": {}}

    def _save(self):
        if not self.state_path:
            return
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        self.state_path.write_text(json.dumps(self._state, indent=2), encoding="utf-8")

    @staticmethod
    def _now_iso():
        return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    def get_status(self, source_id):
        """Return a shallow copy of the tracked health record for source_id."""
        entry = self._state["sources"].get(str(source_id or ""), {})
        return {
            "consecutive_failures": int(entry.get("consecutive_failures", 0)),
            "paused": bool(entry.get("paused", False)),
            "paused_at": entry.get("paused_at"),
            "last_error": entry.get("last_error"),
            "last_error_at": entry.get("last_error_at"),
            "last_success_at": entry.get("last_success_at"),
            "last_status": entry.get("last_status"),
            "last_body_sha256": entry.get("last_body_sha256"),
        }

    def is_paused(self, source_id):
        """Return True if source_id has tripped the consecutive-failure circuit breaker."""
        return bool(self._state["sources"].get(str(source_id or ""), {}).get("paused", False))

    def record_success(self, source_id, *, body_sha256=None, unchanged=False):
        """Reset failure counters on clean fetch/unchanged response."""
        key = str(source_id or "")
        prev = self._state["sources"].get(key, {})
        record = {
            "consecutive_failures": 0,
            "paused": False,
            "paused_at": None,
            "last_error": None,
            "last_error_at": prev.get("last_error_at"),
            "last_success_at": self._now_iso(),
            "last_status": "unchanged" if unchanged else "ok",
            "last_body_sha256": body_sha256 or prev.get("last_body_sha256"),
        }
        self._state["sources"][key] = record
        self._save()
        return dict(record)

    def record_failure(self, source_id, error_message):
        """Increment consecutive failure count and trip circuit breaker at threshold."""
        key = str(source_id or "")
        prev = self._state["sources"].get(key, {})
        failures = int(prev.get("consecutive_failures", 0)) + 1
        paused = failures >= self.max_consecutive_failures
        now = self._now_iso()
        record = {
            "consecutive_failures": failures,
            "paused": paused,
            "paused_at": prev.get("paused_at") or (now if paused else None),
            "last_error": str(error_message or "Unknown error")[:500],
            "last_error_at": now,
            "last_success_at": prev.get("last_success_at"),
            "last_status": "paused" if paused else "error",
            "last_body_sha256": prev.get("last_body_sha256"),
        }
        self._state["sources"][key] = record
        self._save()
        return dict(record)

    def reset(self, source_id):
        """Manually clear pause/failure state for source_id."""
        key = str(source_id or "")
        if key in self._state["sources"]:
            del self._state["sources"][key]
            self._save()


class IcsFeedSource(FeedSource):
    """Plug-and-play inbound .ics adapter with ETag/SHA-256 unchanged detection."""

    def __init__(
        self,
        *,
        name="Inbound Community ICS Feed",
        source_id="inbound-ics-feed",
        municipality="",
        feed_url="",
        license_type="open_municipal_feed",
        enabled=False,
        **kwargs,
    ):
        super().__init__(
            name=name,
            source_id=source_id,
            municipality=municipality,
            feed_url=feed_url,
            license_type=license_type,
            format="ics_feed",
            enabled=enabled,
        )
        self.last_skipped_unchanged = False
        self.last_fetch_meta = None
        del kwargs

    def collect(self, fetcher):
        """Fetch .ics feed, skip unchanged payloads fast, and normalize venue/community fields."""
        self.last_skipped_unchanged = False
        self.last_fetch_meta = None
        if not self.ENABLED or not self.FEED_URL:
            return []

        if hasattr(fetcher, "fetch_text_with_meta"):
            body, meta = fetcher.fetch_text_with_meta(self.FEED_URL)
        else:
            body = fetcher.fetch_text(self.FEED_URL)
            sha = hashlib.sha256((body or "").encode("utf-8")).hexdigest()
            meta = {"changed": True, "not_modified": False, "body_sha256": sha}

        self.last_fetch_meta = meta
        if not meta.get("changed", True):
            self.last_skipped_unchanged = True
            return []

        events = parse_ics_events(body, default_source_url=self.FEED_URL)
        for item in events:
            clean_loc, resolved_muni = normalize_venue_and_municipality(
                location=item.get("location"),
                municipality=item.get("municipality") or self.MUNICIPALITY,
                address=item.get("address"),
                title=item.get("title"),
                description=item.get("description"),
                prefer_text_over_default=True,
            )
            if clean_loc:
                item["location"] = clean_loc
            item["municipality"] = resolved_muni or self.MUNICIPALITY or None
            item["source_meta"] = {
                "ics_url": self.FEED_URL,
                "body_sha256": meta.get("body_sha256"),
                "etag": meta.get("etag"),
                "last_modified": meta.get("last_modified"),
            }
        return events
