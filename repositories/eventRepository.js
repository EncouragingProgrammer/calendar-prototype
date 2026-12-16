import { db } from '../db.js';

const editable = [
  'title', 'description', 'start_time', 'end_time', 'location', 'address',
  'municipality', 'province_code', 'attendance_mode', 'virtual_url',
  'category', 'event_status', 'rrule', 'timezone', 'dedup_fingerprint',
  'raw_payload_json', 'content_hash', 'classification_source',
  'classifier_version', 'category_locked',
  'contact_name', 'contact_phone', 'contact_email', 'photo_url',
  'external_source_id', 'external_uid', 'license_type',
];

export function getEvent(id) {
  return db.prepare('SELECT * FROM events WHERE id = ?').get(id);
}

export function countByStatus() {
  const counts = { pending: 0, approved: 0, rejected: 0, filtered: 0, archived: 0 };
  const rows = db.prepare('SELECT status, COUNT(*) AS count FROM events GROUP BY status').all();
  for (const row of rows) {
    if (row.status in counts) counts[row.status] = Number(row.count);
  }
  return counts;
}

export function listEvents({ status, q = '', category = '', town = '' }) {
  const like = `%${q}%`;
  const normalizedTown = String(town || '').trim();
  const isOnlineFilter = normalizedTown.toLowerCase() === 'online' ? 1 : 0;
  return db.prepare(`SELECT * FROM events WHERE status = ?
    AND (? = '' OR title LIKE ? OR COALESCE(description, '') LIKE ? OR COALESCE(location, '') LIKE ? OR COALESCE(municipality, '') LIKE ?)
    AND (? = '' OR category = ?)
    AND (? = '' OR (? = 1 AND (attendance_mode IN ('online', 'mixed') OR LOWER(COALESCE(municipality, '')) = 'online')) OR (? = 0 AND LOWER(COALESCE(municipality, '')) = LOWER(?)))
    ORDER BY start_time, id`).all(
    status,
    q, like, like, like, like,
    category, category,
    normalizedTown, isOnlineFilter, isOnlineFilter, normalizedTown,
  );
}

export function createEvent(event, source, initialStatus = 'pending', filterReason = null) {
  const cols = [...editable, 'source_name', 'source_url', 'status', 'filter_reason'];
  const placeholders = cols.map(() => '?').join(', ');
  const params = [
    ...editable.map(key => event[key] ?? null),
    source.name,
    source.url,
    initialStatus,
    filterReason,
  ];
  const result = db.prepare(`INSERT INTO events (${cols.join(', ')}) VALUES (${placeholders})`).run(...params);
  return Number(result.lastInsertRowid);
}

export function createFilteredEvent(raw, source, reason) {
  const result = db.prepare(`INSERT OR IGNORE INTO events (
    title, description, start_time, end_time, location, address,
    municipality, province_code, attendance_mode, virtual_url,
    category, event_status, rrule, timezone, dedup_fingerprint,
    raw_payload_json, content_hash, classification_source, classifier_version, category_locked,
    source_name, source_url, external_source_id, external_uid, license_type,
    status, filter_reason
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'filtered', ?)`).run(
    String(raw.title || '(untitled)').slice(0, 300),
    raw.description ? String(raw.description).slice(0, 10000) : null,
    String(raw.start_time || '1970-01-01T00:00').slice(0, 32),
    raw.end_time ? String(raw.end_time).slice(0, 32) : null,
    raw.location ? String(raw.location).slice(0, 300) : null,
    raw.address ? String(raw.address).slice(0, 300) : null,
    raw.municipality ? String(raw.municipality).slice(0, 120) : null,
    (raw.province_code && /^[A-Za-z]{2}$/.test(String(raw.province_code)) ? String(raw.province_code).toUpperCase() : 'SK'),
    ['offline', 'online', 'mixed'].includes(raw.attendance_mode) ? raw.attendance_mode : 'offline',
    raw.virtual_url ? String(raw.virtual_url).slice(0, 2000) : null,
    raw.category ? String(raw.category).slice(0, 64) : 'Community',
    ['scheduled', 'cancelled', 'postponed', 'rescheduled'].includes(raw.event_status) ? raw.event_status : 'scheduled',
    raw.rrule ? String(raw.rrule).slice(0, 500) : null,
    raw.timezone ? String(raw.timezone).slice(0, 64) : 'America/Regina',
    raw.dedup_fingerprint ? String(raw.dedup_fingerprint).slice(0, 128) : null,
    typeof raw.raw_payload_json === 'string' ? raw.raw_payload_json.slice(0, 50000) : null,
    raw.content_hash ? String(raw.content_hash).slice(0, 128) : null,
    raw.classification_source ? String(raw.classification_source).slice(0, 64) : null,
    raw.classifier_version ? String(raw.classifier_version).slice(0, 64) : null,
    Number(raw.category_locked) ? 1 : 0,
    source.name,
    source.url,
    raw.external_source_id ? String(raw.external_source_id).slice(0, 300) : null,
    raw.external_uid ? String(raw.external_uid).slice(0, 300) : null,
    ['first_party_submission', 'written_partner_agreement', 'open_municipal_feed'].includes(raw.license_type) ? raw.license_type : null,
    String(reason || 'filtered').slice(0, 500),
  );
  return Number(result.lastInsertRowid) || null;
}

