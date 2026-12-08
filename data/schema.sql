-- One table holds every event. "status" is the heart of the review workflow:
--   pending  = scraped, waiting for a human
--   approved = shown on the public calendar
--   rejected = hidden (kept so we don't scrape it again)
CREATE TABLE IF NOT EXISTS communities (
  slug            TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  region          TEXT NOT NULL DEFAULT 'Southeast Saskatchewan',
  area_note       TEXT,
  is_primary_hub  INTEGER NOT NULL DEFAULT 0 CHECK (is_primary_hub IN (0, 1))
);

CREATE TABLE IF NOT EXISTS organizer_accounts (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_name TEXT NOT NULL,
  contact_name    TEXT NOT NULL,
  email           TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash   TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'verified', 'rejected', 'suspended')),
  created_at      TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  verified_at     TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  title         TEXT NOT NULL,
  description   TEXT,
  start_time    TEXT NOT NULL,          -- ISO 8601, e.g. 2026-11-07T10:00
  end_time      TEXT,
  location      TEXT,
  category      TEXT DEFAULT 'Other',
  source_name   TEXT NOT NULL,          -- e.g. "Sample News"
  source_url    TEXT NOT NULL,          -- link back to the original post
  community_slug TEXT REFERENCES communities(slug) ON DELETE RESTRICT,
  organizer_id  INTEGER REFERENCES organizer_accounts(id) ON DELETE SET NULL,
  event_state   TEXT NOT NULL DEFAULT 'scheduled'
                CHECK (event_state IN ('scheduled', 'cancelled')),
  recurrence_frequency TEXT
                CHECK (recurrence_frequency IN ('daily', 'weekly', 'monthly')),
  recurrence_interval INTEGER CHECK (recurrence_interval BETWEEN 1 AND 4),
  recurrence_until TEXT,
  recurrence_weekdays TEXT,
  latitude REAL,
  longitude REAL,
  coordinates_verified INTEGER NOT NULL DEFAULT 0
                    CHECK (coordinates_verified IN (0, 1)),
  verified_tags TEXT NOT NULL DEFAULT '[]',
  verified_tag_evidence TEXT,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  review_notes  TEXT,
  reviewed_at   TEXT,
  scraped_at    TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (source_url, title, start_time) -- stops the same event being saved twice
);

CREATE TABLE IF NOT EXISTS event_flyers (
  event_id       INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
  filename       TEXT NOT NULL,
  content_type   TEXT NOT NULL,
  content        BLOB NOT NULL,
  uploaded_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS organizer_event_requests (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id        INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  organizer_id    INTEGER NOT NULL REFERENCES organizer_accounts(id) ON DELETE CASCADE,
  request_type    TEXT NOT NULL CHECK (request_type IN ('edit', 'cancellation')),
  proposed_json   TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewer_notes  TEXT,
  submitted_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at     TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_one_pending_organizer_request
  ON organizer_event_requests(event_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS organizer_event_revisions (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id          INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  request_id        INTEGER NOT NULL REFERENCES organizer_event_requests(id) ON DELETE CASCADE,
  organizer_id      INTEGER NOT NULL REFERENCES organizer_accounts(id) ON DELETE CASCADE,
  change_type       TEXT NOT NULL CHECK (change_type IN ('edit', 'cancellation')),
  decision          TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  previous_json     TEXT NOT NULL,
  proposed_json     TEXT NOT NULL,
  reviewer_notes    TEXT,
  created_at        TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
