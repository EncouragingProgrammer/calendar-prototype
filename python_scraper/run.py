"""CLI runner for the Southeast Saskatchewan Python collector."""

import argparse
import json
import os
from pathlib import Path
import sys

# Ensure running `python python_scraper/run.py` directly finds `python_scraper`.
_PACKAGE_PARENT = str(Path(__file__).resolve().parent.parent)
if _PACKAGE_PARENT not in sys.path:
    sys.path.insert(0, _PACKAGE_PARENT)

from python_scraper.client import IngestClient, format_summary
from python_scraper.fetcher import BlockedDomainError, PoliteFetcher
from python_scraper.filters import keep_event
from python_scraper.normalizer import normalize_event
from python_scraper.parsers import parse_ics_events, parse_jsonld_events
from python_scraper.sources import inspect_feed_sources
from python_scraper.sources.ics_feed import SourceHealthTracker


class _LocalFixtureSource:
    """Read-only local fixture loader strictly for isolated automated tests (--fixture-dir)."""

    NAME = "Stage 1 Southeast SK Fixtures"
    SOURCE_ID = "stage1-fixtures"
    MUNICIPALITY = ""
    FORMAT = "auto"
    LICENSE_TYPE = "open_municipal_feed"

    def __init__(self, fixture_dir):
        self.fixture_dir = Path(fixture_dir)

    def collect(self, fetcher=None):
        del fetcher
        if not self.fixture_dir.is_dir():
            raise FileNotFoundError(f"Fixture directory not found: {self.fixture_dir}")
        events = []
        for html_file in sorted(self.fixture_dir.glob("*.html")):
            events.extend(
                parse_jsonld_events(
                    html_file.read_text(encoding="utf-8"),
                    default_source_url="https://example.org/se-sk/fixtures.html",
                )
            )
        for ics_file in sorted(self.fixture_dir.glob("*.ics")):
            events.extend(
                parse_ics_events(
                    ics_file.read_text(encoding="utf-8"),
                    default_source_url="https://example.org/se-sk/fixtures.ics",
                )
            )
        return events


