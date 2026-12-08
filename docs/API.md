# API contract

Both backends (Python on `py-playground`, JavaScript on `js-playground`) implement the shared event endpoints.
The frontend in `public/` only talks to these, so it works with either backend. The regional community catalog and filter below are currently a Python backend extension.

The Python backend also exposes `GET /health` for a local startup check. This endpoint is not required by the frontend contract.
Reviewer and collector routes are local-only and require a reviewer session. `POST /api/reviewer/login` accepts `{"password": "..."}`; `GET /api/reviewer/session` reports the current browser session and `POST /api/reviewer/logout` clears it.

| Method | Path | What it does |
|---|---|---|
| GET | `/api/events?status=approved&category=Arts&q=craft&community=weyburn&from=2026-06-01&to=2026-06-30&tag=free` | List events. All query params optional. `status` defaults to `approved`; `community` is an exact community slug; `from` and `to` are inclusive `YYYY-MM-DD` dates applied to each event occurrence. `tag` may be `free`, `family-friendly`, or `accessibility`. Unknown community slugs/tags, invalid dates, and reversed date ranges return 400. |
| GET | `/api/events/:id` | One event, or 404. |
| GET | `/events.ics` | Download the filtered approved-event feed as an iCalendar file. Accepts the same `q`, `category`, `community`, `from`, `to`, and `tag` filters as the public event list. |
| GET | `/events/:id.ics` | Download one approved event or its full recurring series as an iCalendar file. |
| PATCH | `/api/events/:id/community` | Local reviewer only. Body `{"community_slug": "weyburn"}` assigns a known community, or `{"community_slug": null}` clears it. Pending and approved events can be changed. |
| PATCH | `/api/reviewer/events/:id/tags` | Local reviewer only. Body `{"tags": ["free"], "evidence": "Ticket details in the original listing"}`. Tags are only public after a reviewer explicitly verifies them; selected tags require an evidence note. |
| POST | `/api/events/:id/review` | Body `{"status": "approved" or "rejected", "notes": "optional"}`. Sets status and reviewed_at. |
| GET | `/api/communities` | Python extension: list the canonical community slugs and regional metadata. |
| GET | `/api/categories?status=approved` | Python extension: list distinct categories for the selected status. Pending/rejected categories require reviewer sign-in. |
| GET | `/api/reviewer/map-events` | Reviewer only. List approved, scheduled events for map-location review. Unverified coordinates are omitted. |
| PATCH | `/api/reviewer/map-events/:id` | Reviewer only. Body `{"latitude": 49.15, "longitude": -102.99, "verified": true}` stores a reviewer-confirmed pin. Send both coordinates as `null` to remove it. Only verified pins are returned publicly. |
| POST | `/api/collector/run` | Local reviewer only: run configured sources and return per-source collection totals. |

An event looks like this.

```json
{
  "id": 1,
  "title": "Fall Craft Fair",
  "description": "Over 40 local makers...",
  "start_time": "2026-11-07T10:00",
  "end_time": null,
  "location": "Community Hall",
  "category": "Arts",
  "source_name": "Sample News",
  "source_url": "https://example.com/news/fall-craft-fair",
  "verified_tags": ["free"],
  "status": "approved",
  "community": {
    "slug": "weyburn",
    "name": "Weyburn",
    "region": "Southeast Saskatchewan",
    "area_note": null,
    "is_primary_hub": false
  }
}
```

Public event cards identify reviewer-approved events and show their source or verified-organizer attribution. The public API returns only the verified tag slugs; reviewer evidence notes remain private. Tags must be confirmed by the original source or submitted flyer and are never inferred from event text or venue. Calendar downloads use Saskatchewan local time for stored local event times and UTC in the iCalendar output; all-day end dates are represented with the required exclusive end date.

`community` is `null` when an event has no explicit community assignment. Source adapters may provide a known `community_slug` when they can identify the event's community from the source itself. Do not infer it from venue text or broad region; migrated events remain unassigned.

The community catalog includes Estevan as the selectable primary hub, plus Ocean Man First Nation, White Bear First Nations, Pheasant Rump Nakota First Nation, Weyburn, Macoun, Bienfait, Carlyle, Oxbow, Carnduff, Stoughton, Lampman, Frobisher, Midale, Arcola, Roche Percee, and Outram. The three First Nations include their area notes in the catalog.

The review response has this shape:

```json
{
  "ok": true,
  "event_id": 1,
  "status": "approved",
  "reviewed_at": "2026-11-16T17:00:00+00:00"
}
```

Pending and rejected event listings, non-approved event details, review actions, and collector runs require a signed-in local reviewer. The development password defaults to `local-review-pass`; set `CALENDAR_REVIEW_PASSWORD` to override it. The server binds to `127.0.0.1` by default, and this prototype should not be exposed to a network.

The review queue includes a community selector for each pending event. The approved-event curation panel also lets reviewers assign or clear communities for existing approved events. Assignments are explicit reviewer decisions; the application does not infer a community from the venue or surrounding region.

