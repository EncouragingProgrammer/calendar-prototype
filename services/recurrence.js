import rrulePkg from 'rrule';

const { RRule } = rrulePkg;

function toWallUtcDate(localIso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(localIso || ''));
  if (!match) return null;
  const [, y, m, d, hh, mm] = match.map(Number);
  return new Date(Date.UTC(y, m - 1, d, hh, mm, 0, 0));
}

function fromWallUtcDate(date) {
  return date.toISOString().slice(0, 16);
}

export function addDaysLocalIso(localIso, days) {
  const base = toWallUtcDate(localIso);
  if (!base) return null;
  return fromWallUtcDate(new Date(base.getTime() + days * 86400000));
}

export function normalizeRRuleString(ruleString) {
  if (!ruleString) return null;
  const trimmed = String(ruleString).trim().replace(/^RRULE:/i, '');
  return trimmed || null;
}

export function isValidRRule(ruleString) {
  const normalized = normalizeRRuleString(ruleString);
  if (!normalized) return false;
  try {
    const parsed = RRule.parseString(normalized);
    if (parsed.freq == null) return false;
    new RRule({ ...parsed, dtstart: new Date(Date.UTC(2026, 0, 1, 12, 0)) });
    return true;
  } catch {
    return false;
  }
}

export function describeRRule(ruleString) {
  const normalized = normalizeRRuleString(ruleString);
  if (!normalized) return null;
  try {
    const parsed = RRule.parseString(normalized);
    return new RRule(parsed).toText();
  } catch {
    return normalized;
  }
}

export function expandEventOccurrences(event, rangeStartIso, rangeEndIso, maxOccurrences = 100) {
  if (!event.rrule) {
    return [{
      ...event,
      occurrence_start: event.start_time,
      occurrence_end: event.end_time || null,
      recurrence_summary: null,
    }];
  }
  const dtstart = toWallUtcDate(event.start_time);
  const rangeStart = toWallUtcDate(rangeStartIso || event.start_time);
  const rangeEnd = toWallUtcDate(rangeEndIso || '2099-12-31T23:59');
  if (!dtstart || !rangeStart || !rangeEnd) {
    return [{
      ...event,
      occurrence_start: event.start_time,
      occurrence_end: event.end_time || null,
      recurrence_summary: describeRRule(event.rrule),
    }];
  }
  const dtend = event.end_time ? toWallUtcDate(event.end_time) : null;
  const durationMs = dtend && dtend.getTime() >= dtstart.getTime() ? dtend.getTime() - dtstart.getTime() : 0;
  const summary = describeRRule(event.rrule);
  try {
    const parsed = RRule.parseString(normalizeRRuleString(event.rrule));
    const rule = new RRule({ ...parsed, dtstart });
    const dates = rule.between(rangeStart, rangeEnd, true).slice(0, maxOccurrences);
    return dates.map(date => ({
      ...event,
      occurrence_start: fromWallUtcDate(date),
      occurrence_end: dtend ? fromWallUtcDate(new Date(date.getTime() + durationMs)) : null,
      recurrence_summary: summary,
    }));
  } catch {
    return [{
      ...event,
      occurrence_start: event.start_time,
      occurrence_end: event.end_time || null,
      recurrence_summary: summary,
    }];
  }
}
