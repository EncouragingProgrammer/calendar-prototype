"""Run configured event sources and save valid records as pending."""

# I now import logging so source failures remain visible without stopping other sources.
import logging

# I now import the project database, filter, and source registry modules.
import db
from scraper.filters import keep_event
from scraper.sources import SOURCES


# I now configure readable console messages for people running the pipeline locally.
logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s")
LOGGER = logging.getLogger(__name__)


def run_collector(path=None, sources=None):
    """Run configured sources and return per-source collection totals."""

    # I now create the database before any source tries to save an event.
    db.init_db(path)
    source_results = []
    configured_sources = SOURCES if sources is None else sources

    # I now process sources independently so one unavailable source does not hide others.
    for source in configured_sources:
        LOGGER.info("Scraping %s", source.NAME)
        try:
            events = source.scrape()
        except Exception as error:
            # I now log the full traceback because a source failure needs actionable evidence.
            LOGGER.exception("Source failed: %s", source.NAME)
            source_results.append(
                {
                    "source_name": source.NAME,
                    "found": 0,
                    "new": 0,
                    "duplicates": 0,
                    "filtered": 0,
                    "error": str(error)[:300],
                }
            )
            continue

        # I now count accepted, duplicate, and rejected records for a useful run summary.
        new_count = 0
        duplicate_count = 0
        filtered_count = 0
        for event in events:
            event["source_name"] = source.NAME
            accepted, reason = keep_event(event)
            if not accepted:
                LOGGER.info(
                    "Skipped '%s' (%s)", event.get("title", "<untitled>"), reason
                )
                filtered_count += 1
                continue
            if db.save_event(event, path):
                new_count += 1
            else:
                duplicate_count += 1

        # I now report enough detail to verify the offline demo and diagnose source changes.
        LOGGER.info(
            "Source summary: found=%d new=%d duplicates=%d filtered=%d",
            len(events),
            new_count,
            duplicate_count,
            filtered_count,
        )
        source_results.append(
            {
                "source_name": source.NAME,
                "found": len(events),
                "new": new_count,
                "duplicates": duplicate_count,
                "filtered": filtered_count,
                "error": None,
            }
        )

    return {
        "ok": all(result["error"] is None for result in source_results),
        "sources": source_results,
        "totals": {
            key: sum(result[key] for result in source_results)
            for key in ("found", "new", "duplicates", "filtered")
        },
    }


def main():
    """Run every configured source and return a process status code."""

    return 0 if run_collector()["ok"] else 1


if __name__ == "__main__":
    # I now make the module usable with `python -m scraper.run` on every supported platform.
    raise SystemExit(main())