export function updateEvent(id, event) {
  const assignments = editable.map(key => `${key} = ?`).join(', ');
  const params = [...editable.map(key => event[key] ?? null), id];
  return db.prepare(`UPDATE events SET ${assignments} WHERE id = ?`).run(...params).changes;
}

export function upsertIngestedEvent(id, event, source) {
  const existing = getEvent(id);
  if (!existing) return 0;
  const locked = Number(existing.category_locked) === 1;
  return db.prepare(`UPDATE events SET
    title = ?, description = ?, start_time = ?, end_time = ?,
    location = ?, address = ?, municipality = ?, province_code = ?,
    attendance_mode = ?, virtual_url = ?, photo_url = ?, contact_name = ?,
    category = ?, classification_source = ?, classifier_version = ?,
    event_status = ?, rrule = ?, timezone = ?, dedup_fingerprint = ?,
    raw_payload_json = COALESCE(?, raw_payload_json),
    content_hash = ?,
    source_name = ?, source_url = ?,
    external_source_id = COALESCE(?, external_source_id),
    external_uid = COALESCE(?, external_uid),
    license_type = COALESCE(?, license_type)
    WHERE id = ?`).run(
    event.title,
    event.description ?? null,
    event.start_time,
    event.end_time ?? null,
    event.location ?? null,
    event.address ?? null,
    event.municipality ?? null,
    event.province_code ?? 'SK',
    event.attendance_mode ?? 'offline',
    event.virtual_url ?? null,
    event.photo_url ?? existing.photo_url ?? null,
    event.contact_name ?? existing.contact_name ?? null,
    locked ? existing.category : event.category,
    locked ? existing.classification_source : (event.classification_source ?? null),
    locked ? existing.classifier_version : (event.classifier_version ?? null),
    event.event_status ?? 'scheduled',
    event.rrule ?? null,
    event.timezone ?? 'America/Regina',
    event.dedup_fingerprint ?? null,
    event.raw_payload_json ?? null,
    event.content_hash ?? null,
    source.name,
    source.url,
    event.external_source_id ?? null,
    event.external_uid ?? null,
    event.license_type ?? null,
    id,
  ).changes;
}

export function updateRawCapture(id, { raw_payload_json, content_hash }) {
  return db.prepare(`UPDATE events SET
    raw_payload_json = COALESCE(NULLIF(raw_payload_json, ''), ?),
    content_hash = COALESCE(NULLIF(content_hash, ''), ?)
    WHERE id = ?`).run(raw_payload_json ?? null, content_hash ?? null, id).changes;
}

export function reviewEvent(id, status, notes, reviewedAt) {
  return db.prepare('UPDATE events SET status = ?, review_notes = ?, reviewed_at = ? WHERE id = ?')
    .run(status, notes, reviewedAt, id).changes;
}

export function findByContentHash(contentHash, excludeId = null) {
  if (!contentHash) return [];
  if (excludeId != null) {
    return db.prepare(`SELECT * FROM events
      WHERE content_hash = ? AND status IN ('approved', 'pending') AND id != ?
      ORDER BY id`).all(contentHash, excludeId);
  }
  return db.prepare(`SELECT * FROM events
    WHERE content_hash = ? AND status IN ('approved', 'pending')
    ORDER BY id`).all(contentHash);
}

