# Southeast Saskatchewan Community Calendar

A clean-room, accessible regional civic events platform serving **Southeast Saskatchewan** and **Treaty 4 First Nations** — including **Estevan**, **RM of Estevan**, **Weyburn**, **Bienfait**, **Macoun**, **Carlyle**, **Oxbow**, **Lampman**, **Midale**, **Stoughton**, **Carnduff**, **Alameda**, **Torquay**, **Benson**, **Ocean Man First Nation**, **Pheasant Rump Nakota First Nation**, and **White Bear First Nations**.

Built as a **Node.js / Express + SQLite** modular monolith paired with a **Python 3 hybrid collector**, the application unifies community organizer submissions and authorized municipal, library, recreation, and partner feeds behind an authenticated moderation workflow before publishing to an accessible web calendar, RFC 5545 `.ics` subscriptions, and server-rendered Schema.org `Event` JSON-LD pages.

## Hybrid Architecture Overview

```mermaid
flowchart LR
  Sources["Municipal Sites, Libraries, Recreation APIs, PDFs & .ics Feeds"] --> Collector["python_scraper/ (4-Pattern Collectors + 3-Layer HTML + venues.py)"]
  Submissions["Organizer Submissions (/submit.html)"] --> ApiEvents["POST /api/events + Duplicate Detection"]
  Collector -->|"POST /api/ingest (X-Ingest-Key)"| Ingestion["Validation, Classification & content_hash Upsert"]
  ApiEvents --> Moderation["SQLite v3 (WAL) Moderation Queue (/review.html)"]
  Ingestion --> Moderation
  Moderation -->|"Reviewer Approval"| Published["Approved Regional Events (America/Regina)"]
  Published --> PublicUI["Agenda, Month & Week Views + Clickable Pills (WCAG 2.2 AA)"]
  Published --> IcsFeed["GET /events.ics & /events/:id.ics (RFC 5545)"]
  Published --> JsonLd["GET /event.html?id=... (SSR Schema.org JSON-LD)"]
```

### Key Capabilities

- **Public Calendar & Navigation (`/`, `/event.html`, `/submit.html`):**
  - Day-grouped **Agenda**, **Month**, and **Week** views synced cleanly via explicit `URLSearchParams` (`?view=`, `?date=`, `?range=`, `?town=`, `?category=`, `?status=`, `?q=`), plus quick presets (`Today`, `This Weekend`, `This Month`, `Next 30 Days`), month/year jump controls, interactive metadata pills, clickable Google Maps location/address links (`public/js/maps.js` with `rel="noopener noreferrer"`), clickable event descriptions on agenda cards (`public/js/calendar.js`) opening the event detail page without interfering with nested map links or buttons, contextual Back-to-Calendar links, Previous/Next event stepping, and mobile-responsive event cards.
- **4-Pattern Python Collector & Universal 3-Layer HTML Pipeline (`python_scraper/`):**
  - **Pattern 1:** City of Estevan multi-route extractor (`estevan_ca.py`) and booking/league schedule adapter (`schedule_api.py` for ActiveNet & SJHL/HockeyTech).
  - **Pattern 2:** Multi-town regional aggregator hub adapter (`regional_hubs.py`) routing each event to its true municipality or First Nation via `python_scraper/venues.py`.
  - **Pattern 3:** Reusable monthly PDF schedule extractor (`pdf_schedule.py`) using `pdf_extract.py` (optional `pypdf`/`pdfplumber` with a built-in pure-stdlib `FlateDecode` fallback) and `text_quality.py` to detect garbled font encodings and fall back cleanly to human-readable titles while preserving original PDF URLs.
  - **Pattern 4:** Plug-and-play inbound `.ics` feed adapter (`ics_feed.py`) with `ETag`/`Last-Modified`/SHA-256 unchanged-feed skipping and a 3-error circuit breaker (`SourceHealthTracker`).
  - **Universal 3-Layer HTML Extraction (`parsers.py`, `normalizer.py`, `filters.py`):** Runs Layer 1 (JSON-LD, `.ics`, Tribe REST JSON) -> Layer 2 (HTML calendar grids, tables, and cards) -> Layer 3 (plain-text upcoming lines & bounded weekly recurrences), preserving safe event image URLs (`photo_url`, `image_url`, `image`, `thumbnail_url` via `services/ingestion.js`), filtering out empty placeholders and routine utility/admin notices, and keeping strict priority status detection (preventing false-positive `cancelled` tags on cancellation policy boilerplate).
