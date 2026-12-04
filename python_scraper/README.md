# `python_scraper/` — Clean-Room Southeast Saskatchewan Event Collector

This package collects public community events across Southeast Saskatchewan and Treaty 4 First Nations using Python 3 standard library modules (with optional `pypdf` / `pdfplumber` PDF acceleration alongside a built-in pure-stdlib `FlateDecode` fallback). Every source flows through regional venue/municipality normalization (`venues.py`), strict status/noise filtering (`filters.py`), and deterministic hashing (`normalizer.py`) before submitting batches to `POST /api/ingest` (`status = 'pending'`).

## Supported Patterns & Formats

- `estevan_ca` — Pattern 1 City of Estevan multi-route extractor (`/events/`, `/news-room/`, `/ice-schedule/`, `/aquatic-schedule/`, `/fitness-schedule/`) capturing public drop-ins and civic events while ignoring private rentals and policy/rate notices.
- `schedule_api` — Pattern 1 reusable JSON/HTML schedule adapter supporting ActiveNet facility calendars (`activenet`) and SJHL/HockeyTech league JSON feeds (`hockeytech`).
- `regional_hub` — Pattern 2 multi-town regional aggregator adapter (`regional_hubs.py`) routing every event to its true municipality or First Nation via `venues.py`.
- `pdf_schedule` — Pattern 3 reusable monthly PDF schedule extractor (`pdf_schedule.py`) for Southeast Regional Library branch calendars and municipal recreation PDFs, preserving raw PDF metadata in `raw_payload_json`.
- `ics_feed` — Pattern 4 plug-and-play inbound RFC 5545 `.ics` feed adapter (`ics_feed.py`) with HTTP `ETag`/`Last-Modified` and SHA-256 unchanged-feed skipping plus `SourceHealthTracker` (3-error circuit breaker).
- `auto`, `html`, `jsonld`, `ics`, `tribe_json` — General-purpose feed formats in `municipal_feeds.py` running universal 3-layer HTML extraction (`JSON-LD/.ics/Tribe` -> `HTML widgets/tables/cards` -> `plain-text upcoming lists & bounded weekly recurrences`).

## Usage

### 1. Configure Verified Regional Sources

On local startup (`npm start` outside CI/production), `scripts/ensure-env.js` automatically creates an untracked `python_scraper/sources/sources.json` from `python_scraper/sources/sources.example.json` with 17 verified Southeast Saskatchewan feeds enabled when neither `sources.json` nor `SCRAPER_SOURCES_CONFIG` is configured. For custom setups or production deployments, copy `python_scraper/sources/sources.example.json` yourself (or pass `--sources-config` / `SCRAPER_SOURCES_CONFIG`), enable only verified feeds, and run a dry-run check first:

```bash
python -m python_scraper.run --sources-config ./python_scraper/sources/sources.json --dry-run
```

All entries in `sources.example.json` ship with `"enabled": false`. Without an enabled feed config, `run.py` makes zero external requests and exits cleanly.

### 2. Live Ingestion to Express (`POST /api/ingest`)

Start the Express server with `INGEST_API_KEY` set, then run the collector:

```bash
INGEST_API_KEY="replace-with-strong-ingest-api-key" python -m python_scraper.run --sources-config ./python_scraper/sources/sources.json
```

Valid events enter `pending` for human review at `/review.html`; rejected records are recorded with `status = 'filtered'` and inspected via **Import history** (`Show skipped`).

### 3. Isolated Test Fixture Verification

```bash
python -m python_scraper.run --fixture-dir test/fixtures --dry-run
```

## CLI Flags & Environment Variables

| Flag | Env Variable | Default | Purpose |
| --- | --- | --- | --- |
| `--dry-run` | — | `false` | Collect, normalize, and report counts without posting to `/api/ingest` |
| `--json` | — | `false` | Print a single structured JSON summary line (used by `POST /api/admin/scrape`) |
| `--sources-config` | `SCRAPER_SOURCES_CONFIG` | `sources.json` (if present) | Path to JSON config defining verified municipal/community feeds |
| `--health-path` | `SCRAPER_HEALTH_PATH` | unset | Persist per-source consecutive failure counts and circuit-breaker state |
| `--api-url` | `INGEST_API_URL` | `http://127.0.0.1:3000/api/ingest` | Override target Express ingestion endpoint |
| `--api-key` | `INGEST_API_KEY` | unset | Provide `X-Ingest-Key` header value |
| `--cache-path` | — | unset | Persist HTTP `ETag`, `Last-Modified`, and SHA-256 validators across runs |
| `--fixture-dir` | — | unset | Test-only directory of local `.html`/`.ics` fixtures |

## Ethical Collector Guarantees (`fetcher.py`)

Every live source uses `PoliteFetcher`, which automatically enforces `robots.txt` rules, sends a transparent collector `User-Agent`, applies per-domain request throttling, honors `Retry-After`, caches `ETag`/`Last-Modified`/SHA-256 validators, and maintains a hard domain denylist (`discoverestevan.com`, `gwevents.ca`).

## Content Quality, Images & Live Progress

- **Garbled PDF Font-Encoding Protection (`text_quality.py`, `pdf_extract.py`):** Evaluates extracted PDF text across `pdf_schedule.py`, `estevan_library.py`, `normalizer.py`, and `filters.py`; when broken glyph/font encodings produce unreadable output, it replaces scrambled strings with clean human-readable fallback titles while preserving the original PDF `source_url` so reviewers can still open the source schedule.
- **Event Image Preservation (`parsers.py`, `normalizer.py`):** Extracts and normalizes safe `http://`/`https://` event image URLs (`photo_url`, `image_url`, `image`, `thumbnail_url`) alongside JSON-LD and HTML cards so scraped items display thumbnails during moderation review.
- **Live Streaming Progress (`run.py`):** Prints `[PROGRESS] <completed>/<total> <detail>` lines to `stderr` for `services/collectorService.js` (`PYTHONUNBUFFERED=1`) while keeping `stdout` strictly reserved for the single `--json` summary payload.
- **Optional Local LLM Fallback (`ollama_classifier.py`):** Disabled by default (`OLLAMA_CLASSIFY_ENABLED=false`); only classifies ambiguous categories when explicitly enabled against a local Ollama server.
