import { randomUUID } from 'node:crypto';
import * as repository from '../repositories/eventRepository.js';
import {
  validateEvent,
  text,
  invalid,
  classifyCategory,
  classifyCategoryWithMeta,
  computeContentHash,
  serializeRawPayload,
} from './validation.js';

export { classifyCategory };
export const REQUIRED_FIELDS = ['title', 'start_time', 'source_url'];
export const BLOCKED_WORDS = ['buy cheap', 'casino', 'crypto giveaway'];
export const INTERNAL_METADATA_FIELDS = new Set([
  'raw_payload_json',
  'content_hash',
  'classification_source',
  'classifier_version',
  'category_locked',
  'updated_at',
  'dedup_fingerprint',
]);
export const MAX_SKIPPED_DETAILS = 200;

function mapSkipReason(outcome, rawReason = '') {
  if (outcome === 'unchanged') return 'duplicate_unchanged';
  if (outcome === 'duplicate') return 'duplicate_cross_source';
  const msg = String(rawReason || '').trim().toLowerCase();
  if (outcome === 'filtered') {
    if (msg === 'event is in the past') return 'filtered_past';
    if (msg === 'missing start_time' || msg === 'invalid start_time') return 'missing_start_date';
    if (msg === 'missing title') return 'missing_title';
    if (msg === 'missing source_url') return 'missing_source_url';
    if (msg.startsWith('blocked word')) return 'filtered_blocked_word';
    return 'filtered';
  }
  if (outcome === 'error') {
    if (msg.includes('start_time')) return 'missing_start_date';
    if (msg.includes('title is required') || msg.includes('title must be')) return 'missing_title';
    if (msg.includes('source url') || msg.includes('source_url')) return 'missing_source_url';
    return 'validation_error';
  }
  return outcome || 'skipped';
}

function buildSkippedDetail(title, sourceUrl, reason) {
  const cleanTitle = typeof title === 'string' && title.trim()
    ? title.trim().slice(0, 200)
    : '(untitled)';
  const cleanUrl = typeof sourceUrl === 'string' && sourceUrl.trim()
    ? sourceUrl.trim().slice(0, 2000)
    : null;
  const cleanReason = typeof reason === 'string' && reason.trim()
    ? reason.trim().slice(0, 120)
    : 'skipped';
  return { title: cleanTitle, source_url: cleanUrl, reason: cleanReason };
}

const STATUS_PREFIX_RE = /^\s*(?:[\[\(]\s*(cancelled|canceled|postponed|rescheduled)\s*[\]\)]|(cancelled|canceled|postponed|rescheduled)\s*[:\-–—])\s*/i;
const STATUS_SUFFIX_RE = /\s*(?:[\[\(]\s*(cancelled|canceled|postponed|rescheduled)\s*[\]\)]|[:\-–—]\s*(cancelled|canceled|postponed|rescheduled))\s*$/i;
const POLICY_SENTENCE_RE = /(?:cancellation\s+policy|cancellation\s*:|refund\s+policy|refunds?\s*:|\brefund(?:s|ed|able)?\b|\bnotice\s+prior\s+to\s+(?:class|event|workshop|the\s+start)\b|\bprior\s+to\s+(?:class|event|workshop)\b|\binsufficient\s+registration\b|\bminimum\s+(?:enrollment|enrolment|registration|participants)\b|\bcredit\s+towards?\b|\breserves?\s+the\s+right\s+to\s+cancel\b|\bmay\s+be\s+(?:cancelled|canceled)\b|\bsubject\s+to\s+cancellation\b|\b(?:if|should|in\s+the\s+event\s+that?|unless)\b[^.!?\n]*\b(?:cancel|cancelled|canceled|postpone|postponed|reschedule|rescheduled)\b)/i;
const ACTIVE_CANCELLED_RE = /(?:\b(?:(?:this|the)\s+(?:event|class|workshop|session|program|game|show|concert|meeting)|(?:event|class|workshop|session|program|game|show|concert|meeting))\s+(?:has\s+been|is|was)\s+(?:cancelled|canceled)\b|\b(?:unfortunately|regret\s+to\s+inform|please\s+note)\b[^.!?\n]{0,40}\b(?:has\s+been|is)\s+(?:cancelled|canceled)\b|\b(?:event|class|workshop|session)\s+(?:cancelled|canceled)\b)/i;
const ACTIVE_POSTPONED_RE = /(?:\b(?:(?:this|the)\s+(?:event|class|workshop|session|program|game|show|concert|meeting)|(?:event|class|workshop|session))\s+(?:has\s+been|is|was)\s+postponed\b|\b(?:has\s+been\s+postponed|postponed\s+until)\b)/i;
const ACTIVE_RESCHEDULED_RE = /(?:\b(?:(?:this|the)\s+(?:event|class|workshop|session|program|game|show|concert|meeting)|(?:event|class|workshop|session))\s+(?:has\s+been|is|was)\s+rescheduled\b|\b(?:has\s+been\s+rescheduled|rescheduled\s+(?:to|for))\b)/i;

