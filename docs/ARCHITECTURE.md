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
├─────────────────────────────────────────────────────────────────────────┤
│ repositories/  eventRepository.js │ sessionRepository.js                │
├─────────────────────────────────────────────────────────────────────────┤
│ db.js          SQLite WAL + Transactional PRAGMA user_version (v2)      │
└─────────────────────────────────────────────────────────────────────────┘
```

## Key Architectural Decisions

### 1. Cookie-Free Public Feeds & Conditional Session Middleware

- `routes/feedRoutes.js` (`/events.ics`, `/events/:id.ics`, `/event.html`) and static assets mount **before** `express-session`.
- Anonymous `GET /api/events` and `GET /api/events/:id` requests with no `Cookie` header bypass session initialization entirely and return `Cache-Control: public, max-age=30, s-maxage=120, stale-while-revalidate=600` with **zero `Set-Cookie` headers**.
- Reviewer authentication (`POST /api/session`), moderation actions, and write operations always traverse `express-session` backed by `SQLiteSessions` and receive `Cache-Control: no-store`.

### 2. Data Model & Deduplication (`data/schema.sql`, `db.js`)

- `db.js` runs idempotent transactional migrations up to `PRAGMA user_version = 2` while preserving historical `v1` rows.
- Every event carries normalized venue fields (`municipality`, `province_code` defaulting to `SK`, `attendance_mode` in `offline | online | mixed`, `virtual_url`), explicit `event_status` (`scheduled | cancelled | postponed | rescheduled`), optional RFC 5545 `rrule`, `timezone` (`America/Regina`), moderation status (`pending | approved | rejected | archived | filtered`), and `dedup_fingerprint` (SHA-256 over normalized title, municipality/location, and start timestamp).
- `POST /api/events/check-duplicate` combines `dedup_fingerprint` matches with same-day canonical title comparisons to warn submitters non-destructively before duplicate entries reach the review queue.

### 3. Timezone & Recurrence Safety (`America/Regina`)

- Saskatchewan observes Central Standard Time (`UTC-06:00`) year-round without Daylight Saving Time.
- Dates and times are stored in canonical `YYYY-MM-DDTHH:MM` wall-clock format with `timezone = 'America/Regina'`.
- `services/recurrence.js` expands `rrule` series over UTC-aligned wall dates so server host timezones never drift occurrences, while `services/ical.js` emits an explicit `VTIMEZONE` component alongside master `VEVENT` + `RRULE` properties.

### 4. Collector Pipeline & Provenance (`python_scraper/`)

- `PoliteFetcher` (`python_scraper/fetcher.py`) blocks prohibited third-party domains, parses `robots.txt`, applies per-domain request delays, honors `Retry-After`, and stores conditional `ETag`/`Last-Modified` validators.
- Parsed JSON-LD and `.ics` payloads pass through `filters.py` (spam/blocklist, category inference, `[Cancelled]`/`[Postponed]`/`[Rescheduled]` extraction) and are normalized into `POST /api/ingest`.
- Updated external listings preserve live editorial edits in `source_events.proposed` until a reviewer explicitly accepts or dismisses the change.
