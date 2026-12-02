import { normalizeRRuleString } from './recurrence.js';

const REGINA_TIMEZONE_BLOCK = [
  'BEGIN:VTIMEZONE',
  'TZID:America/Regina',
  'X-LIC-LOCATION:America/Regina',
  'BEGIN:STANDARD',
  'TZOFFSETFROM:-0600',
  'TZOFFSETTO:-0600',
  'TZNAME:CST',
  'DTSTART:19700101T000000',
  'END:STANDARD',
  'END:VTIMEZONE',
];

export function escapeIcsText(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

export function foldIcsLine(line) {
  const bytes = Buffer.from(line, 'utf8');
  if (bytes.length <= 75) return line;

  const chunks = [];
  let current = '';
  let currentBytes = 0;

  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    const limit = chunks.length === 0 ? 75 : 74; // Continuation lines start with a leading space.
    if (currentBytes + chBytes > limit && current) {
      chunks.push(chunks.length === 0 ? current : ` ${current}`);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current) {
    chunks.push(chunks.length === 0 ? current : ` ${current}`);
  }
  return chunks.join('\r\n');
}

function formatLocalIcsDateTime(localIso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(localIso || ''));
  if (!match) return null;
  const [, y, m, d, hh, mm, ss = '00'] = match;
  return `${y}${m}${d}T${hh}${mm}${ss}`;
}

function addMinutesLocalIso(localIso, minutes) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(localIso || ''));
  if (!match) return null;
  const [, y, m, d, hh, mm] = match.map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, hh, mm, 0, 0) + minutes * 60000);
  return dt.toISOString().slice(0, 16);
}

function formatUtcStamp(isoString) {
  const date = isoString ? new Date(isoString) : new Date();
  const valid = Number.isNaN(date.getTime()) ? new Date() : date;
  const iso = valid.toISOString().replace(/[-:]/g, '');
  return `${iso.slice(0, 8)}T${iso.slice(9, 15)}Z`;
}

export function formatIcsLocation(event) {
  const province = event.province_code || 'SK';
  const loc = (event.location || '').trim();
  const addr = (event.address || '').trim();
  const muni = (event.municipality || '').trim();

  if (event.attendance_mode === 'online') {
    const label = loc && !/^online\b/i.test(loc) ? `Online — ${loc}` : 'Online';
    return event.virtual_url ? `${label} (${event.virtual_url})` : label;
  }

  const parts = [];
  if (loc) parts.push(loc);
  if (addr) {
    parts.push(addr);
  } else if (muni) {
    parts.push(`${muni}, ${province}`);
  }
  if (!addr && muni && loc && !loc.toLowerCase().includes(muni.toLowerCase()) && !parts.includes(`${muni}, ${province}`)) {
    parts.push(`${muni}, ${province}`);
  }
  if (event.attendance_mode === 'mixed' && event.virtual_url) {
    parts.push(`Online: ${event.virtual_url}`);
  }
  return parts.join(', ');
}

export function mapIcsStatus(eventStatus) {
  if (eventStatus === 'cancelled') return 'CANCELLED';
  if (eventStatus === 'postponed') return 'TENTATIVE';
  return 'CONFIRMED';
}

export function isLocalUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return true;
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return true;
  try {
    const { hostname } = new URL(trimmed);
    const host = hostname.toLowerCase();
    return (
      host === 'localhost'
      || host === '0.0.0.0'
      || host === '::1'
      || host === '[::1]'
      || host.startsWith('127.')
      || host.endsWith('.localhost')
    );
  } catch {
    return true;
  }
}

export function resolveExportEventUrl(event, publicBaseUrl = '') {
  for (const candidate of [event?.registration_url, event?.url, event?.source_url]) {
    if (typeof candidate === 'string' && /^https?:\/\//i.test(candidate.trim()) && !isLocalUrl(candidate)) {
      return candidate.trim();
    }
  }
  const cleanBase = typeof publicBaseUrl === 'string' ? publicBaseUrl.trim().replace(/\/+$/, '') : '';
  if (cleanBase && /^https?:\/\//i.test(cleanBase) && !isLocalUrl(cleanBase) && event?.id) {
    return `${cleanBase}/event.html?id=${event.id}`;
  }
  return '';
}

function buildEventUrl(event, baseUrl) {
  return resolveExportEventUrl(event, baseUrl);
}

function buildVEventLines(event, baseUrl) {
  const lines = ['BEGIN:VEVENT'];
  const uid = event.external_uid
    ? `${String(event.external_uid).replace(/[\r\n\s]+/g, '-')}@sesk-calendar.local`
    : `event-${event.id}@sesk-calendar.local`;
  const tzid = event.timezone || 'America/Regina';
  const dtStart = formatLocalIcsDateTime(event.start_time);
  const effectiveEndIso = event.end_time || addMinutesLocalIso(event.start_time, 60);
  const dtEnd = formatLocalIcsDateTime(effectiveEndIso);

  lines.push(`UID:${escapeIcsText(uid)}`);
  lines.push(`DTSTAMP:${formatUtcStamp(event.reviewed_at || event.scraped_at)}`);
  if (dtStart) lines.push(`DTSTART;TZID=${tzid}:${dtStart}`);
  if (dtEnd) lines.push(`DTEND;TZID=${tzid}:${dtEnd}`);

  const rrule = normalizeRRuleString(event.rrule);
  if (rrule) lines.push(`RRULE:${rrule}`);

  lines.push(`SUMMARY:${escapeIcsText(event.title || 'Community Event')}`);
  if (event.description) {
    lines.push(`DESCRIPTION:${escapeIcsText(event.description)}`);
  }

  const locationText = formatIcsLocation(event);
  if (locationText) {
    lines.push(`LOCATION:${escapeIcsText(locationText)}`);
  }
  if (event.category) {
    lines.push(`CATEGORIES:${escapeIcsText(event.category)}`);
  }

  const eventUrl = buildEventUrl(event, baseUrl);
  if (eventUrl) {
    lines.push(`URL:${eventUrl}`);
  }

  lines.push(`STATUS:${mapIcsStatus(event.event_status)}`);
  lines.push('END:VEVENT');
  return lines;
}

export function buildCalendarFeed(
  events,
  { baseUrl = '', calendarName = 'Southeast Saskatchewan Community Calendar' } = {},
) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//SE SK Community Calendar//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcsText(calendarName)}`,
    'X-WR-TIMEZONE:America/Regina',
    ...REGINA_TIMEZONE_BLOCK,
  ];

  for (const event of events) {
    lines.push(...buildVEventLines(event, baseUrl));
  }

  lines.push('END:VCALENDAR');
  return `${lines.map(foldIcsLine).join('\r\n')}\r\n`;
}

export function buildSingleEventIcs(event, { baseUrl = '' } = {}) {
  const calendarName = event?.title
    ? `${event.title} — SE SK Community Calendar`
    : 'Southeast Saskatchewan Community Calendar';
  return buildCalendarFeed(event ? [event] : [], { baseUrl, calendarName });
}
