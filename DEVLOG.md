# Development Log — Community Calendar Prototype (`js-playground`)

## Session 1 — Environment Setup & Cold Storage Schema

- **Goal:** Configure local Node.js runtime and prepare database schema for historical archiving.
- **Changes Made:**
  - Verified local Node.js environment, installed dependencies (`express`, `cheerio`), and tested offline scraping (`npm run scrape`).
  - Updated `data/schema.sql` to add `'archived'` to the `status` check constraint so finished events can move to cold storage without cluttering the active calendar.
  - Verified `db.js` auto-initializes missing SQLite database files on boot from `data/schema.sql`.
  - Committed and pushed schema baseline to `js-playground` (`46a3ad0`).

## Session 2 — Optional Contact Fields, CRUD Endpoints & UUIDs

- **Goal:** Expand event schema to match organizer scope notes, keep phone numbers optional, and prevent manual submission ID collisions.
- **Changes Made:**
  - Expanded `data/schema.sql` with optional (`NULL`-allowed) fields: `address`, `contact_name`, `contact_phone`, `contact_email`, `photo_url`, and `attachments`.
  - Added `POST /api/events` and `PUT /api/events/:id` routes to `server.js` for user event submissions and easy detail updates.
  - Upgraded manual submission `source_url` keys from `Date.now()` to `crypto.randomUUID()` for collision-free unique identifiers.
  - Created `DEVLOG.md` to track architectural decisions and progress across sessions.

## Session 3 — Public/Admin Split, Image Uploader, Phone Formatting, Social Share & November Theme

- **Goal:** Separate public-facing pages from the administrator dashboard, build a clean submission form with 4K camera-roll photo optimization, upgrade the event detail view, and modernize the November color theme.
- **Changes Made:**
  - Separated public navigation (`Calendar`, `Submit event`) in `public/index.html` and `public/event.html` from the internal Admin Dashboard (`public/review.html`).
  - Upgraded `public/review.html` and `public/js/review.js` into an Admin Dashboard with `Pending`, `Live Approved`, and `Cold Storage (Archived)` filter tabs, inline `<dialog>` event editing (`PUT /api/events/:id`), and one-click past event archiving (`POST /api/events/archive-past`).
  - Redesigned `public/submit.html` into a centered two-column card layout with friendly Estevan placeholders and optional organizer contact fields.
  - Added client-side `<canvas>` image compression (`1280px` max width), `600×315px` minimum dimension validation, a click-to-expand full-size preview `<dialog>`, and live `(306) 555-1234` phone auto-formatting in `public/js/submit.js`, backed by a `10mb` JSON payload limit in `server.js`.
  - Upgraded `public/event.html` and `public/js/event.js` with right-aligned `Month View` and `List View` navigation buttons (`?view=month` / `?view=list` support in `public/js/calendar.js`), event posters, formatted organizer contact badges, native mobile sharing (`navigator.share`), and official Facebook and X share buttons.
  - Updated `:root[data-season="fall"]` in `public/style.css` to a modern, inclusive November Autumn Harvest & Slate color palette.
  - Added an optional `account_id TEXT` column in `data/schema.sql` and `x-account-id` / body hook in `server.js` (`POST /api/events`) to support future Single Sign-On (SSO) and mobile app account linking while keeping open guest submissions active.

## Session 4 — Codex implementation and three-tier refactor

Work completed on November 11, 2026 (America/Regina), building on `js-playground` for the `Codex` branch.

### Implementation

- Completed the dashboard's edit, status-filter, rejection and archive controls. Inspection showed that Session 3's dashboard markup had controls whose JavaScript and archive endpoint still needed implementation.
- Added reviewer sign-in, SQLite-backed sessions, protected editing and review endpoints, and public visibility rules that exclude unpublished events and internal review notes.
- Added server-side validation, request rate limits, browser origin checks and consistent JSON errors. Publicly supplied account IDs are ignored pending a verified account system.
- Added server-side photo decoding, resizing and JPEG file storage. Historical Base64 images remain readable and are reprocessed when their event is edited.
- Added a transactional upgrade for older event tables, preserving event IDs and records, plus a SQLite backup command.
- Added stable source identity tracking, proposed source updates, reviewer acceptance or dismissal, and persisted import history. Repeated imports preserve published editorial details until review.
- Fixed Facebook and X sharing URLs, displayed event details in Saskatchewan time, and served FullCalendar locally.