export function parseIsoTimestamp(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$/i.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] || 0);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  const normalized = match[7] ? trimmed.replace(/z$/i, '+00:00') : `${trimmed}-06:00`;
  const parsed = new Date(normalized);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

export function normalizeStructuredStatus(value) {
  if (!value) return null;
  const text = String(value).trim().toLowerCase();
  if (!text) return null;
  if (text.includes('cancelled') || text.includes('canceled')) return 'cancelled';
  if (text.includes('postponed') || text === 'tentative') return 'postponed';
  if (text.includes('rescheduled')) return 'rescheduled';
  if (text.includes('scheduled') || text.includes('confirmed')) return 'scheduled';
  return null;
}

export function extractEventStatus(title, description = '', structuredStatus = null) {
  const rawTitle = String(title || '').trim();
  let cleanedTitle = rawTitle;
  let markerStatus = null;

  const prefixMatch = STATUS_PREFIX_RE.exec(cleanedTitle);
  if (prefixMatch) {
    const token = (prefixMatch[1] || prefixMatch[2] || '').toLowerCase();
    markerStatus = token === 'canceled' ? 'cancelled' : token;
    cleanedTitle = cleanedTitle.slice(prefixMatch[0].length).trim();
  }
  const suffixMatch = STATUS_SUFFIX_RE.exec(cleanedTitle);
  if (suffixMatch) {
    const token = (suffixMatch[1] || suffixMatch[2] || '').toLowerCase();
    markerStatus = markerStatus || (token === 'canceled' ? 'cancelled' : token);
    cleanedTitle = cleanedTitle.slice(0, suffixMatch.index).trim();
  }
  cleanedTitle = cleanedTitle || rawTitle;

  const mappedStructured = normalizeStructuredStatus(structuredStatus);
  if (mappedStructured === 'cancelled' || mappedStructured === 'postponed' || mappedStructured === 'rescheduled') {
    return { event_status: mappedStructured, title: cleanedTitle };
  }
  if (markerStatus) {
    return { event_status: markerStatus, title: cleanedTitle };
  }

  const rawDesc = String(description || '').trim();
  if (rawDesc) {
    const nonPolicySentences = rawDesc
      .split(/[.!?\n;]+/)
      .map(s => s.trim())
      .filter(s => s && !POLICY_SENTENCE_RE.test(s));
    if (nonPolicySentences.length > 0) {
      const filteredDesc = nonPolicySentences.join(' . ');
      if (ACTIVE_CANCELLED_RE.test(filteredDesc)) {
        return { event_status: 'cancelled', title: rawTitle };
      }
      if (ACTIVE_POSTPONED_RE.test(filteredDesc)) {
        return { event_status: 'postponed', title: rawTitle };
      }
      if (ACTIVE_RESCHEDULED_RE.test(filteredDesc)) {
        return { event_status: 'rescheduled', title: rawTitle };
      }
    }
  }
  return { event_status: 'scheduled', title: rawTitle };
}

export function keepEvent(event, { allowPast = false, now = new Date() } = {}) {
  for (const field of REQUIRED_FIELDS) {
    if (typeof event?.[field] !== 'string' || !event[field].trim()) {
      return [false, `missing ${field}`];
    }
  }
  const content = `${event.title} ${event.description ?? ''}`.toLowerCase();
  for (const word of BLOCKED_WORDS) {
    if (content.includes(word)) {
      return [false, `blocked word '${word}'`];
    }
  }
  const start = parseIsoTimestamp(event.start_time);
  if (!start) {
    return [false, 'invalid start_time'];
  }
  if (!allowPast && start.getTime() <= now.getTime()) {
    return [false, 'event is in the past'];
  }
  return [true, 'ok'];
}