The configured live source is the iCalendar subscription at <https://estevanevents.ca/calendar.ics>. The City of Estevan's [upcoming events page](https://www.estevan.ca/upcoming-events/) links to Estevan Events as its community calendar. The source's `robots.txt` requests a 10-second crawl delay; the adapter enforces that between fetches. This feed is enabled for local testing and review only. Get permission before republishing its event content elsewhere. Events are not assigned to a community from venue text; the feed does not supply a canonical community field.

The local collector also reads public event cards from the [Southeast Regional Library events page](https://southeastlibrary.ca/events) and the [City of Estevan aquatic drop-in schedule](https://www.estevan.ca/aquatic-drop-in-schedule/). Library flyers retain their original event or document URL. The aquatic schedule's published image is OCRed and expanded into dated occurrences only when the image clearly identifies its date range, weekdays, activities, and times. OCR requires the Python packages in `requirements.txt` and a separately installed Tesseract executable. The extractor recognizes the standard Windows install path, `TESSERACT_CMD`, or an executable on `PATH`; missing Tesseract is reported as a source error.

PDF/image text extraction prefers readable embedded PDF text and falls back to OCR for scanned or garbled pages. Document input is limited to 12 MB and PDFs to 30 pages. All source imports remain pending for local review. There is no direct Royal Canadian Legion collector: the official local Legion page points to Facebook, which prohibits automated data collection without express written permission. The general Estevan Events feed may carry Legion listings but is not a dedicated Legion source.

## Organizer portal

Organizer registration and management are local-only in this prototype. A registration creates a `pending` account; a reviewer must verify it before the organizer can sign in. Passwords are stored with Werkzeug password hashing. Account verification is a manual local review and does not send email.

| Method | Path | Access | Behavior |
|---|---|---|---|
| POST | `/api/organizer/register` | Local browser | Register an organization with contact details and a password; account waits for reviewer verification. |
| GET | `/api/organizer/session` | Local browser | Report the current organizer session. |
| POST | `/api/organizer/login` | Local browser | Sign in only when the account is verified. |
| POST | `/api/organizer/logout` | Local browser | Clear the session. |
| GET | `/api/organizer/events` | Verified organizer | List only events owned by the signed-in organization, plus its request statuses. |
| POST | `/api/organizer/events` | Verified organizer | Submit an event as pending. Accepts JSON or multipart form data with an `event` JSON field and optional `flyer` file (PDF, PNG, JPG, or WebP; maximum 12 MB). Flyer uploads are private and are not served from the public calendar. |
| GET | `/api/organizer/events/:id/flyer` | Event owner | Download the private flyer attached to an owned event. |
| POST | `/api/organizer/events/:id/requests` | Event owner | Submit a complete edit request or a cancellation request. The approved event remains unchanged until reviewer approval. |
| GET | `/api/organizer/events/:id/history` | Event owner | Read the before/proposed values and decision for each reviewed request. |
| GET | `/api/reviewer/events/:id/flyer` | Local reviewer | Download a submitted flyer for event review. |
| GET | `/api/reviewer/organizers?status=pending` | Local reviewer | List registration requests. Status may also be `verified`, `rejected`, or `suspended`. |
| PATCH | `/api/reviewer/organizers/:id` | Local reviewer | Set account status to `verified`, `rejected`, or `suspended`. |
| GET | `/api/reviewer/organizer-requests?status=pending` | Local reviewer | List proposed event edits and cancellations awaiting review. |
| POST | `/api/reviewer/organizer-requests/:id/review` | Local reviewer | Approve or reject a change, with an optional reviewer note; writes a revision record. Approved cancellations set `event_state` to `cancelled` and remain visibly marked in the public calendar. |

Event submissions and recurrence expansion are bounded to one year. Public calendar reads expand approved recurring series into dated occurrences; reviewer and organizer views retain the single series record. Public event responses omit organizer account IDs and contact details, and do not include flyer attachments. Flyer data is stored in the local SQLite database, is checked against its file signature, and is only downloadable by its owning organizer or a signed-in local reviewer. This local prototype does not provide external email verification, password reset, or production identity management.

An organizer event body contains the event fields documented above, plus an optional recurrence object:

```json
{
  "title": "Weekly Community Walk",
  "start_time": "2027-01-04T10:00",
  "end_time": "2027-01-04T11:00",
  "category": "Community",
  "community_slug": "weyburn",
  "recurrence": {
    "frequency": "weekly",
    "interval": 1,
    "until": "2027-03-31",
    "weekdays": ["MO", "WE"]
  }
}
```

`frequency` is `daily`, `weekly`, or `monthly`; `interval` is 1–4; `until` is required and must be within 366 days after the start. Weekly schedules require weekday codes (`MO` through `SU`). To make a change request, add `"type": "edit"` to the complete event body. A cancellation request body is `{"type": "cancellation"}`. An organizer can request changes only for its own approved, scheduled events, with one open request per event. Approval updates the event or marks it cancelled; rejection leaves it unchanged. Both decisions store the previous and proposed snapshots in revision history.
