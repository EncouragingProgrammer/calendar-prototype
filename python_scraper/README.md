# `python_scraper/` — Clean-Room Southeast Saskatchewan Event Collector

This package uses **Python 3 standard library modules only** (zero `pip install` dependencies required). It collects events from offline fixtures (Stage 1) or authorized municipal/partner feeds (Stage 2), normalizes them to the Express API schema, and submits batches to `POST /api/ingest` where valid events enter the `pending` moderation queue.

## Quick Start

### 1. Stage 1 Dry Run (No Server Needed)
```bash
python -m python_scraper.run --dry-run
```
Parses `fixtures/sample_events.html` (Schema.org JSON-LD) and `fixtures/sample_events.ics` (RFC 5545 `.ics`), runs `filters.py` + `normalizer.py`, and prints normalized JSON.

### 2. Live Ingestion to Express (`POST /api/ingest`)
Start the Express server with a known `INGEST_API_KEY` (or copy the key printed on startup):
```bash
INGEST_API_KEY=local-dev-ingest-key npm start
```
Then run the Python collector in another terminal:
```bash
INGEST_API_KEY=local-dev-ingest-key python -m python_scraper.run
```
Valid events are saved with `status = 'pending'` for human review at `/review.html`; rejected records are logged with `status = 'filtered'` and `filter_reason`.

## Adding a Stage 2 Live Collector

1. Copy `python_scraper/sources/_template.py` to `python_scraper/sources/<your_source>.py`.
2. Set `NAME`, `SOURCE_ID`, `LICENSE_TYPE` (`open_municipal_feed` or `written_partner_agreement`), and `FEED_URL`.
3. Use the provided `fetcher.fetch_text(FEED_URL)` (`PoliteFetcher`), which automatically:
   - Enforces `robots.txt` via `urllib.robotparser`.
   - Identifies the collector with a descriptive `User-Agent`.
   - Applies per-domain rate limiting and honors `Retry-After`.
   - Sends `If-None-Match` / `If-Modified-Since` conditional headers.
   - Blocks `discoverestevan.com` and `gwevents.ca` with `BlockedDomainError`.
4. Register your source module inside `python_scraper/sources/__init__.py`.
