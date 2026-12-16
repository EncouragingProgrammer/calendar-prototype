import { randomUUID } from 'node:crypto';
import { db } from '../db.js';
import * as repository from '../repositories/eventRepository.js';
import {
  validateEvent,
  invalid,
  text,
  localDate,
  eventId,
  normalizeMunicipality,
  canonicalToken,
  computeDedupFingerprint,
} from './validation.js';
import { reclassifyDatabaseCategoriesAsync } from './categoryBackfill.js';
import { storePhoto } from './images.js';
import { keepEvent as ingestionKeepEvent } from './ingestion.js';
import { expandEventOccurrences, addDaysLocalIso, describeRRule } from './recurrence.js';

const statuses = ['pending', 'approved', 'rejected', 'archived', 'filtered'];

export const keepEvent = ingestionKeepEvent;

export function publicEvent(event) {
  const {
    review_notes,
    reviewed_at,
    account_id,
    attachments,
    filter_reason,
    raw_payload_json,
    content_hash,
    classification_source,
    classifier_version,
    category_locked,
    ...visible
  } = event;
  return visible;
}

function checkStatus(status) {
  if (!statuses.includes(status)) throw invalid('Invalid event status');
}

function requireReviewer(isReviewer) {
  if (!isReviewer) throw Object.assign(new Error('Sign in as a reviewer'), { status: 401 });
}

function requireEvent(id) {
  const event = repository.getEvent(id);
  if (!event) throw Object.assign(new Error('Event not found'), { status: 404 });
  return event;
}

function parseRangeBound(raw, name, isEnd) {
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'string') throw invalid(`${name} must be a valid ISO date or date-time`);
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return localDate(`${trimmed}T${isEnd ? '23:59' : '00:00'}`, name, true);
  }
  const isoMatch = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?$/.exec(trimmed);
  if (isoMatch) {
    return localDate(isoMatch[1], name, true);
  }
  throw invalid(`${name} must be a valid ISO date or date-time`);
}

export function listEvents(filters, isReviewer) {
  checkStatus(filters.status);
  if (filters.status !== 'approved') requireReviewer(isReviewer);
  const from = parseRangeBound(filters.from, 'from', false);
  const to = parseRangeBound(filters.to, 'to', true);
  if (from && to && to < from) throw invalid('to must be on or after from');
  const expand = filters.expand === true || filters.expand === 'true';

  const rows = repository.listEvents({
    status: filters.status,
    q: filters.q || '',
    category: filters.category || '',
    town: filters.town || '',
  });
  const visibleBase = (isReviewer ? rows : rows.map(publicEvent)).map(event => ({
    ...event,
    recurrence_summary: event.rrule ? describeRRule(event.rrule) : null,
  }));

  if (isReviewer && filters.status === 'pending' && visibleBase.length > 0) {
    const byDateCache = new Map();
    for (const event of visibleBase) {
      const dateKey = String(event.start_time || '').slice(0, 10);
      if (dateKey && !byDateCache.has(dateKey)) {
        byDateCache.set(dateKey, repository.findByLocalDate(dateKey));
      }
      const sameDayRows = dateKey ? byDateCache.get(dateKey) : [];
      const canonTitle = canonicalToken(event.title);
      const matches = new Map();

      if (event.dedup_fingerprint) {
        for (const row of repository.findByDedupFingerprint(event.dedup_fingerprint, event.id)) {
          matches.set(row.id, toDuplicateSummary(row));
        }
      }
      for (const row of sameDayRows) {
        if (row.id === event.id || matches.has(row.id)) continue;
        if (canonicalToken(row.title) !== canonTitle) continue;
        if (
          event.municipality &&
          row.municipality &&
          event.municipality.toLowerCase() !== row.municipality.toLowerCase()
        ) {
          continue;
        }
        matches.set(row.id, toDuplicateSummary(row));
      }
      event.duplicate_matches = [...matches.values()].slice(0, 5);
    }
  }

  if (expand) {
    const expanded = [];
    for (const event of visibleBase) {
      if (event.rrule) {
        const rangeStart = from || event.start_time;
        const rangeEnd = to || addDaysLocalIso(rangeStart, 365);
        expanded.push(...expandEventOccurrences(event, rangeStart, rangeEnd, 100));
      } else {
        const evEnd = event.end_time || event.start_time;
        if (from && evEnd < from) continue;
        if (to && event.start_time > to) continue;
        expanded.push({
          ...event,
          occurrence_start: event.start_time,
          occurrence_end: event.end_time || null,
          recurrence_summary: null,
        });
      }
    }
    expanded.sort((a, b) =>
      (a.occurrence_start || a.start_time).localeCompare(b.occurrence_start || b.start_time) || a.id - b.id,
    );
    return expanded;
  }

  if (from || to) {
    return visibleBase.filter(event => {
      if (event.rrule) return !to || event.start_time <= to;
      const evEnd = event.end_time || event.start_time;
      return (!from || evEnd >= from) && (!to || event.start_time <= to);
    });
  }

  return visibleBase;
}

