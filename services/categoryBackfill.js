import { CATEGORIES, classifyCategoryWithMeta, classifyCategoryHybrid, computeContentHash } from './validation.js';

export const SCHEMA_VERSION = 3;

const V3_COLUMNS = [
  { name: 'raw_payload_json', definition: 'raw_payload_json TEXT' },
  { name: 'content_hash', definition: 'content_hash TEXT' },
  { name: 'classification_source', definition: 'classification_source TEXT' },
  { name: 'classifier_version', definition: 'classifier_version TEXT' },
  { name: 'category_locked', definition: 'category_locked INTEGER NOT NULL DEFAULT 0' },
];

export function configureDbPragmas(targetDb) {
  targetDb.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
}

export function ensureV3Schema(targetDb) {
  configureDbPragmas(targetDb);
  const currentVersion = targetDb.prepare('PRAGMA user_version').get().user_version;
  if (currentVersion >= SCHEMA_VERSION) return false;

  targetDb.exec('BEGIN IMMEDIATE');
  try {
    const existingCols = new Set(targetDb.prepare('PRAGMA table_info(events)').all().map(column => column.name));
    for (const column of V3_COLUMNS) {
      if (!existingCols.has(column.name)) {
        targetDb.exec(`ALTER TABLE events ADD COLUMN ${column.definition};`);
      }
    }
    targetDb.exec('CREATE INDEX IF NOT EXISTS events_content_hash_idx ON events(content_hash);');

    const rowsMissingHash = targetDb.prepare(
      "SELECT id, title, start_time, municipality, location FROM events WHERE content_hash IS NULL OR content_hash = ''",
    ).all();
    const updateHashStmt = targetDb.prepare('UPDATE events SET content_hash = ? WHERE id = ?');
    for (const row of rowsMissingHash) {
      updateHashStmt.run(computeContentHash(row), row.id);
    }

    targetDb.exec('PRAGMA user_version = 3;');
    targetDb.exec('COMMIT');
    return true;
  } catch (error) {
    targetDb.exec('ROLLBACK');
    throw error;
  }
}

