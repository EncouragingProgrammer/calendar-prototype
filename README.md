# Southeast Saskatchewan Community Calendar

A clean-room, accessible regional events platform serving **Estevan**, **Weyburn**, **Bienfait**, **Macoun**, and **Ocean Man First Nation**. Built as a **Node.js / Express + SQLite** modular monolith paired with a **zero-dependency Python stdlib feed collector**, the application unifies verified municipal feeds and community submissions behind a human moderation queue before publishing to a mobile-first agenda UI, RFC 5545 `.ics` feeds, and Schema.org `Event` JSON-LD pages.

## Architecture Overview

```mermaid
flowchart LR
  Feeds["Authorized Municipal & Community Feeds (.ics / JSON-LD)"] --> Collector["python_scraper/ Collector (robots.txt + Rate Limit + ETag)"]
  Submissions["Organizer Submissions (submit.html)"] --> ApiEvents["POST /api/events + Duplicate Check"]
  Collector -->|"POST /api/ingest (X-Ingest-Key)"| Ingestion["Ingestion, Filtering & Dedup Fingerprint"]
  ApiEvents --> Moderation["SQLite pending Queue (review.html)"]
  Ingestion --> Moderation
  Moderation -->|"Moderator Approval"| Published["Approved Regional Events (America/Regina)"]
  Published --> AgendaUI["Mobile-First Agenda, Month & Week UI (WCAG 2.2 AA)"]
  Published --> IcsFeed["GET /events.ics & /events/:id.ics (RFC 5545)"]
  Published --> JsonLd["GET /event.html?id=... (SSR Schema.org JSON-LD)"]
```

## Production Capabilities

- **Mobile-First Day-Grouped Agenda & Grid Switcher:** Launches directly into a sticky-header day-grouped agenda (`?view=agenda`) with a segmented `<button aria-pressed>` switcher for Month (`?view=month`) and Week (`?view=week`) views synced via `history.replaceState`.
- **WCAG 2.2 AA Accessibility:** Zero duplicate DOM IDs, skip-to-content navigation, `>= 44x44px` interactive targets, visible `:focus-visible` outlines, and every category color paired with an inline `aria-hidden` SVG icon plus visible text label at `>= 4.5:1` contrast.
- **RFC 5545 iCalendar Subscriptions:** Filterable `GET /events.ics` (`?town=`, `?category=`, and `?q=`) and per-event `GET /events/:id.ics` downloads with `America/Regina` `VTIMEZONE` definitions, escaped text, `STATUS` mapping (`CONFIRMED`, `TENTATIVE`, `CANCELLED`), and master `RRULE` support.
- **Server-Rendered Schema.org JSON-LD:** `GET /event.html?id=...` embeds validated `Schema.org/Event` structured data directly in `<head>` covering `EventScheduled`/`EventCancelled`/`EventPostponed`/`EventRescheduled`, `Place` (`PostalAddress` in `SK`), and `VirtualLocation`.
- **Cookie-Free Edge Caching:** Public `GET` endpoints (`/events.ics`, `/events/:id.ics`, `/event.html`, anonymous `/api/events`, anonymous `/api/events/:id`) emit **zero `Set-Cookie` headers** and set `Cache-Control: public, max-age=30, s-maxage=120, stale-while-revalidate=600`.
- **Moderation & Duplicate Detection:** Community submissions and ingested feed updates pass through an authenticated `pending` review dashboard (`/review.html`), supported by SHA-256 deduplication fingerprints and non-destructive duplicate warnings on `POST /api/events/check-duplicate`.

## Ethical Collection & Attribution Governance

- **Verified Sources Only:** Live data enters only from community organizers (`/submit.html`) or authorized open municipal, public library, recreation, and written-partner `.ics` / Schema.org JSON-LD feeds configured in `python_scraper/`.
- **Strict Policy Controls:** `PoliteFetcher` validates `robots.txt` rules, sends a transparent collector `User-Agent`, enforces per-host rate limiting, caches `ETag`/`Last-Modified` validators, and maintains a hard policy denylist rejecting unauthorized scraping targets.
- **Provenance & Moderation Gate:** Collected records retain `source_name`, `source_url`, `external_source_id`, `external_uid`, and `license_type`, and are held in `pending` (or `filtered` with `filter_reason`) until human approval.

## 5-Minute Quick Start

Prerequisites: **Node.js >= 22.13** and **Python 3.10+**.

```powershell
# 1. Install Node.js dependencies
npm install

# 2. Configure local environment secrets
Copy-Item .env.example .env
# Edit .env to set strong ADMIN_PASSWORD, SESSION_SECRET, and INGEST_API_KEY values

# 3. Start the web server (default http://127.0.0.1:3000)
npm start
```

Verify installation and end-to-end behavior in an isolated temporary test database:

```powershell
npm test
npm run test:browser
```

To run the Python collector against a verified feed configuration file (zero external pip installs required):

```powershell
python -m python_scraper.run --sources-config path\to\sources.json --dry-run
python -m python_scraper.run --sources-config path\to\sources.json
```

## Directory Layout

```text
calendar-prototype/
├── data/               # SQLite schema definition (schema.sql, version 2)
├── docs/               # Architecture and HTTP/Feed API documentation
├── public/             # Clean-room static frontend (Agenda UI, submit, review, event detail)
├── python_scraper/     # Zero-dependency Python 3 polite feed collector and normalizer
├── repositories/       # Parameterized SQLite queries (events & sessions)
├── routes/             # Express routers (feedRoutes, eventRoutes, sessionRoutes)
├── scraper/            # Compatibility filter re-export (scraper/filters.js)
├── scripts/            # Operational database backup utility & isolated dev tooling
├── services/           # Validation, ingestion, recurrence, iCalendar, JSON-LD, images
├── test/               # Node test suite, Playwright browser suite, and isolated fixtures
├── app.js              # Express application factory export
├── db.js               # SQLite initialization & transactional PRAGMA user_version migrations
└── server.js           # HTTP server entrypoint, Helmet CSP, rate limiters, session gating
```

## Documentation

- [Architecture Guide](docs/ARCHITECTURE.md)
- [HTTP & Feed API Reference](docs/API.md)
- [Contributor Guidelines](CONTRIBUTING.md)
- [Python Collector Guide](python_scraper/README.md)

## Team Credits

Developed by the **Southeast College Computer Systems Technology & Technician Program (CSTTP)** project team in Estevan, Saskatchewan, combining Node.js/Express application engineering with clean-room Python data collection.
