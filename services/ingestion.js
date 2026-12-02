import { randomUUID } from 'node:crypto';
import * as repository from '../repositories/eventRepository.js';
import { validateEvent, text, invalid } from './validation.js';

export const REQUIRED_FIELDS = ['title', 'start_time', 'source_url'];
export const BLOCKED_WORDS = ['buy cheap', 'casino', 'crypto giveaway'];

const STATUS_PREFIX_RE = /^\s*(?:\[(cancelled|canceled|postponed|rescheduled)\]|(cancelled|canceled|postponed|rescheduled)\s*[:\-–—])\s*/i;

const CATEGORY_KEYWORDS = [
  ['Sports', ['hockey', 'curling', 'skating', 'skate', 'soccer', 'basketball', 'baseball', 'softball', 'rodeo', 'tournament', 'marathon', '5k', 'run', 'golf', 'volleyball', 'fitness']],
  ['Arts', ['concert', 'music', 'acoustic', 'jam', 'theatre', 'theater', 'art', 'gallery', 'painting', 'pottery', 'film', 'choir', 'symphony', 'museum', 'poetry', 'open mic']],
  ['Family', ['family', 'kids', 'children', 'youth', 'storytime', 'craft', 'santa', 'carnival', 'playground', 'easter', 'halloween', 'farmers market', 'market']],
  ['Community', ['community', 'council', 'town hall', 'fundraiser', 'feast', 'supper', 'bingo', 'volunteer', 'legion', 'workshop', 'webinar', 'library', 'festival', 'round dance', 'powwow']],
];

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

export function extractEventStatus(title, description = '') {
  const rawTitle = String(title || '').trim();
  const prefixMatch = STATUS_PREFIX_RE.exec(rawTitle);
  if (prefixMatch) {
    const token = (prefixMatch[1] || prefixMatch[2] || '').toLowerCase();
    const status = token === 'canceled' ? 'cancelled' : token;
    const cleanedTitle = rawTitle.slice(prefixMatch[0].length).trim() || rawTitle;
    return { event_status: status, title: cleanedTitle };
  }
  const combined = `${rawTitle} ${description || ''}`.toLowerCase();
  if (/\b(event\s+cancelled|has\s+been\s+cancelled|cancelled\s+due\s+to)\b/.test(combined)) {
    return { event_status: 'cancelled', title: rawTitle };
  }
  if (/\b(postponed\s+until|has\s+been\s+postponed)\b/.test(combined)) {
    return { event_status: 'postponed', title: rawTitle };
  }
  if (/\b(rescheduled\s+to|has\s+been\s+rescheduled)\b/.test(combined)) {
    return { event_status: 'rescheduled', title: rawTitle };
  }
  return { event_status: 'scheduled', title: rawTitle };
}