function countCategories(rows, categoryField = 'category') {
  const counts = {};
  for (const row of rows) {
    const key = row[categoryField] || 'Other';
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

function parseRawHints(rawPayloadJson) {
  if (typeof rawPayloadJson !== 'string' || !rawPayloadJson.trim()) return {};
  try {
    const parsedRaw = JSON.parse(rawPayloadJson);
    return parsedRaw && typeof parsedRaw === 'object' ? parsedRaw : {};
  } catch {
    return {};
  }
}

function applyReclassificationResults(targetDb, rows, decisions) {
  const hasEvents = targetDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'events'")
    .get();
  if (!hasEvents) {
    return { scanned: 0, updated: 0, lockedSkipped: 0, beforeCounts: {}, afterCounts: {}, changes: [] };
  }

  const eventColumns = new Set(
    targetDb.prepare('PRAGMA table_info(events)').all().map(column => column.name),
  );
  const hasClassificationCols =
    eventColumns.has('classification_source')
    && eventColumns.has('classifier_version')
    && eventColumns.has('category_locked');

  const hasSourceEvents = Boolean(
    targetDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'source_events'")
      .get(),
  );

  const canonicalSet = new Set(CATEGORIES);
  targetDb.exec('BEGIN IMMEDIATE');
  try {
    const beforeCounts = countCategories(rows);
    const updateEventStmt = hasClassificationCols
      ? targetDb.prepare('UPDATE events SET category = ?, classification_source = ?, classifier_version = ? WHERE id = ?')
      : targetDb.prepare('UPDATE events SET category = ? WHERE id = ?');
    const selectSnapshotStmt = hasSourceEvents
      ? targetDb.prepare('SELECT source_name, source_id, snapshot FROM source_events WHERE event_id = ?')
      : null;
    const updateSnapshotStmt = hasSourceEvents
      ? targetDb.prepare('UPDATE source_events SET snapshot = ? WHERE source_name = ? AND source_id = ?')
      : null;

    const changes = [];
    let lockedSkipped = 0;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (hasClassificationCols && Number(row.category_locked) === 1) {
        lockedSkipped++;
        continue;
      }

      const current = row.category || null;
      const isCanonical = Boolean(current && canonicalSet.has(current));
      const isManualOrSeed = row.source_name === 'User Form' || row.external_source_id === 'synthetic-seed';
      if (isManualOrSeed && isCanonical) {
        continue;
      }

      const classified = decisions[i];
      if (!classified) continue;

      const needsCategoryUpdate = classified.category !== current;
      const needsMetaUpdate = hasClassificationCols && (
        row.classification_source !== classified.classification_source
        || row.classifier_version !== classified.classifier_version
      );

      if (needsCategoryUpdate || needsMetaUpdate) {
        if (hasClassificationCols) {
          updateEventStmt.run(
            classified.category,
            classified.classification_source,
            classified.classifier_version,
            row.id,
          );
        } else {
          updateEventStmt.run(classified.category, row.id);
        }

        if (needsCategoryUpdate) {
          changes.push({ id: row.id, title: row.title, from: current, to: classified.category });
        }

        if (selectSnapshotStmt && updateSnapshotStmt) {
          for (const srcRow of selectSnapshotStmt.all(row.id)) {
            try {
              const parsed = JSON.parse(srcRow.snapshot);
              if (parsed && typeof parsed === 'object' && parsed.category !== classified.category) {
                parsed.category = classified.category;
                updateSnapshotStmt.run(JSON.stringify(parsed), srcRow.source_name, srcRow.source_id);
              }
            } catch {
              // Ignore malformed historical snapshots.
            }
          }
        }
      }
    }

    const updatedRows = targetDb.prepare('SELECT category FROM events').all();
    const afterCounts = countCategories(updatedRows);
    targetDb.exec('COMMIT');

    return {
      scanned: rows.length,
      updated: changes.length,
      lockedSkipped,
      beforeCounts,
      afterCounts,
      changes,
    };
  } catch (error) {
    targetDb.exec('ROLLBACK');
    throw error;
  }
}

function readCandidateRows(targetDb) {
  const hasEvents = targetDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'events'")
    .get();
  if (!hasEvents) return [];
  const eventColumns = new Set(
    targetDb.prepare('PRAGMA table_info(events)').all().map(column => column.name),
  );
  const hasClassificationCols =
    eventColumns.has('classification_source')
    && eventColumns.has('classifier_version')
    && eventColumns.has('category_locked');
  const selectCols = hasClassificationCols
    ? 'id, title, description, location, municipality, category, source_name, source_url, external_source_id, raw_payload_json, classification_source, classifier_version, category_locked'
    : 'id, title, description, location, municipality, category, source_name, source_url, external_source_id';
  return targetDb.prepare(`SELECT ${selectCols} FROM events ORDER BY id`).all();
}

/**
 * Synchronously re-classify unlocked events using Layer 1 deterministic rules.
 */
export function reclassifyDatabaseCategories(targetDb) {
  const rows = readCandidateRows(targetDb);
  if (rows.length === 0) {
    return { scanned: 0, updated: 0, lockedSkipped: 0, beforeCounts: {}, afterCounts: {}, changes: [] };
  }
  const canonicalSet = new Set(CATEGORIES);
  const decisions = rows.map(row => {
    if (Number(row.category_locked) === 1) return null;
    const current = row.category || null;
    const isCanonical = Boolean(current && canonicalSet.has(current));
    const isManualOrSeed = row.source_name === 'User Form' || row.external_source_id === 'synthetic-seed';
    if (isManualOrSeed && isCanonical) return null;
    const rawHints = parseRawHints(row.raw_payload_json);
    return classifyCategoryWithMeta({
      title: row.title,
      description: row.description,
      location: row.location,
      municipality: row.municipality,
      source_name: row.source_name,
      source_url: row.source_url,
      categories: rawHints.categories,
      category: null,
    });
  });
  return applyReclassificationResults(targetDb, rows, decisions);
}

/**
 * Re-classify unlocked events using Layer 1 rules plus optional Layer 2 Ollama fallback.
 */
export async function reclassifyDatabaseCategoriesAsync(targetDb, { ollamaOptions = {} } = {}) {
  const rows = readCandidateRows(targetDb);
  if (rows.length === 0) {
    return { scanned: 0, updated: 0, lockedSkipped: 0, beforeCounts: {}, afterCounts: {}, changes: [] };
  }
  const canonicalSet = new Set(CATEGORIES);
  const decisions = [];
  for (const row of rows) {
    if (Number(row.category_locked) === 1) {
      decisions.push(null);
      continue;
    }
    const current = row.category || null;
    const isCanonical = Boolean(current && canonicalSet.has(current));
    const isManualOrSeed = row.source_name === 'User Form' || row.external_source_id === 'synthetic-seed';
    if (isManualOrSeed && isCanonical) {
      decisions.push(null);
      continue;
    }
    const rawHints = parseRawHints(row.raw_payload_json);
    decisions.push(await classifyCategoryHybrid({
      title: row.title,
      description: row.description,
      location: row.location,
      municipality: row.municipality,
      source_name: row.source_name,
      source_url: row.source_url,
      categories: rawHints.categories,
      category: null,
    }, ollamaOptions));
  }
  return applyReclassificationResults(targetDb, rows, decisions);
}
