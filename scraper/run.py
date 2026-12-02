"""Run every event source and send the results to the web app.

The JavaScript web app owns the database. This script only collects events,
drops obvious junk, and posts each source's events to POST /api/ingest.

    python -m scraper.run            scrape and send to the web app
    python -m scraper.run --print    scrape and print the events, send nothing
"""

import argparse
import json
import logging
import sys

import requests

import config
from scraper.filters import keep_event
from scraper.sources import SOURCES

logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s")
LOGGER = logging.getLogger(__name__)


def collect(source):
    """Scrape one source. Returns (kept events, error messages)."""
    try:
        found = source.scrape()
    except Exception as error:  # one broken source should not stop the others
        LOGGER.exception("Source failed: %s", source.NAME)
        return [], [f"Source failed: {error}"]

    kept, errors = [], []
    for event in found:
        accepted, reason = keep_event(event)
        if accepted:
            kept.append(event)
        else:
            errors.append(f"Skipped {event.get('title') or 'untitled event'}: {reason}")
    LOGGER.info("%s: found %d, kept %d", source.NAME, len(found), len(kept))
    return kept, errors


def send(source_name, events, errors, api_url, token):
    """Post one source's events to the web app and return its summary."""
    response = requests.post(
        f"{api_url}/api/ingest",
        json={"source_name": source_name, "events": events, "errors": errors},
        headers={"Authorization": f"Bearer {token}"},
        timeout=30,
    )
    if response.status_code != 200:
        try:
            message = response.json().get("error", response.text)
        except ValueError:
            message = response.text
        raise RuntimeError(f"Web app refused {source_name} ({response.status_code}): {message}")
    return response.json()


def main(argv=None):
    args = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    args.add_argument("--print", action="store_true", help="print events instead of sending them")
    options = args.parse_args(argv)

    api_url, token = config.calendar_api_url(), config.ingest_token()
    if not options.print and not token:
        LOGGER.error("INGEST_TOKEN is missing. Add it to .env (same value as the web app) or use --print.")
        return 2

    failures = 0
    for source in SOURCES:
        events, errors = collect(source)
        if options.print:
            print(json.dumps({"source_name": source.NAME, "events": events, "errors": errors}, indent=2))
            continue
        try:
            summary = send(source.NAME, events, errors, api_url, token)
        except (requests.RequestException, RuntimeError) as error:
            LOGGER.error("Could not send %s to %s: %s", source.NAME, api_url, error)
            failures += 1
            continue
        LOGGER.info("%s: added %d, updated %d, skipped %d",
                    source.NAME, summary["added"], summary["updated"], summary["skipped"])
        if errors and not events:
            failures += 1
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