### Architecture

- `routes/eventRoutes.js` handles HTTP parameters and responses for event and import endpoints.
- `services/eventService.js` handles event visibility, review, archive decisions and scraper filtering. Supporting services handle field validation, image processing, ingestion and password comparison.
- `repositories/eventRepository.js` owns event and ingestion SQL, using placeholder parameters and argument arrays. Session persistence lives in `repositories/sessionRepository.js`.
- `server.js` initializes Express and middleware, mounts event and session routers, and handles startup and shutdown. `app.js` retains the application-factory export for existing callers.
- `scraper/filters.js` re-exports the service filter for compatibility. The scraper runner records results through service and repository functions.
- Restored the requested 10 MB JSON parser limit. Schema constraints were preserved during the refactor.
- Updated setup and API documentation and added a GitHub Actions test workflow.

### Verification

- All nine backend tests passed, covering legacy database migration, public/private visibility, editing, approval, archiving, input validation, image storage, scraper updates, JSON errors and rate limits.
- Payload checks accepted a 9 MB JSON request and rejected a request exceeding 10 MB with a JSON error.
- Chrome workflow passed for submission, reviewer login, editing, approval, desktop calendar, event details and the mobile list view.
- Scraper command checks added five sample events on the first run and zero on the second. Direct server startup passed.
- Database backup command and whitespace checks passed. The dependency audit reported zero known vulnerabilities when checked during implementation.

### Remaining work

- Add verified live municipal/partner feed URLs in an untracked `sources.json` config when deploying publicly.
- Optionally add per-moderator accounts or external notifications if moving beyond single shared reviewer credentials.

## Session 5 — Hybrid Clean-Room Collector, Regional Normalization & Public Deployment Hardening

- **Goal:** Upgrade regional coverage, ingestion reliability, moderation ergonomics, and public deployment readiness on branch `feat/hybrid-clean-room`.
- **SQLite v3 & Ingestion Reliability:**
  - Enabled WAL mode, foreign keys, and `busy_timeout = 5000`; added transactional v3 schema migrations (`raw_payload_json`, `content_hash`, `classification_source`, `classifier_version`, `category_locked`) and `scrape_runs.skipped_details_json`.
  - Filtered internal metadata keys from `source_events` diffs so metadata-only re-scrapes never create empty `Source update` cards.
  - Captured compact `{ title, source_url, reason }` entries (capped at 200 per run) in `scrape_runs` with an expandable `Show skipped (N)` table in `/review.html`.
- **Modular Python Collector & Universal 3-Layer Extraction:**
  - Added `python_scraper/venues.py` normalizing Southeast Saskatchewan towns (`Estevan`, `Weyburn`, `Bienfait`, `Macoun`, `Carlyle`, `Oxbow`, `Lampman`, `Midale`, `Stoughton`, `Carnduff`, `Alameda`, `Torquay`, `Benson`, `RM of Estevan`), facilities (`Affinity Place`, `Access Communications Aquatic Centre`, `Power Dodge Arena`, `Power Dodge Curling Centre`, `Souris Valley Museum`, `Orpheum Theatre`, `Royal Canadian Legion Br. 60`, etc.), and Treaty 4 First Nations (`Ocean Man First Nation`, `Pheasant Rump Nakota First Nation`, `White Bear First Nations` including `Bear Claw` and `Carlyle Lake` aliases).
  - Implemented 4 reusable collector patterns (`estevan_ca.py`, `schedule_api.py`, `regional_hubs.py`, `pdf_schedule.py`, `ics_feed.py`) with HTTP `304`/SHA-256 unchanged skipping and a 3-error circuit breaker (`SourceHealthTracker`).
  - Built universal 3-layer HTML extraction (`JSON-LD/.ics/Tribe` -> `HTML calendar widgets/tables/cards` -> `plain-text upcoming lists & bounded weekly recurrences`), noise/utility filtering, and strict priority status detection preventing false-positive `cancelled` tags on cancellation policy boilerplate.
- **Public UI & Admin UX Polish:**
  - Added clickable Category, Venue, and Status pills, explicit `URLSearchParams` synchronization, persistent view/date/filter return links, quick range presets (`Today`, `This Weekend`, `This Month`, `Next 30 Days`), month/year jump selectors, right-side Agenda card thumbnails/excerpts, server-backed `/api/admin/scrape/status` polling, and a pixelated matrix active state inside the Run Collector button.
