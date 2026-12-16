# System Architecture

## Overview

The Southeast Saskatchewan Community Calendar is structured as a three-tier **Node.js / Express + SQLite modular monolith** paired with a **Python 3 standard-library feed collector**.

```text
python_scraper/ (Python stdlib)       Browser Clients / Calendar Apps
       │                                    │
       ▼ POST /api/ingest (X-Ingest-Key)    ▼ GET /, /event.html, /events.ics
┌─────────────────────────────────────────────────────────────────────────┐
│ server.js — Helmet CSP, Cookie-Free Feed Mounts, Conditional Sessions   │
├─────────────────────────────────────────────────────────────────────────┤
│ routes/        feedRoutes.js │ eventRoutes.js │ sessionRoutes.js        │
├─────────────────────────────────────────────────────────────────────────┤
│ services/      ical.js │ jsonld.js │ eventService.js │ ingestion.js     │
│                recurrence.js │ validation.js │ images.js │ sessionSvc   │
│                backupService.js │ collectorService.js │ collectorState.js │
│                categoryBackfill.js │ ollamaClassifier.js │ isMainModule   │
├─────────────────────────────────────────────────────────────────────────┤
│ repositories/  eventRepository.js │ sessionRepository.js                │
├─────────────────────────────────────────────────────────────────────────┤
│ db.js          SQLite WAL + Transactional PRAGMA user_version (v3)      │
└─────────────────────────────────────────────────────────────────────────┘
```

## Key Architectural Decisions

### 1. Cookie-Free Public Feeds & Conditional Session Middleware

- `routes/feedRoutes.js` (`/events.ics`, `/events/:id.ics`, `/event.html`) and static assets mount **before** `express-session`.
- Anonymous `GET /api/events` and `GET /api/events/:id` requests with no `Cookie` header bypass session initialization entirely and return `Cache-Control: public, max-age=30, s-maxage=120, stale-while-revalidate=600` with **zero `Set-Cookie` headers**.
- Reviewer authentication (`POST /api/session`), moderation actions, and write operations always traverse `express-session` backed by `SQLiteSessions` and receive `Cache-Control: no-store`.

### 2. Data Model & Deduplication (`data/schema.sql`, `db.js`)

- `db.js` configures SQLite (`PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON`) and runs idempotent transactional migrations up to `PRAGMA user_version = 3` (delegated to `services/categoryBackfill.js`) while preserving historical `v1` and `v2` rows.
- Every event carries normalized venue fields (`municipality`, `province_code` defaulting to `SK`, `attendance_mode` in `offline | online | mixed`, `virtual_url`), explicit `event_status` (`scheduled | cancelled | postponed | rescheduled`), optional RFC 5545 `rrule`, `timezone` (`America/Regina`), moderation status (`pending | approved | rejected | archived | filtered`), and deduplication/classification metadata (`dedup_fingerprint`, `content_hash`, `raw_payload_json`, `classification_source`, `classifier_version`, `category_locked`).
- `scrape_runs` records run totals alongside `skipped_details_json` (compact `{ title, source_url, reason }` entries capped at `200` per run).
- `POST /api/events/check-duplicate` combines `dedup_fingerprint` matches with same-day canonical title comparisons to warn submitters non-destructively before duplicate entries reach the review queue.

### 3. Timezone & Recurrence Safety (`America/Regina`)

- Saskatchewan observes Central Standard Time (`UTC-06:00`) year-round without Daylight Saving Time.
- Dates and times are stored in canonical `YYYY-MM-DDTHH:MM` wall-clock format with `timezone = 'America/Regina'`.
- `services/recurrence.js` expands `rrule` series over UTC-aligned wall dates so server host timezones never drift occurrences, while `services/ical.js` emits an explicit `VTIMEZONE` component alongside master `VEVENT` + `RRULE` properties.

### 4. Collector Pipeline & Provenance (`python_scraper/`)

- `PoliteFetcher` (`python_scraper/fetcher.py`) blocks prohibited third-party domains, parses `robots.txt`, applies per-domain request delays, honors `Retry-After`, and stores conditional `ETag`/`Last-Modified`/SHA-256 validators alongside a 3-error circuit breaker (`SourceHealthTracker`).
- Four reusable adapter patterns cover City of Estevan routes (`estevan_ca.py`), booking & league JSON APIs (`schedule_api.py`), multi-town regional hubs (`regional_hubs.py`), monthly library & municipal PDFs (`pdf_schedule.py`, `estevan_library.py`), and inbound `.ics` feeds (`ics_feed.py`), plus general-purpose formats (`municipal_feeds.py`).
- Universal 3-layer HTML extraction (`parsers.py`) evaluates JSON-LD/`.ics`/Tribe JSON -> HTML widgets/tables/cards -> plain-text upcoming lists, normalizing municipalities and Treaty 4 First Nations via `venues.py`, checking PDF font-encoding readability with `text_quality.py` and `pdf_extract.py` (falling back to clean human-readable titles while preserving original PDF URLs), running `filters.py` (strict priority status detection preventing false-positive `cancelled` tags on policy boilerplate), and preserving safe event image URLs (`parsers.py` -> `normalizer.py` -> `services/ingestion.js` `extractIngestPhotoUrl`).
- Updated external listings preserve live editorial edits in `source_events.proposed` until a reviewer explicitly accepts or dismisses the change, ignoring internal metadata-only field changes (`INTERNAL_METADATA_FIELDS`).

### 5. Live Collector Streaming & Modular Frontend Helpers

- `python_scraper/run.py` emits `[PROGRESS] <done>/<total> <detail>` status lines on `stderr` while keeping `stdout` strictly reserved for the final `--json` summary.
- `services/collectorService.js` spawns Python with `PYTHONUNBUFFERED=1` (180s default timeout) and streams lines into `services/collectorState.js` (an 80-line ring buffer backing `GET /api/admin/scrape/status`).
- Frontend helpers keep view logic modular: `public/js/collectorPanel.js` renders live stage/elapsed/source progress and keeps the back-room terminal log collapsed by default on page load and at the start of every new run; `public/js/maps.js` builds `https://www.google.com/maps/search/?api=1&query=...` links; `public/js/linkify.js` linkifies `http(s)://` URLs inside the **Source changes** diff table and resolves safe image URLs (`resolveSafeImageUrl`); `public/js/review.js` renders scraped event thumbnails (removing broken images gracefully on error); and `public/js/calendar.js` makes agenda card descriptions navigate to event details without interfering with nested map links or buttons.

### 6. Cross-Platform Zero-Config Startup & ESM Entry Guard

- Outside CI and `NODE_ENV=production`, `npm start` runs `scripts/ensure-env.js` (`prestart`) to generate `.env` (`ADMIN_PASSWORD=local-review-pass`, `AUTO_SEED=false`, `SEED_SAMPLE_DATA=false`) and auto-create `python_scraper/sources/sources.json` with 17 verified Southeast Saskatchewan regional feeds enabled (unless `SCRAPER_SOURCES_CONFIG` is explicitly set), keeping initial SQLite storage empty (`0` events).
- Executable ESM modules (`scripts/ensure-env.js`, `scripts/seed.js`, `server.js`) guard their main entrypoints with `isMainModule(import.meta.url)` (`services/isMainModule.js`), resolving paths via `realpathSync` and comparing `file://` URLs case-insensitively on `win32` so lowercase Windows drive letters never cause silent early exits.