export function findByDedupFingerprint(fingerprint, excludeId = null) {
  if (!fingerprint) return [];
  if (excludeId != null) {
    return db.prepare(`SELECT id, title, start_time, end_time, location, municipality, province_code, attendance_mode, status, event_status
      FROM events WHERE dedup_fingerprint = ? AND status IN ('approved','pending') AND id != ?
      ORDER BY id`).all(fingerprint, excludeId);
  }
  return db.prepare(`SELECT id, title, start_time, end_time, location, municipality, province_code, attendance_mode, status, event_status
    FROM events WHERE dedup_fingerprint = ? AND status IN ('approved','pending')
    ORDER BY id`).all(fingerprint);
}

export function findByLocalDate(localDatePrefix) {
  if (!localDatePrefix) return [];
  return db.prepare(`SELECT id, title, start_time, end_time, location, municipality, province_code, attendance_mode, status, event_status, dedup_fingerprint
    FROM events WHERE substr(start_time, 1, 10) = ? AND status IN ('approved', 'pending')
    ORDER BY start_time, id`).all(localDatePrefix);
}

export function findByExternalUid(externalSourceId, externalUid) {
  if (!externalSourceId || !externalUid) return null;
  return db.prepare('SELECT * FROM events WHERE external_source_id = ? AND external_uid = ? LIMIT 1')
    .get(externalSourceId, externalUid);
}

// Called inside the service's archive transaction, including its selection read.
export function archiveEvents(ids) {
  let archived = 0;
  const statement = db.prepare('UPDATE events SET status = ? WHERE id = ? AND status = ?');
  for (const id of ids) {
    archived += statement.run('archived', id, 'approved').changes;
  }
  return archived;
}

// Callbacks must be synchronous so SQLite never holds a transaction across awaits.
export function transaction(operation) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function getSourceEvent(sourceName, sourceId) {
  return db.prepare('SELECT * FROM source_events WHERE source_name = ? AND source_id = ?').get(sourceName, sourceId);
}

export function findLegacyEvent(sourceName, url) {
  return db.prepare('SELECT id FROM events WHERE source_name = ? AND source_url = ? ORDER BY id LIMIT ?').get(sourceName, url, 1);
}

export function proposeSourceUpdate(sourceName, sourceId, proposed, checkedAt) {
  db.prepare('UPDATE source_events SET proposed = ?, checked_at = ? WHERE source_name = ? AND source_id = ?')
    .run(proposed, checkedAt, sourceName, sourceId);
}

export function syncSourceSnapshot(sourceName, sourceId, snapshot, checkedAt) {
  db.prepare('UPDATE source_events SET snapshot = ?, proposed = ?, checked_at = ? WHERE source_name = ? AND source_id = ?')
    .run(snapshot, null, checkedAt, sourceName, sourceId);
}

export function createSourceEvent(sourceName, sourceId, eventId, snapshot, proposed, checkedAt) {
  db.prepare(`INSERT INTO source_events (source_name, source_id, event_id, snapshot, proposed, checked_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(sourceName, sourceId, eventId, snapshot, proposed, checkedAt);
}

export function acknowledgeSourceUpdate(sourceName, sourceId) {
  db.prepare('UPDATE source_events SET snapshot = proposed, proposed = ? WHERE source_name = ? AND source_id = ?')
    .run(null, sourceName, sourceId);
}

export function listSourceChanges() {
  return db.prepare(`SELECT s.*, e.title FROM source_events s
    JOIN events e ON e.id = s.event_id WHERE proposed IS NOT ?`).all(null);
}

export function listScrapeRuns() {
  return db.prepare('SELECT * FROM scrape_runs ORDER BY id DESC LIMIT ?').all(20);
}

export function startScrapeRun(sourceName, startedAt) {
  return db.prepare('INSERT INTO scrape_runs (source_name, started_at) VALUES (?, ?)').run(sourceName, startedAt).lastInsertRowid;
}

export function finishScrapeRun(id, finishedAt, counts, error, skippedDetailsJson = null) {
  db.prepare('UPDATE scrape_runs SET finished_at = ?, added = ?, updated = ?, skipped = ?, error = ?, skipped_details_json = ? WHERE id = ?')
    .run(finishedAt, counts.added, counts.updated, counts.skipped, error, skippedDetailsJson, id);
}