- **Deployment Hardening & Repo Hygiene:**
  - Hardened `server.js` for reverse-proxy HTTPS deployments (`TRUST_PROXY`, `PUBLIC_BASE_URL`, `HOST`, `PORT`, `referrerPolicy`, strict production secret validation with placeholder rejection), refreshed `.env.example` and `.gitignore`, and kept all templates in `python_scraper/sources/sources.example.json` disabled by default.

## Session 6 — Zero-Config Startup, Garbled PDF Handling, Review/Calendar UX Polish & Windows ESM Startup Fix

- **Goal:** Remove fresh-clone setup friction, harden PDF and image ingestion, modernize admin collector visibility and calendar/review links, and resolve the Windows ESM startup regression on `feat/hybrid-clean-room`.
- **Zero-Config Local Onboarding & Empty DB Defaults:**
  - Added `AUTO_SEED=false` and `SEED_SAMPLE_DATA=false` defaults in `.env.example` and `scripts/seed.js` (`--force` required manually; permanently blocked in `NODE_ENV=production`) so fresh clones start with `0` pre-populated events.
  - Updated `scripts/ensure-env.js` (`ensureLocalSetup`, `ensureEnvFile`, `ensureSourcesConfig`) and `server.js` startup initialization to auto-generate `.env` (`ADMIN_PASSWORD=local-review-pass`) and `python_scraper/sources/sources.json` (17 verified Southeast Saskatchewan feeds enabled) outside CI/production unless `SCRAPER_SOURCES_CONFIG` is explicitly set.
- **Garbled PDF Font-Encoding Protection:**
  - Added `python_scraper/text_quality.py` and `python_scraper/pdf_extract.py` (integrated into `pdf_schedule.py`, `estevan_library.py`, `normalizer.py`, and `filters.py`) to detect scrambled PDF glyph encodings, replace unreadable titles with clean human-readable fallback titles, and preserve original PDF `source_url` links for reviewers.
- **Live Collector Progress & Collapsed Back-Room Terminal Log:**
  - Updated `python_scraper/run.py` to emit `[PROGRESS]` updates to `stderr` while keeping `stdout` clean for `--json`; updated `services/collectorService.js` to stream output with `spawn` (`PYTHONUNBUFFERED=1`, 180s default timeout) into `services/collectorState.js` (`GET /api/admin/scrape/status`).
  - Added `public/js/collectorPanel.js` displaying live stage/elapsed/source progress bars while keeping the back-room terminal log collapsed (`Show log`, `aria-expanded="false"`) on page load and resetting to hidden whenever a new run starts.
- **Public Calendar, Map Links & Admin Review UX Polish:**
  - Added `public/js/maps.js` (`buildMapUrl`, `formatPlace`) rendering clickable Google Maps address/venue links (`rel="noopener noreferrer"`).
  - Updated `public/js/calendar.js` and `public/style.css` so agenda card descriptions navigate cleanly to the event detail page without intercepting nested map links or buttons.
  - Added `public/js/linkify.js` (`renderLinkedText`, `resolveSafeImageUrl`) to make URLs inside the **Source changes** diff table clickable and validate safe image URLs; updated `parsers.py`, `normalizer.py`, `services/ingestion.js` (`extractIngestPhotoUrl`), and `public/js/review.js` so scraped event thumbnails display cleanly beside review cards and hide gracefully on load error.
- **Windows ESM Main-Module Fix & Documentation Sync:**
  - Added `services/isMainModule.js` normalizing `realpathSync` and case-insensitive `win32` `file://` URL matching across `scripts/ensure-env.js`, `scripts/seed.js`, and `server.js`, fixing the Windows regression where lowercase `c:\...` paths exited `npm start` silently with code `0`.
  - Added `test/collector_and_maps.test.js` and `test/startup_entry.test.js` (isolated fresh-tree `npm start` + `isMainModule` checks) and synchronized all project Markdown documentation (`README.md`, `docs/ARCHITECTURE.md`, `docs/API.md`, `python_scraper/README.md`, `AGENTS.md`, `CONTRIBUTING.md`, `DEVLOG.md`).