export function getEvent(id, isReviewer) {
  const event = requireEvent(id);
  if (event.status !== 'approved' && !isReviewer) throw Object.assign(new Error('Event not found'), { status: 404 });
  const visible = isReviewer ? event : publicEvent(event);
  return {
    ...visible,
    recurrence_summary: visible.rrule ? describeRRule(visible.rrule) : null,
  };
}

export async function submitEvent(body) {
  const event = validateEvent({ ...body, license_type: body.license_type || 'first_party_submission' });
  event.photo_url = await storePhoto(body.photo_url);
  return repository.createEvent(event, { name: 'User Form', url: `manual-${randomUUID()}` });
}

export async function updateEvent(id, body) {
  const existing = requireEvent(id);
  const merged = { ...existing, ...body };
  const explicitCategoryChange = body.category !== undefined && body.category !== existing.category;
  if (body.category_locked !== undefined) {
    merged.category_locked = Number(Boolean(body.category_locked));
    if (merged.category_locked === 1 && !body.classification_source) {
      merged.classification_source = 'manual_override';
    }
  } else if (explicitCategoryChange) {
    merged.category_locked = 1;
    merged.classification_source = 'manual_override';
  }
  const event = validateEvent(merged);
  event.photo_url = await storePhoto(body.photo_url === undefined ? existing.photo_url : body.photo_url);
  repository.updateEvent(id, event);
}

export async function reclassifyUnlockedEvents(options = {}) {
  const summary = await reclassifyDatabaseCategoriesAsync(db, options);
  return {
    ok: true,
    ...summary,
    message: `Re-classified ${summary.updated} unlocked event(s) (${summary.lockedSkipped} manual lock(s) preserved).`,
  };
}

export function getStatusCounts() {
  return repository.countByStatus();
}

export function reviewEvent(id, body) {
  checkStatus(body.status);
  const existing = requireEvent(id);
  const notes = body.notes === undefined ? existing.review_notes : text(body.notes, 'notes', 2000);
  const changed = repository.reviewEvent(id, body.status, notes, new Date().toISOString());
  if (!changed) throw Object.assign(new Error('Event not found'), { status: 404 });
  return [{
    id: existing.id,
    status: existing.status,
    notes: existing.review_notes ?? null,
  }];
}

export function bulkReviewEvents(body) {
  const entries = [];
  if (Array.isArray(body?.items)) {
    if (body.items.length === 0 || body.items.length > 200) {
      throw invalid('Provide between 1 and 200 review items');
    }
    for (const item of body.items) {
      const id = eventId(item?.id);
      checkStatus(item?.status);
      const notes = item?.notes === undefined ? undefined : text(item.notes, 'notes', 2000);
      entries.push({ id, status: item.status, notes });
    }
  } else {
    if (!Array.isArray(body?.ids) || body.ids.length === 0 || body.ids.length > 200) {
      throw invalid('Select between 1 and 200 events');
    }
    checkStatus(body?.status);
    const notes = body?.notes === undefined ? undefined : text(body.notes, 'notes', 2000);
    const uniqueIds = [...new Set(body.ids.map(eventId))];
    for (const id of uniqueIds) {
      entries.push({ id, status: body.status, notes });
    }
  }

  return repository.transaction(() => {
    const previous = [];
    const reviewedAt = new Date().toISOString();
    for (const entry of entries) {
      const existing = repository.getEvent(entry.id);
      if (!existing) continue;
      previous.push({
        id: existing.id,
        status: existing.status,
        notes: existing.review_notes ?? null,
      });
      const nextNotes = entry.notes === undefined ? existing.review_notes : entry.notes;
      repository.reviewEvent(entry.id, entry.status, nextNotes, reviewedAt);
    }
    if (previous.length === 0) {
      throw Object.assign(new Error('No matching events found'), { status: 404 });
    }
    return { updated: previous.length, previous };
  });
}