def run_collection(
    dry_run=False,
    api_url=None,
    api_key=None,
    cache_path=None,
    sources_config=None,
    fixture_dir=None,
    json_output=False,
    health_path=None,
    health_tracker=None,
    max_consecutive_failures=3,
):
    """Collect, normalize, filter-check, and optionally push events to POST /api/ingest."""
    config_info = {"config_path": None, "enabled": [], "disabled_count": 0}
    if fixture_dir:
        sources_to_run = [_LocalFixtureSource(fixture_dir)]
    else:
        config_info = inspect_feed_sources(sources_config)
        sources_to_run = list(config_info["enabled"])

    if not sources_to_run:
        if dry_run:
            print(
                json.dumps(
                    {
                        "dry_run": True,
                        "collected": 0,
                        "would_keep": 0,
                        "would_filter": 0,
                        "events": [],
                    },
                    indent=2,
                )
            )
        elif json_output:
            print(
                json.dumps(
                    {
                        "dry_run": False,
                        "config_path": config_info["config_path"],
                        "active_feeds": 0,
                        "disabled_count": config_info["disabled_count"],
                        "fetched": 0,
                        "accepted": 0,
                        "created": 0,
                        "updated": 0,
                        "unchanged": 0,
                        "duplicates": 0,
                        "filtered": 0,
                        "errors": [],
                        "sources": [],
                        "message": "Collector ran: 0 active feeds configured (enable feeds in python_scraper/sources/sources.json or SCRAPER_SOURCES_CONFIG).",
                    }
                )
            )
        else:
            print(
                "No live sources enabled. Configure a verified feed JSON via "
                "python_scraper/sources/sources.json, --sources-config, or SCRAPER_SOURCES_CONFIG "
                "(see python_scraper/sources/sources.example.json)."
            )
        return 0

    fetcher = PoliteFetcher(cache_path=cache_path)
    resolved_health_path = health_path if health_path is not None else os.environ.get("SCRAPER_HEALTH_PATH")
    tracker = health_tracker or SourceHealthTracker(
        state_path=resolved_health_path,
        max_consecutive_failures=max_consecutive_failures,
    )
    all_normalized = []
    source_reports = []
    source_failures = 0
    local_kept = 0
    local_filtered = 0
    total_sources = len(sources_to_run)

    print(
        f"[PROGRESS] 0/{total_sources} Starting collector across {total_sources} active feed(s)...",
        file=sys.stderr,
        flush=True,
    )

    for idx, source in enumerate(sources_to_run, start=1):
        source_id = getattr(source, "SOURCE_ID", "") or source.NAME
        report = {
            "source_id": getattr(source, "SOURCE_ID", ""),
            "name": source.NAME,
            "municipality": getattr(source, "MUNICIPALITY", ""),
            "format": getattr(source, "FORMAT", getattr(source, "FEED_TYPE", "auto")),
            "status": "ok",
            "fetched": 0,
            "kept": 0,
            "filtered": 0,
            "notice": None,
        }
        print(
            f"[PROGRESS] {idx - 1}/{total_sources} Fetching {source.NAME}...",
            file=sys.stderr,
            flush=True,
        )
        if tracker.is_paused(source_id):
            state = tracker.get_status(source_id)
            report["status"] = "paused"
            report["consecutive_failures"] = state["consecutive_failures"]
            report["paused"] = True
            report["notice"] = (
                f"Source paused after {state['consecutive_failures']} consecutive errors: "
                f"{state['last_error'] or 'repeated errors'}"
            )
            source_reports.append(report)
            print(f"[PAUSED] Source '{source.NAME}': {report['notice']}", file=sys.stderr, flush=True)
            print(
                f"[PROGRESS] {idx}/{total_sources} Finished {source.NAME} (paused: 0 fetched, 0 queued, 0 filtered)",
                file=sys.stderr,
                flush=True,
            )
            continue

        try:
            raw_events = source.collect(fetcher)
        except BlockedDomainError as exc:
            source_failures += 1
            state = tracker.record_failure(source_id, str(exc))
            report["status"] = "blocked"
            report["consecutive_failures"] = state["consecutive_failures"]
            report["paused"] = state["paused"]
            report["notice"] = str(exc)
            source_reports.append(report)
            print(f"[BLOCKED] Source '{source.NAME}': {exc}", file=sys.stderr, flush=True)
            print(
                f"[PROGRESS] {idx}/{total_sources} Finished {source.NAME} (blocked: 0 fetched, 0 queued, 0 filtered)",
                file=sys.stderr,
                flush=True,
            )
            continue
        except Exception as exc:
            source_failures += 1
            state = tracker.record_failure(source_id, str(exc))
            report["status"] = "error"
            report["consecutive_failures"] = state["consecutive_failures"]
            report["paused"] = state["paused"]
            report["notice"] = (
                f"{exc} (circuit breaker paused after {state['consecutive_failures']} consecutive errors)"
                if state["paused"]
                else str(exc)
            )
            source_reports.append(report)
            print(f"[ERROR] Source '{source.NAME}' failed: {exc}", file=sys.stderr, flush=True)
            print(
                f"[PROGRESS] {idx}/{total_sources} Finished {source.NAME} (error: 0 fetched, 0 queued, 0 filtered)",
                file=sys.stderr,
                flush=True,
            )
            continue

        fetch_meta = getattr(source, "last_fetch_meta", None) or {}
        skipped_unchanged = bool(getattr(source, "last_skipped_unchanged", False))
        tracker.record_success(
            source_id,
            body_sha256=fetch_meta.get("body_sha256"),
            unchanged=skipped_unchanged,
        )

        report["fetched"] = len(raw_events)
        if skipped_unchanged:
            report["status"] = "unchanged"
            report["notice"] = "Feed unchanged; skipped re-parsing."
        elif not raw_events:
            report["status"] = "empty"

        for raw in raw_events:
            normalized = normalize_event(
                raw,
                source_name=source.NAME,
                external_source_id=getattr(source, "SOURCE_ID", None),
                license_type=getattr(source, "LICENSE_TYPE", "open_municipal_feed"),
            )
            keep, reason = keep_event(normalized)
            if keep:
                local_kept += 1
                report["kept"] += 1
            else:
                local_filtered += 1
                report["filtered"] += 1
                print(
                    f"[FILTER] {normalized.get('title')!r}: {reason}",
                    file=sys.stderr,
                    flush=True,
                )
            all_normalized.append(normalized)

        source_reports.append(report)
        print(
            f"[PROGRESS] {idx}/{total_sources} Finished {source.NAME} "
            f"({report['status']}: {report['fetched']} fetched, {report['kept']} queued, {report['filtered']} filtered)",
            file=sys.stderr,
            flush=True,
        )

    if dry_run:
        output = {
            "dry_run": True,
            "collected": len(all_normalized),
            "would_keep": local_kept,
            "would_filter": local_filtered,
            "sources": source_reports,
            "events": all_normalized,
        }
        print(json.dumps(output, indent=2))
        return 1 if source_failures else 0

    if not all_normalized:
        message = (
            f"Collector ran across {len(sources_to_run)} active feed(s): 0 events found."
        )
        if json_output:
            print(
                json.dumps(
                    {
                        "dry_run": False,
                        "config_path": config_info["config_path"],
                        "active_feeds": len(sources_to_run),
                        "disabled_count": config_info["disabled_count"],
                        "fetched": 0,
                        "accepted": 0,
                        "created": 0,
                        "updated": 0,
                        "unchanged": 0,
                        "duplicates": 0,
                        "filtered": 0,
                        "errors": [],
                        "sources": source_reports,
                        "message": message,
                    }
                )
            )
        else:
            print(message)
        return 1 if source_failures else 0

    print(
        f"[PROGRESS] {total_sources}/{total_sources} Ingesting {len(all_normalized)} event(s) into moderation queue...",
        file=sys.stderr,
        flush=True,
    )
    target_url = api_url or os.environ.get(
        "INGEST_API_URL", "http://127.0.0.1:3000/api/ingest"
    )
    target_key = api_key if api_key is not None else os.environ.get("INGEST_API_KEY", "")
    client = IngestClient(api_url=target_url, api_key=target_key)
    summary = client.post_batch(all_normalized)
    created = summary.get("created", 0)
    updated = summary.get("updated", 0)
    unchanged = summary.get("unchanged", 0)
    duplicates = summary.get("duplicate", 0)
    filtered = summary.get("filtered", 0)
    accepted = created + updated
    errors = list(summary.get("errors", []))
    if json_output:
        message = (
            f"Collector ran across {len(sources_to_run)} active feed(s): "
            f"{len(all_normalized)} fetched, {accepted} queued for review, "
            f"{duplicates} duplicates, {filtered} filtered."
        )
        print(
            json.dumps(
                {
                    "dry_run": False,
                    "config_path": config_info["config_path"],
                    "active_feeds": len(sources_to_run),
                    "disabled_count": config_info["disabled_count"],
                    "fetched": len(all_normalized),
                    "accepted": accepted,
                    "created": created,
                    "updated": updated,
                    "unchanged": unchanged,
                    "duplicates": duplicates,
                    "filtered": filtered,
                    "skipped_details": list(summary.get("skipped_details", []))[:200],
                    "errors": errors,
                    "sources": source_reports,
                    "message": message,
                }
            )
        )
    else:
        print(f"Ingest complete: {format_summary(summary)}")
    if errors:
        for err in errors:
            print(f"[INGEST ERROR] {err}", file=sys.stderr)
        return 1
    return 1 if source_failures else 0


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Run Southeast Saskatchewan Python event collectors."
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Collect and normalize events without posting to POST /api/ingest.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Print a single JSON summary line to stdout.",
    )
    parser.add_argument("--api-url", default=None, help="Override POST /api/ingest URL.")
    parser.add_argument("--api-key", default=None, help="Override X-Ingest-Key value.")
    parser.add_argument(
        "--cache-path",
        default=None,
        help="Optional JSON cache file for ETag/Last-Modified HTTP headers.",
    )
    parser.add_argument(
        "--sources-config",
        default=None,
        help="Path to JSON configuration defining verified live Southeast SK feeds.",
    )
    parser.add_argument(
        "--fixture-dir",
        default=None,
        help="Test-only local fixture directory (strictly for isolated automated tests).",
    )
    parser.add_argument(
        "--health-path",
        default=None,
        help="Optional JSON file persisting per-source consecutive error circuit-breaker state.",
    )
    args = parser.parse_args(argv)
    return run_collection(
        dry_run=args.dry_run,
        api_url=args.api_url,
        api_key=args.api_key,
        cache_path=args.cache_path,
        sources_config=args.sources_config,
        fixture_dir=args.fixture_dir,
        json_output=args.json,
        health_path=args.health_path,
    )


if __name__ == "__main__":
    raise SystemExit(main())