export function classifyCategory(event) {
  const current = typeof event?.category === 'string' ? event.category.trim() : '';
  if (current && current !== 'Other' && ['Arts', 'Community', 'Family', 'Sports'].includes(current)) {
    return current;
  }
  const haystack = `${event?.title || ''} ${event?.description || ''} ${event?.location || ''}`.toLowerCase();
  for (const [category, keywords] of CATEGORY_KEYWORDS) {
    if (keywords.some(keyword => haystack.includes(keyword))) return category;
  }
  return current || 'Other';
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

export function ingestEvent(raw) {
  const extracted = extractEventStatus(raw.title, raw.description);
  const prepared = {
    ...raw,
    title: extracted.title,
    event_status: raw.event_status || extracted.event_status,
    category: classifyCategory(raw),
  };
  const event = validateEvent(prepared);
  if (typeof raw.photo_url === 'string' && /^https?:\/\//i.test(raw.photo_url.trim())) {
    try {
      new URL(raw.photo_url.trim());
      event.photo_url = raw.photo_url.trim().slice(0, 2000);
    } catch {
      // Ignore invalid external image URLs on automated ingest.
    }
  }
  const sourceName = text(raw.source_name, 'source_name', 300, true);
  const url = text(raw.source_url, 'source_url', 2000, true);
  if (!/^https?:\/\//.test(url)) throw invalid('Source URL must use HTTP or HTTPS');
  new URL(url);
  // Recurring listings must supply an occurrence-specific source_id.
  const sourceId = text(raw.source_id || raw.external_uid || url, 'source_id', 2000, true);
  const snapshot = JSON.stringify(event);
  const now = new Date().toISOString();
  return repository.transaction(() => {
    const existing = repository.getSourceEvent(sourceName, sourceId);
    if (existing) {
      const proposed = existing.snapshot === snapshot ? null : snapshot;
      repository.proposeSourceUpdate(sourceName, sourceId, proposed, now);
      return proposed && proposed !== existing.proposed ? 'updated' : 'unchanged';
    }
    // Associate historical imports by their source URL, preserving editorial state.
    const legacy = !raw.source_id && !raw.external_uid && repository.findLegacyEvent(sourceName, url);
    const id = legacy?.id || repository.createEvent(event, { name: sourceName, url });
    repository.createSourceEvent(sourceName, sourceId, id, snapshot, legacy ? snapshot : null, now);
    return legacy ? 'updated' : 'added';
  });
}

export function ingestBatch(payload) {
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

  for (const raw of items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push('Invalid event entry');
      results.push({ outcome: 'error', reason: 'Invalid event entry' });
      continue;
    }

    const sourceName = typeof raw.source_name === 'string' && raw.source_name.trim()
      ? raw.source_name.trim().slice(0, 300)
      : 'Python Collector';
    const rawUrl = typeof raw.source_url === 'string' && raw.source_url.trim()
      ? raw.source_url.trim().slice(0, 2000)
      : null;

    const [keep, reason] = keepEvent(raw);
    if (!keep) {
      counts.filtered++;
      const fallbackUrl = rawUrl || `urn:filtered:${randomUUID()}`;
      const id = repository.createFilteredEvent(raw, { name: sourceName, url: fallbackUrl }, reason);
      results.push({ id, title: raw.title ?? null, outcome: 'filtered', reason });
      continue;
    }

    try {
      if (!/^https?:\/\//.test(rawUrl)) throw invalid('Source URL must use HTTP or HTTPS');
      new URL(rawUrl);

      const extracted = extractEventStatus(raw.title, raw.description);
      const prepared = {
        ...raw,
        title: extracted.title,
        event_status: raw.event_status || extracted.event_status,
        category: classifyCategory(raw),
      };
      const event = validateEvent(prepared);
      if (typeof raw.photo_url === 'string' && /^https?:\/\//i.test(raw.photo_url.trim())) {
        try {
          new URL(raw.photo_url.trim());
          event.photo_url = raw.photo_url.trim().slice(0, 2000);
        } catch {
          // Ignore invalid external image URLs on automated ingest.
        }
      }
      const sourceId = text(raw.source_id || raw.external_uid || rawUrl, 'source_id', 2000, true);
      const snapshot = JSON.stringify(event);
      const now = new Date().toISOString();

      const outcome = repository.transaction(() => {
        const existingSource = repository.getSourceEvent(sourceName, sourceId);
        if (existingSource) {
          const proposed = existingSource.snapshot === snapshot ? null : snapshot;
          repository.proposeSourceUpdate(sourceName, sourceId, proposed, now);
          const status = proposed && proposed !== existingSource.proposed ? 'updated' : 'unchanged';
          return { id: existingSource.event_id, outcome: status };
        }

        if (event.external_source_id && event.external_uid) {
          const existingUid = repository.findByExternalUid(event.external_source_id, event.external_uid);
          if (existingUid) {
            return { id: existingUid.id, outcome: 'unchanged' };
          }
        }

        const duplicates = repository.findByDedupFingerprint(event.dedup_fingerprint);
        if (duplicates.length > 0) {
          return { id: duplicates[0].id, outcome: 'duplicate', duplicate_of: duplicates[0].id };
        }

        const id = repository.createEvent(event, { name: sourceName, url: rawUrl }, 'pending', null);
        repository.createSourceEvent(sourceName, sourceId, id, snapshot, null, now);
        return { id, outcome: 'created' };
      });

      counts[outcome.outcome]++;
      results.push({ title: event.title, ...outcome });
    } catch (error) {
      errors.push(error.message);
      results.push({ title: raw.title ?? null, outcome: 'error', reason: error.message });
    }
  }

  return { ...counts, errors, results };
}