export function archivePastEvents() {
  const localNow = new Date(Date.now() - 6 * 3600000).toISOString().slice(0, 16);
  return repository.transaction(() => {
    const events = repository.listEvents({ status: 'approved', q: '', category: '', town: '' });
    // An event without an end time remains live through its start date.
    const ids = events.filter(event => {
      const end = event.end_time || event.start_time.slice(0, 10) + 'T23:59';
      return end < localNow;
    }).map(event => event.id);
    return repository.archiveEvents(ids);
  });
}

function toDuplicateSummary(row) {
  return {
    id: row.id,
    title: row.title,
    start_time: row.start_time,
    end_time: row.end_time ?? null,
    location: row.location ?? null,
    municipality: row.municipality ?? null,
    province_code: row.province_code ?? 'SK',
    attendance_mode: row.attendance_mode ?? 'offline',
    status: row.status,
    event_status: row.event_status ?? 'scheduled',
  };
}

export function findPotentialDuplicates(candidate) {
  const title = text(candidate?.title, 'title', 300);
  const rawStart = text(candidate?.start_time, 'start_time', 25);
  if (!title || !rawStart) return [];

  const start_time = localDate(rawStart, 'start_time', false);
  const location = text(candidate?.location, 'location', 300);
  const address = text(candidate?.address, 'address', 300);
  const municipality = normalizeMunicipality(candidate?.municipality, location, address);
  const fingerprint = computeDedupFingerprint({ title, municipality, location, start_time });

  const canonTitle = canonicalToken(title);
  const byId = new Map();

  for (const row of repository.findByDedupFingerprint(fingerprint)) {
    byId.set(row.id, toDuplicateSummary(row));
  }

  for (const row of repository.findByLocalDate(start_time.slice(0, 10))) {
    if (byId.has(row.id)) continue;
    if (canonicalToken(row.title) !== canonTitle) continue;
    if (municipality && row.municipality && row.municipality.toLowerCase() !== municipality.toLowerCase()) {
      continue;
    }
    byId.set(row.id, toDuplicateSummary(row));
  }

  return [...byId.values()];
}

export const MAX_SKIPPED_DETAILS = 200;

export function normalizeSkippedDetails(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const normalized = [];
  for (const item of entries) {
    if (!item || typeof item !== 'object') continue;
    const rawTitle = typeof item.title === 'string' && item.title.trim()
      ? item.title.trim().slice(0, 200)
      : '(untitled)';
    const rawUrl = typeof item.source_url === 'string' && item.source_url.trim()
      ? item.source_url.trim().slice(0, 2000)
      : null;
    const rawReason = typeof item.reason === 'string' && item.reason.trim()
      ? item.reason.trim().slice(0, 120)
      : 'skipped';
    normalized.push({ title: rawTitle, source_url: rawUrl, reason: rawReason });
    if (normalized.length >= MAX_SKIPPED_DETAILS) break;
  }
  return normalized;
}

function parseSkippedDetailsJson(rawJson) {
  if (typeof rawJson !== 'string' || !rawJson.trim()) return [];
  try {
    const parsed = JSON.parse(rawJson);
    return normalizeSkippedDetails(parsed);
  } catch {
    return [];
  }
}

export function getImports() {
  const runs = repository.listScrapeRuns().map(run => ({
    ...run,
    skipped_details: parseSkippedDetailsJson(run.skipped_details_json),
  }));
  return { changes: repository.listSourceChanges(), runs };
}

export function resolveImport(body) {
  const { proposed, accept } = body;
  if (typeof accept !== 'boolean') throw invalid('Choose accept or dismiss');
  const sourceName = text(body.source_name, 'source_name', 300, true);
  const sourceId = text(body.source_id, 'source_id', 2000, true);
  repository.transaction(() => {
    const row = repository.getSourceEvent(sourceName, sourceId);
    if (!row?.proposed || row.proposed !== proposed) {
      throw Object.assign(new Error('Source changed. Reload before reviewing.'), { status: 409 });
    }
    if (accept) {
      repository.updateEvent(row.event_id, { ...requireEvent(row.event_id), ...JSON.parse(row.proposed) });
    }
    repository.acknowledgeSourceUpdate(sourceName, sourceId);
  });
}

export function startScrapeRun(sourceName) {
  return repository.startScrapeRun(sourceName, new Date().toISOString());
}

export function finishScrapeRun(id, counts, errors, skippedDetails = []) {
  const normalized = normalizeSkippedDetails(skippedDetails);
  const skippedDetailsJson = normalized.length > 0 ? JSON.stringify(normalized) : null;
  repository.finishScrapeRun(
    id,
    new Date().toISOString(),
    counts,
    errors.join('\n') || null,
    skippedDetailsJson,
  );
}
