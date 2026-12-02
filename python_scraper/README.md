# `python_scraper/` — Clean-Room Southeast Saskatchewan Event Collector

This package uses **Python 3 standard library modules only** (zero `pip install` dependencies required). It collects events from verified municipal, library, recreation, and community partner feeds across Southeast Saskatchewan using four supported formats (`ics`, `jsonld`, `tribe_json`, and `auto` webpage discovery), normalizes them to the Express API schema, and submits batches to `POST /api/ingest` where valid events enter the `pending` moderation queue.

## Supported Formats

- `ics` — Direct RFC 5545 iCalendar (`.ics`) feeds.
- `jsonld` — Schema.org `Event` `<script type="application/ld+json">` extraction (including `@graph` and nested lists).
- `tribe_json` — WordPress "The Events Calendar" REST API (`/wp-json/tribe/events/v1/events`).
- `auto` — Auto-detects `.ics`, `tribe_json`, or discovers `<link rel="alternate" type="text/calendar">` / `.ics` links and embedded JSON-LD from an HTML page.

## Usage

### 1. Configure Verified Regional Sources

Copy `python_scraper/sources/sources.example.json` to an untracked `python_scraper/sources/sources.json` file (or pass `--sources-config` / `SCRAPER_SOURCES_CONFIG`), enable verified municipal or partner `.ics`/JSON-LD URLs, and run a dry-run check first:

```powershell
python -m python_scraper.run --sources-config python_scraper/sources/sources.json --dry-run
```

Without `python_scraper/sources/sources.json`, `--sources-config`, or `SCRAPER_SOURCES_CONFIG`, zero external requests are sent and `run.py` exits cleanly with `collected: 0`.

### 2. Live Ingestion to Express (`POST /api/ingest`)

Start the Express server with a configured `INGEST_API_KEY`:

```powershell
$env:INGEST_API_KEY = "replace-with-strong-ingest-key"
npm start
```

Then run the collector against your verified sources config:

```powershell
$env:INGEST_API_KEY = "replace-with-strong-ingest-key"
python -m python_scraper.run --sources-config sources.local.json
```

Valid events are saved with `status = 'pending'` for human review at `/review.html`; rejected records are logged with `status = 'filtered'` and `filter_reason`.

### 3. Isolated Test Fixture Verification

Automated tests exercise the collector end-to-end against read-only test fixtures in `test/fixtures/` via the test-only `--fixture-dir` flag:

```powershell
python -m python_scraper.run --fixture-dir test/fixtures --dry-run
```

## CLI Flags & Environment Variables

| Flag | Env Variable | Default | Purpose |
| --- | --- | --- | --- |
| `--dry-run` | — | `false` | Collect, normalize, and report counts without posting to `/api/ingest` |
| `--json` | — | `false` | Print a single structured JSON summary line (used by `POST /api/admin/scrape`) |
| `--sources-config` | `SCRAPER_SOURCES_CONFIG` | `sources.json` (if present) | Path to JSON config defining verified municipal/community feeds |
| `--api-url` | `INGEST_API_URL` | `http://127.0.0.1:3000/api/ingest` | Override target Express ingestion endpoint |
| `--api-key` | `INGEST_API_KEY` | unset | Provide `X-Ingest-Key` header value |
| `--cache-path` | — | unset | Persist HTTP `ETag` and `Last-Modified` validators across runs |
| `--fixture-dir` | — | unset | Test-only directory of local `.html`/`.ics` fixtures |

## Ethical Collector Guarantees (`fetcher.py`)

Every live source uses `PoliteFetcher`, which automatically:

- Enforces `robots.txt` rules via `urllib.robotparser`.
- Identifies the collector with a descriptive `User-Agent`.
- Applies per-domain request delays and honors HTTP `Retry-After`.
- Sends `If-None-Match` / `If-Modified-Since` conditional caching headers.
- Maintains a hard policy blocklist rejecting `discoverestevan.com` and `gwevents.ca` with `BlockedDomainError`.