- **SQLite v3 Storage & Moderation Workbench (`/review.html`):**
  - WAL mode (`PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON`), `raw_payload_json` capture, deterministic `content_hash` upserts, `category_locked` manual override protection, metadata-filtered proposed source updates with clickable URLs in the **Source changes** diff table (`public/js/linkify.js`), scraped event thumbnail previews beside review cards (`public/js/review.js`, gracefully removing broken images), live streaming collector progress and a default-collapsed back-room terminal log (`public/js/collectorPanel.js`, `services/collectorState.js`, `services/collectorService.js` spawning Python with `PYTHONUNBUFFERED=1` and a 180s timeout, polled via `GET /api/admin/scrape/status`), and inspectable skipped-item details in Import history.
- **Public Feeds & Cookie-Free Edge Caching:**
  - `/events.ics`, `/events/:id.ics`, `/event.html`, anonymous `GET /api/events`, and anonymous `GET /api/events/:id` emit **zero `Set-Cookie` headers** and set public cache headers (`America/Regina` `VTIMEZONE` & `Schema.org/Event`).

## Local Setup

Prerequisites: **Node.js >= 22.13** and **Python 3.10+**.

```bash
git clone -b feat/hybrid-clean-room https://github.com/EncouragingProgrammer/calendar-prototype.git
cd calendar-prototype
npm install
npm start
```

