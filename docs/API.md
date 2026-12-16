# HTTP & Feed API Reference

All JSON API write endpoints expect `Content-Type: application/json`, enforce same-origin browser checks on `POST`/`PUT`/`DELETE`, and return structured `{ "error": "..." }` payloads on failure. Canonical event timestamps use Saskatchewan local time (`America/Regina`, `YYYY-MM-DDTHH:MM`).

## Public Feeds & Server-Rendered Event Pages (Cookie-Free)

Anonymous `GET` requests to these endpoints emit **zero `Set-Cookie` headers** and return `Cache-Control: public, max-age=30, s-maxage=120, stale-while-revalidate=600`:

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/events.ics` | RFC 5545 iCalendar feed of approved events (`?category=`, `?town=`, `?q=`), `Content-Type: text/calendar; charset=utf-8` |
| `GET` | `/events/:id.ics` | Single approved event `.ics` attachment (`Content-Disposition: attachment; filename="event-:id.ics"`), or `404` |
| `GET` | `/event.html?id=:id` | Event detail HTML with server-injected `<script type="application/ld+json">` (`Schema.org/Event`) when approved |

## Public JSON Endpoints

Anonymous `GET /api/events` and `GET /api/events/:id` responses emit zero `Set-Cookie` headers and set `Cache-Control: public, max-age=30, s-maxage=120, stale-while-revalidate=600`. Authenticated or state-changing endpoints return `Cache-Control: no-store`.

| Method | Path | Behavior |
| --- | --- | --- |
| `GET` | `/api/events` | List approved events; supports `status`, `q`, `category`, `town` (Estevan, RM of Estevan, Weyburn, Bienfait, Macoun, Ocean Man First Nation, Pheasant Rump Nakota First Nation, White Bear First Nations, Lampman, Midale, Torquay, Benson, Oxbow, Alameda, Carnduff, Stoughton, Carlyle, or `Online`), `from`, `to`, and `expand=true\|false` for `rrule` occurrences. Non-`approved` `status` requires reviewer auth |
| `GET` | `/api/events/:id` | Return approved event details (plus `recurrence_summary`), or any status for signed-in reviewers |
| `POST` | `/api/events/check-duplicate` | Rate-limited (60 req / 15 min) non-destructive duplicate check returning safe summary fields `{ "duplicates": [...] }` |
| `POST` | `/api/events` | Rate-limited (20 req / 15 min) community event submission, always queued as `pending` |

### Supported Submission & Event Fields

- **Required:** `title`, `start_time`
- **Optional schedule & venue:** `end_time`, `rrule`, `timezone` (defaults to `America/Regina`), `location`, `address`, `municipality`, `province_code` (defaults to `SK`), `attendance_mode` (`offline` \| `online` \| `mixed`), `virtual_url`, `event_status` (`scheduled` \| `cancelled` \| `postponed` \| `rescheduled`)
- **Optional details:** `description`, `category` (`Arts` \| `Community` \| `Family` \| `Sports` \| `Other`), `contact_name`, `contact_phone`, `contact_email`, `photo_url` (`data:image/(jpeg\|png\|webp)` up to 5 MB / 40M px, or HTTPS image URL)

## Collector Ingestion Endpoint

| Method | Path | Auth | Behavior |
| --- | --- | --- | --- |
| `POST` | `/api/ingest` | `X-Ingest-Key` header | Accepts an event object, array, or `{ "events": [...] }` batch from `python_scraper/`, runs filter/dedup rules, extracts safe image URLs (`photo_url`, `image_url`, `image`, `thumbnail_url`), captures compact `skipped_details`, stores filtered records as `status = 'filtered'`, creates valid new records as `status = 'pending'`, and holds changed details in `source_events` for review. Optional `x-collector-managed-run: 1` avoids duplicating `scrape_runs` rows when invoked by `POST /api/admin/scrape` |

Response shape for `POST /api/ingest`:

```json
{
  "created": 6,
  "updated": 0,
  "unchanged": 0,
  "duplicate": 0,
  "filtered": 2,
  "errors": [],
  "results": [{ "title": "...", "id": 12, "outcome": "created" }]
}
```

## Reviewer & Session Endpoints

| Method | Path | Auth | Behavior |
| --- | --- | --- | --- |
| `GET` | `/api/session` | Optional cookie | Returns `{ "authenticated": boolean }` |
| `POST` | `/api/session` | Rate-limited (10 / 15 min) | Sign in with `{ "password": "..." }` and set `HttpOnly; SameSite=Strict` session cookie |
| `DELETE` | `/api/session` | Session cookie | Destroy session and clear cookie |
| `PUT` | `/api/events/:id` | Reviewer session | Update supplied editorial fields |
| `POST` | `/api/events/:id/review` | Reviewer session | Set moderation `status` (`approved` \| `rejected` \| `pending` \| `archived` \| `filtered`) and internal `notes`; returns previous state for Undo |
| `POST` | `/api/events/bulk-review` | Reviewer session | Update status across selected `ids` (or per-item undo payloads) in one SQLite transaction |
| `POST` | `/api/events/archive-past` | Reviewer session | Archive approved events whose end time (or start date end) has passed |
| `GET` | `/api/admin/counts` | Reviewer session | Return live per-status event counts (`pending`, `approved`, `rejected`, `filtered`, `archived`) |
| `GET` | `/api/admin/backup` | Reviewer session | Stream a consistent SQLite `.db` snapshot attachment (`Content-Type: application/vnd.sqlite3`) |
| `POST` | `/api/admin/scrape` | Reviewer session | Concurrency-locked (`409` if busy) streaming trigger executing `python -m python_scraper.run --json` (`PYTHONUNBUFFERED=1`, 180s default timeout) against active feeds and returning counts, per-source breakdown (`sources`), and diagnostics |
| `GET` | `/api/admin/scrape/status` | Reviewer session | Poll live collector run state (`running`, `startedAt`, `finishedAt`, `elapsedMs`, `stage`, `currentSource`, `completedSources`, `totalSources`, `percent`, `logs`, `lastResult`, `lastError`) |
| `POST` | `/api/admin/reclassify` | Reviewer session | Reclassify unlocked (`category_locked = 0`) events and return updated classification counts (`Cache-Control: no-store`) |
| `GET` | `/api/imports` | Reviewer session | List pending source updates and recent ingest runs |
| `POST` | `/api/imports/resolve` | Reviewer session | Accept or dismiss a proposed source snapshot (`{ source_name, source_id, proposed, accept }`) |

Response shape for `GET /api/admin/scrape/status`:

```json
{
  "running": true,
  "startedAt": "2026-12-03T18:00:00.000Z",
  "finishedAt": null,
  "elapsedMs": 4200,
  "stage": "collecting",
  "currentSource": "City of Estevan",
  "completedSources": 2,
  "totalSources": 17,
  "percent": 12,
  "logs": [{ "ts": "2026-12-03T18:00:01.000Z", "level": "info", "text": "Fetching City of Estevan..." }],
  "lastResult": null,
  "lastError": null
}
```
(`stage` is one of `idle | starting | collecting | ingesting | completed | error`; `logs` holds up to 80 `{ ts, level, text }` entries.)