function coerceIngestPhotoCandidate(candidate, sourceUrl) {
  if (Array.isArray(candidate)) {
    for (const item of candidate) {
      const resolved = coerceIngestPhotoCandidate(item, sourceUrl);
      if (resolved) return resolved;
    }
    return null;
  }
  if (candidate && typeof candidate === 'object') {
    for (const key of ['url', 'contentUrl', 'src']) {
      if (candidate[key]) {
        const resolved = coerceIngestPhotoCandidate(candidate[key], sourceUrl);
        if (resolved) return resolved;
      }
    }
    return null;
  }
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  if (!trimmed || /^(?:data:|javascript:|mailto:)/i.test(trimmed)) return null;
  if (/^\/uploads\/[A-Za-z0-9._-]+$/.test(trimmed)) {
    return trimmed;
  }
  let resolvedUrl = trimmed;
  if (!/^https?:\/\//i.test(resolvedUrl)) {
    if (resolvedUrl.startsWith('//') || !sourceUrl || !/^https?:\/\//i.test(String(sourceUrl).trim())) {
      return null;
    }
    try {
      resolvedUrl = new URL(resolvedUrl, String(sourceUrl).trim()).href;
    } catch {
      return null;
    }
  }
  try {
    const parsed = new URL(resolvedUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.href.slice(0, 2000);
  } catch {
    return null;
  }
}

export function extractIngestPhotoUrl(raw) {
  if (!raw || typeof raw !== 'object') return null;
  for (const field of ['photo_url', 'image_url', 'image', 'thumbnail_url']) {
    const resolved = coerceIngestPhotoCandidate(raw[field], raw.source_url);
    if (resolved) return resolved;
  }
  return null;
}

function prepareIngestedEvent(raw, sourceName) {
  const extracted = extractEventStatus(raw.title, raw.description, raw.event_status || raw.eventStatus);
  const classified = classifyCategoryWithMeta({ ...raw, title: extracted.title, source_name: sourceName });
  const rawPayloadJson = raw.raw_payload_json || serializeRawPayload(raw);
  const prepared = {
    ...raw,
    title: extracted.title,
    event_status: extracted.event_status,
    category: classified.category,
    classification_source: raw.classification_source || classified.classification_source,
    classifier_version: raw.classifier_version || classified.classifier_version,
    category_locked: 0,
    raw_payload_json: rawPayloadJson,
  };
  const event = validateEvent(prepared);
  const resolvedPhotoUrl = extractIngestPhotoUrl(raw);
  if (resolvedPhotoUrl) {
    event.photo_url = resolvedPhotoUrl;
  }
  return event;
}

function isSameIngestSource(existingRow, sourceName, rawUrl, externalSourceId) {
  if (!existingRow) return false;
  if (existingRow.source_name === sourceName) return true;
  if (rawUrl && existingRow.source_url === rawUrl) return true;
  if (externalSourceId && existingRow.external_source_id === externalSourceId) return true;
  return false;
}

function stripInternalMetadata(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return {};
  const clean = {};
  for (const key of Object.keys(record).sort()) {
    if (INTERNAL_METADATA_FIELDS.has(key)) continue;
    clean[key] = record[key] ?? null;
  }
  return clean;
}

function parseSnapshotObject(rawJson) {
  if (!rawJson || typeof rawJson !== 'string') return null;
  try {
    const parsed = JSON.parse(rawJson);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function diffVisibleFields(left, right, { categoryLocked = false } = {}) {
  const diffs = [];
  for (const key of Object.keys(right || {})) {
    if (INTERNAL_METADATA_FIELDS.has(key)) continue;
    if (categoryLocked && key === 'category') continue;
    if ((left?.[key] ?? null) !== (right[key] ?? null)) {
      diffs.push(key);
    }
  }
  return diffs;
}

function hasVisibleSourceChanges(existingSnapshotJson, nextVisible, targetRow = null) {
  const categoryLocked = Boolean(targetRow && Number(targetRow.category_locked) === 1);
  const prevSnapshot = parseSnapshotObject(existingSnapshotJson);
  const prevVisible = stripInternalMetadata(prevSnapshot || targetRow || {});
  if (diffVisibleFields(prevVisible, nextVisible, { categoryLocked }).length === 0) {
    return false;
  }
  if (targetRow && diffVisibleFields(targetRow, nextVisible, { categoryLocked }).length === 0) {
    return false;
  }
  return true;
}

function hasPendingContentChanges(existingRow, nextEvent, sourceUrl) {
  const fields = [
    'title', 'description', 'start_time', 'end_time', 'location', 'address',
    'municipality', 'province_code', 'attendance_mode', 'virtual_url',
    'photo_url', 'contact_name', 'event_status', 'rrule', 'timezone',
  ];
  for (const field of fields) {
    if ((existingRow[field] ?? null) !== (nextEvent[field] ?? null)) return true;
  }
  if (!Number(existingRow.category_locked) && existingRow.category !== nextEvent.category) {
    return true;
  }
  if (sourceUrl && existingRow.source_url !== sourceUrl) return true;
  return false;
}

export function ingestEvent(raw) {
  const sourceName = text(raw.source_name, 'source_name', 300, true);
  const event = prepareIngestedEvent(raw, sourceName);
  const url = text(raw.source_url, 'source_url', 2000, true);
  if (!/^https?:\/\//.test(url)) throw invalid('Source URL must use HTTP or HTTPS');
  new URL(url);
  // Recurring listings must supply an occurrence-specific source_id.
  const sourceId = text(raw.source_id || raw.external_uid || url, 'source_id', 2000, true);
  const visibleEvent = stripInternalMetadata(event);
  const snapshot = JSON.stringify(visibleEvent);
  const now = new Date().toISOString();
  return repository.transaction(() => {
    const existing = repository.getSourceEvent(sourceName, sourceId);
    if (existing) {
      const targetRow = repository.getEvent(existing.event_id);
      if (targetRow) {
        repository.updateRawCapture(targetRow.id, {
          raw_payload_json: event.raw_payload_json,
          content_hash: event.content_hash,
        });
      }
      if (!hasVisibleSourceChanges(existing.snapshot, visibleEvent, targetRow)) {
        repository.syncSourceSnapshot(sourceName, sourceId, snapshot, now);
        return 'unchanged';
      }
      repository.proposeSourceUpdate(sourceName, sourceId, snapshot, now);
      return snapshot !== existing.proposed ? 'updated' : 'unchanged';
    }
    // Associate historical imports by their source URL, preserving editorial state.
    const legacy = !raw.source_id && !raw.external_uid && repository.findLegacyEvent(sourceName, url);
    const id = legacy?.id || repository.createEvent(event, { name: sourceName, url });
    repository.createSourceEvent(sourceName, sourceId, id, snapshot, legacy ? snapshot : null, now);
    return legacy ? 'updated' : 'added';
  });
}

export function ingestBatch(payload, { recordRun = true } = {}) {
  const items = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.events)
      ? payload.events
      : payload && typeof payload === 'object'
        ? [payload]
        : null;

  if (!items || items.length === 0) {
    throw invalid('Provide an event object, array, or { events: [...] } batch');
  }

  const counts = { created: 0, updated: 0, unchanged: 0, duplicate: 0, filtered: 0 };
  const results = [];
  const errors = [];
  const skippedDetails = [];
  const batchSourceNames = new Set();

  function pushSkipped(title, sourceUrl, reason) {
    if (skippedDetails.length < MAX_SKIPPED_DETAILS) {
      skippedDetails.push(buildSkippedDetail(title, sourceUrl, reason));
    }
  }

  for (const raw of items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push('Invalid event entry');
      results.push({ outcome: 'error', reason: 'Invalid event entry' });
      pushSkipped('(invalid entry)', null, 'validation_error');
      continue;
    }

    const sourceName = typeof raw.source_name === 'string' && raw.source_name.trim()
      ? raw.source_name.trim().slice(0, 300)
      : 'Python Collector';
    batchSourceNames.add(sourceName);
    const rawUrl = typeof raw.source_url === 'string' && raw.source_url.trim()
      ? raw.source_url.trim().slice(0, 2000)
      : null;

    const [keep, reason] = keepEvent(raw);
    if (!keep) {
      counts.filtered++;
      const fallbackUrl = rawUrl || `urn:filtered:${randomUUID()}`;
      const filteredPayload = {
        ...raw,
        raw_payload_json: raw.raw_payload_json || serializeRawPayload(raw),
        content_hash: raw.content_hash || computeContentHash(raw),
        classification_source: raw.classification_source || null,
        classifier_version: raw.classifier_version || null,
        category_locked: 0,
      };
      const id = repository.createFilteredEvent(filteredPayload, { name: sourceName, url: fallbackUrl }, reason);
      results.push({ id, title: raw.title ?? null, outcome: 'filtered', reason });
      pushSkipped(raw.title, rawUrl, mapSkipReason('filtered', reason));
      continue;
    }

    try {
      if (!/^https?:\/\//.test(rawUrl)) throw invalid('Source URL must use HTTP or HTTPS');
      new URL(rawUrl);

      const event = prepareIngestedEvent(raw, sourceName);
      const sourceId = text(raw.source_id || raw.external_uid || rawUrl, 'source_id', 2000, true);
      const visibleEvent = stripInternalMetadata(event);
      const snapshot = JSON.stringify(visibleEvent);
      const now = new Date().toISOString();

      const outcome = repository.transaction(() => {
        const existingSource = repository.getSourceEvent(sourceName, sourceId);
        if (existingSource) {
          const targetRow = repository.getEvent(existingSource.event_id);
          if (targetRow) {
            repository.updateRawCapture(targetRow.id, {
              raw_payload_json: event.raw_payload_json,
              content_hash: event.content_hash,
            });
          }
          if (!hasVisibleSourceChanges(existingSource.snapshot, visibleEvent, targetRow)) {
            repository.syncSourceSnapshot(sourceName, sourceId, snapshot, now);
            return { id: existingSource.event_id, outcome: 'unchanged' };
          }
          if (targetRow && targetRow.status === 'pending') {
            repository.upsertIngestedEvent(targetRow.id, event, { name: sourceName, url: rawUrl });
            repository.syncSourceSnapshot(sourceName, sourceId, snapshot, now);
            return { id: targetRow.id, outcome: 'updated' };
          }
          repository.proposeSourceUpdate(sourceName, sourceId, snapshot, now);
          const status = snapshot !== existingSource.proposed ? 'updated' : 'unchanged';
          return { id: existingSource.event_id, outcome: status };
        }

        if (event.external_source_id && event.external_uid) {
          const existingUid = repository.findByExternalUid(event.external_source_id, event.external_uid);
          if (existingUid) {
            repository.updateRawCapture(existingUid.id, {
              raw_payload_json: event.raw_payload_json,
              content_hash: event.content_hash,
            });
            if (existingUid.status === 'pending' && hasPendingContentChanges(existingUid, event, rawUrl)) {
              repository.upsertIngestedEvent(existingUid.id, event, { name: sourceName, url: rawUrl });
              return { id: existingUid.id, outcome: 'updated' };
            }
            return { id: existingUid.id, outcome: 'unchanged' };
          }
        }

        const hashMatches = repository.findByContentHash(event.content_hash);
        const fingerprintMatches = hashMatches.length > 0
          ? hashMatches
          : repository.findByDedupFingerprint(event.dedup_fingerprint)
            .map(row => repository.getEvent(row.id))
            .filter(Boolean);

        if (fingerprintMatches.length > 0) {
          const sameSourceRow = fingerprintMatches.find(row =>
            isSameIngestSource(row, sourceName, rawUrl, event.external_source_id),
          );
          if (sameSourceRow) {
            repository.updateRawCapture(sameSourceRow.id, {
              raw_payload_json: event.raw_payload_json,
              content_hash: event.content_hash,
            });
            if (sameSourceRow.status === 'pending' && hasPendingContentChanges(sameSourceRow, event, rawUrl)) {
              repository.upsertIngestedEvent(sameSourceRow.id, event, { name: sourceName, url: rawUrl });
              return { id: sameSourceRow.id, outcome: 'updated' };
            }
            return { id: sameSourceRow.id, outcome: 'unchanged' };
          }
          return { id: fingerprintMatches[0].id, outcome: 'duplicate', duplicate_of: fingerprintMatches[0].id };
        }

        const id = repository.createEvent(event, { name: sourceName, url: rawUrl }, 'pending', null);
        repository.createSourceEvent(sourceName, sourceId, id, snapshot, null, now);
        return { id, outcome: 'created' };
      });

      counts[outcome.outcome]++;
      results.push({ title: event.title, ...outcome });
      if (outcome.outcome === 'unchanged' || outcome.outcome === 'duplicate') {
        pushSkipped(event.title, rawUrl, mapSkipReason(outcome.outcome));
      }
    } catch (error) {
      errors.push(error.message);
      results.push({ title: raw.title ?? null, outcome: 'error', reason: error.message });
      pushSkipped(raw.title, rawUrl, mapSkipReason('error', error.message));
    }
  }

  if (recordRun) {
    const nowIso = new Date().toISOString();
    const runSourceName = batchSourceNames.size === 1 ? [...batchSourceNames][0] : 'API Ingest';
    const skippedCount = counts.unchanged + counts.duplicate + counts.filtered + errors.length;
    const runId = repository.startScrapeRun(runSourceName, nowIso);
    repository.finishScrapeRun(
      runId,
      nowIso,
      { added: counts.created, updated: counts.updated, skipped: skippedCount },
      errors.join('\n') || null,
      skippedDetails.length > 0 ? JSON.stringify(skippedDetails) : null,
    );
  }

  return { ...counts, errors, results, skipped_details: skippedDetails };
}
