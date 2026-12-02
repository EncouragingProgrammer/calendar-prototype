import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { ingestEvent } from './services/ingestion.js';
import {
  SCHEMA_VERSION,
  configureDbPragmas,
  ensureV3Schema,
  reclassifyDatabaseCategories,
} from './services/categoryBackfill.js';

export { SCHEMA_VERSION, configureDbPragmas, ensureV3Schema };

export const db = new DatabaseSync(process.env.DATABASE_PATH || process.env.DB_PATH || new URL('calendar.db', import.meta.url));
configureDbPragmas(db);

export function initDb() {
  configureDbPragmas(db);
  const currentVersion = db.prepare('PRAGMA user_version').get().user_version;

  if (currentVersion < 2) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const schema = readFileSync(new URL('data/schema.sql', import.meta.url), 'utf8');
      const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='events'").get();
      if (exists) {
        db.exec(schema.replace('IF NOT EXISTS events', 'IF NOT EXISTS events_upgrade'));
        const old = new Set(db.prepare('PRAGMA table_info(events)').all().map(column => column.name));
        const common = db.prepare('PRAGMA table_info(events_upgrade)').all().map(column => column.name).filter(name => old.has(name));
        const columns = common.map(name => `"${name}"`).join(', ');
        db.exec(`INSERT INTO events_upgrade (${columns}) SELECT ${columns} FROM events;
          DROP TABLE events; ALTER TABLE events_upgrade RENAME TO events;`);
      } else {
        db.exec(schema);
      }
      db.exec(`CREATE INDEX IF NOT EXISTS events_status_start ON events(status, start_time);
        CREATE INDEX IF NOT EXISTS events_municipality_start ON events(municipality, start_time);
        CREATE INDEX IF NOT EXISTS events_dedup_idx ON events(dedup_fingerprint);
        CREATE INDEX IF NOT EXISTS events_content_hash_idx ON events(content_hash);
        CREATE TABLE IF NOT EXISTS source_events (
          source_name TEXT NOT NULL, source_id TEXT NOT NULL, event_id INTEGER NOT NULL,
          snapshot TEXT NOT NULL, proposed TEXT, checked_at TEXT NOT NULL,
          PRIMARY KEY(source_name, source_id)
        );
        CREATE TABLE IF NOT EXISTS scrape_runs (
          id INTEGER PRIMARY KEY, source_name TEXT NOT NULL, started_at TEXT NOT NULL,
          finished_at TEXT, added INTEGER DEFAULT 0, updated INTEGER DEFAULT 0,
          skipped INTEGER DEFAULT 0, error TEXT, skipped_details_json TEXT
        );
        PRAGMA user_version = 2;`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  ensureV3Schema(db);
  ensureImportHistorySchema(db);
  reclassifyDatabaseCategories(db);
}

export function ensureImportHistorySchema(targetDb = db) {
  const hasScrapeRuns = targetDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'scrape_runs'")
    .get();
  if (!hasScrapeRuns) return false;
  const cols = new Set(targetDb.prepare('PRAGMA table_info(scrape_runs)').all().map(column => column.name));
  if (cols.has('skipped_details_json')) return false;
  targetDb.exec('ALTER TABLE scrape_runs ADD COLUMN skipped_details_json TEXT;');
  return true;
}
// Retained for callers that only need to know whether a row was added.
export function saveEvent(event) {
  return ingestEvent(event) === 'added';
}