On first local run (`npm start` outside CI/production), [scripts/ensure-env.js](scripts/ensure-env.js) automatically creates `.env` (with `ADMIN_PASSWORD=local-review-pass`, `AUTO_SEED=false`, and `SEED_SAMPLE_DATA=false`) and generates `python_scraper/sources/sources.json` from `python_scraper/sources/sources.example.json` with the 17 verified Southeast Saskatchewan regional feeds enabled (unless `SCRAPER_SOURCES_CONFIG` is explicitly set). Fresh clones start with an empty SQLite database (`0` pre-populated events) so you can sign in immediately at [http://127.0.0.1:3000/review.html](http://127.0.0.1:3000/review.html) using `local-review-pass` (also printed in the terminal), click **Run Collector Now**, and populate the moderation queue with zero manual config edits, or browse the calendar at [http://localhost:3000](http://localhost:3000). Across Windows, macOS, and Linux, `services/isMainModule.js` normalizes `realpathSync` and Windows drive-letter casing across `scripts/ensure-env.js`, `scripts/seed.js`, and `server.js` so `npm start` executes reliably regardless of working-directory letter casing.

To optionally populate synthetic Southeast Saskatchewan sample events into a local dev database (never enabled in `NODE_ENV=production`), set `AUTO_SEED=true` (or `SEED_SAMPLE_DATA=true`) in `.env` or run:

```bash
npm run seed -- --force
```

Optional PDF extractor enhancements (core collectors run on Python 3 stdlib without extra installs):

```bash
pip install -r python_scraper/requirements.txt
```

### Test in Browser (GitHub Codespaces)

To test the app in your browser with zero local installation, open the [repository](https://github.com/EncouragingProgrammer/calendar-prototype) in **GitHub Codespaces** (configured in [.devcontainer/devcontainer.json](.devcontainer/devcontainer.json) with **Node.js 22**, **Python 3.11**, automatic package installation, and forwarded port `3000`), then start the app:

```bash
npm start
```

When port `3000` forwards, open the **Community Calendar Preview** tab to inspect `/` and `/review.html`.

### Running Tests

Both suites run completely offline against isolated temporary SQLite databases and fixture servers:

```bash
npm test
npm run test:browser
```

To verify the Python collector safely without writing to a database:

```bash
python -m python_scraper.run --fixture-dir test/fixtures --dry-run
```

## Public Deployment Checklist

Before deploying publicly behind HTTPS (e.g., Render, Railway, Fly.io, Nginx, or Cloudflare):

1. **Required Environment Variables (`NODE_ENV=production`):**
   - `NODE_ENV=production` (enables strict `Secure` cookies, HSTS/CSP `upgrade-insecure-requests`, template caching, and production secret checks).
   - `PORT` (defaults to `3000`; host platforms inject automatically) and `HOST` (defaults to `0.0.0.0` in production).
   - `TRUST_PROXY=1` (enabled by default in production so `X-Forwarded-Proto` / real client IPs work cleanly for rate limiting and same-origin checks).
   - `ADMIN_PASSWORD`: strong unique reviewer passphrase (at least 12 characters; server refuses startup on missing or placeholder values).
   - `SESSION_SECRET`: random 24+ character secret for signing cookies.
   - `INGEST_API_KEY`: strong random key for `POST /api/ingest` (if omitted in production, `/api/ingest` cleanly returns `503` instead of using a default key).
   - `PUBLIC_BASE_URL`: canonical `https://...` origin so `.ics` feeds and SSR JSON-LD meta tags emit accurate public links.
2. **Persistent Storage Volumes:**
   - Set `DATABASE_PATH` (for example `/var/data/calendar.db`) and `UPLOAD_DIR` (for example `/var/data/uploads`) on a persistent mounted disk so event history, sessions, and uploaded images survive container restarts and redeploys.
3. **Feed Configuration (Opt-In Only):**
   - Keep `python_scraper/sources/sources.example.json` disabled (`"enabled": false` on all entries).
   - Maintain your deployment's authorized feed list in a separate untracked/mounted JSON file and point `SCRAPER_SOURCES_CONFIG` to it, plus optional `SCRAPER_HEALTH_PATH` on persistent storage for 3-error circuit-breaker tracking.
4. **Backups & Upgrades:**
   - Download consistent hot SQLite snapshots anytime from `/review.html` (`GET /api/admin/backup`) or copy `UPLOAD_DIR` alongside the `.db` file after running the CLI backup script:

```bash
npm run backup
```

- Schema migrations (`db.js`) run automatically and idempotently on startup (`PRAGMA user_version = 3` plus `scrape_runs.skipped_details_json`).

## Directory Layout

```text
calendar-prototype/
├── data/               # SQLite schema definition (schema.sql)
├── docs/               # Architecture and HTTP/Feed API documentation
├── public/             # Clean-room static frontend (calendar, submit, review, event detail + maps/linkify/collectorPanel helpers)
├── python_scraper/     # Python 3 polite 4-pattern collector, venues dictionary, 3-layer parser, PDF & text-quality helpers
├── repositories/       # Parameterized SQLite queries (events & sessions)
├── routes/             # Express routers (feedRoutes, eventRoutes, sessionRoutes)
├── scraper/            # Compatibility filter re-export (scraper/filters.js)
├── scripts/            # First-run setup (ensure-env.js), database backup, category backfill, and isolated seed utilities
├── services/           # Validation, ingestion, recurrence, iCalendar, JSON-LD, images, collector streaming, ESM entry guard
├── test/               # Node test suites (workflow, collector_and_maps, startup_entry), Playwright browser suite, fixtures
├── db.js               # SQLite initialization, WAL pragmas & idempotent schema migrations
└── server.js           # HTTP server entrypoint, Helmet security headers, proxy & session gating
```

## Documentation

- [Architecture Guide](docs/ARCHITECTURE.md)
- [HTTP & Feed API Reference](docs/API.md)
- [Contributor Guidelines](CONTRIBUTING.md)
- [Python Collector Guide](python_scraper/README.md)
- [Development Log](DEVLOG.md)
