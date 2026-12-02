"""CLI runner for the Stage 1/Stage 2 Southeast Saskatchewan Python collector."""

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
from python_scraper.fetcher import PoliteFetcher
from python_scraper.filters import keep_event
from python_scraper.normalizer import normalize_event
from python_scraper.sources import SOURCES


def run_collection(dry_run=False, api_url=None, api_key=None, cache_path=None):
    """Collect, normalize, filter-check, and optionally push events to POST /api/ingest."""
    fetcher = PoliteFetcher(cache_path=cache_path)
    all_normalized = []
    source_failures = 0
    local_kept = 0
    local_filtered = 0

    for source in SOURCES:
        try:
            raw_events = source.collect(fetcher)
        except Exception as exc:
            source_failures += 1
            print(f"[ERROR] Source '{source.NAME}' failed: {exc}", file=sys.stderr)
            continue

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
            else:
                local_filtered += 1
                print(
                    f"[FILTER] {normalized.get('title')!r}: {reason}",
                    file=sys.stderr,
                )
            all_normalized.append(normalized)

    if dry_run:
        output = {
            "dry_run": True,
            "collected": len(all_normalized),
            "would_keep": local_kept,
            "would_filter": local_filtered,
            "events": all_normalized,
        }
        print(json.dumps(output, indent=2))
        return 1 if source_failures else 0

    target_url = api_url or os.environ.get(
        "INGEST_API_URL", "http://127.0.0.1:3000/api/ingest"
    )
    target_key = api_key if api_key is not None else os.environ.get("INGEST_API_KEY", "")
    client = IngestClient(api_url=target_url, api_key=target_key)
    summary = client.post_batch(all_normalized)
    print(f"Ingest complete: {format_summary(summary)}")
    if summary.get("errors"):
        for err in summary["errors"]:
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
    parser.add_argument("--api-url", default=None, help="Override POST /api/ingest URL.")
    parser.add_argument("--api-key", default=None, help="Override X-Ingest-Key value.")
    parser.add_argument(
        "--cache-path",
        default=None,
        help="Optional JSON cache file for ETag/Last-Modified HTTP headers.",
    )
    args = parser.parse_args(argv)
    return run_collection(
        dry_run=args.dry_run,
        api_url=args.api_url,
        api_key=args.api_key,
        cache_path=args.cache_path,
    )


if __name__ == "__main__":
    raise SystemExit(main())
