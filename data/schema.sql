-- One table holds every event. "status" is the heart of the review workflow:
--   pending  = submitted or collected, waiting for a human reviewer
--   approved = shown on the public calendar
--   rejected = hidden (kept so we don't ingest it again)
--   archived = past events moved out of active views
--   filtered = automatically rejected by ingestion rules (with filter_reason)
CREATE TABLE IF NOT EXISTS events (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  title              TEXT NOT NULL,
  description        TEXT,
  start_time         TEXT NOT NULL,          -- ISO 8601 local, e.g. 2026-12-08T19:00
  end_time           TEXT,
  location           TEXT,
  address            TEXT,
  municipality       TEXT,
  province_code      TEXT NOT NULL DEFAULT 'SK',
  attendance_mode    TEXT NOT NULL DEFAULT 'offline' CHECK (attendance_mode IN ('offline','online','mixed')),
  virtual_url        TEXT,
  contact_name       TEXT,
  contact_phone      TEXT,
  contact_email      TEXT,
  photo_url          TEXT,
  attachments        TEXT,
  account_id         TEXT,

  category              TEXT DEFAULT 'Community',
  event_status          TEXT NOT NULL DEFAULT 'scheduled' CHECK (event_status IN ('scheduled','cancelled','postponed','rescheduled')),
  rrule                 TEXT,
  timezone              TEXT NOT NULL DEFAULT 'America/Regina',
  dedup_fingerprint     TEXT,
  raw_payload_json      TEXT,
  content_hash          TEXT,
  classification_source TEXT,
  classifier_version    TEXT,
  category_locked       INTEGER NOT NULL DEFAULT 0,
  source_name           TEXT NOT NULL,          -- e.g. "Southeast SK Seed" or feed source
  source_url            TEXT NOT NULL,          -- link back to the original post
  external_source_id TEXT,
  external_uid       TEXT,
  license_type       TEXT CHECK (license_type IS NULL OR license_type IN ('first_party_submission','written_partner_agreement','open_municipal_feed')),
  status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','archived','filtered')),
  filter_reason      TEXT,
  review_notes       TEXT,
  reviewed_at        TEXT,
  scraped_at         TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (source_url, title, start_time) -- stops the same event being saved twice
);
