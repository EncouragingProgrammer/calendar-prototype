import { createHash } from 'node:crypto';
import { isValidRRule, normalizeRRuleString } from './recurrence.js';

export const CATEGORIES = ['Arts', 'Community', 'Family', 'Sports', 'Other'];
export const KNOWN_MUNICIPALITIES = [
  'RM of Estevan',
  'Estevan',
  'Weyburn',
  'Bienfait',
  'Macoun',
  'Ocean Man First Nation',
  'Lampman',
  'Midale',
  'Torquay',
  'Benson',
  'Oxbow',
  'Alameda',
  'Carnduff',
  'Stoughton',
  'Carlyle',
];

const RM_ESTEVAN_ALIASES = [
  'rm of estevan',
  'r.m. of estevan',
  'rural municipality of estevan',
];
export const ATTENDANCE_MODES = ['offline', 'online', 'mixed'];
export const EVENT_STATUSES = ['scheduled', 'cancelled', 'postponed', 'rescheduled'];
export const LICENSE_TYPES = ['first_party_submission', 'written_partner_agreement', 'open_municipal_feed'];

const CANONICAL_CATEGORY_LOWER = Object.fromEntries(CATEGORIES.map(c => [c.toLowerCase(), c]));

const CATEGORY_ALIASES = {
  Community: [
    'community', 'community events', 'community event', 'municipal', 'municipal notice',
    'municipal notices', 'municipal events', 'town', 'town events', 'town calendar',
    'town council', 'council', 'civic', 'civic events', 'public notice', 'public notices',
    'public meeting', 'public meetings', 'government', 'local', 'local events', 'market',
    'markets', 'farmers market', "farmer's market", 'festival', 'festivals', 'fundraiser',
    'fundraisers', 'charity', 'parade', 'parades', 'networking', 'seniors', 'volunteer',
    'library', 'workshop', 'workshops', 'education', 'meetings', 'meeting', 'agm',
    'social', 'socialevent', 'foodevent', 'saleevent', 'educationevent', 'general',
    'events', 'notice', 'notices',
  ],
  Arts: [
    'arts', 'art', 'arts & culture', 'arts and culture', 'culture', 'music',
    'concert', 'concerts', 'theatre', 'theater', 'visual arts', 'performing arts',
    'exhibition', 'exhibitions', 'gallery', 'film', 'musicevent', 'theaterevent',
    'visualartsevent', 'danceevent', 'comedyevent',
  ],
  Sports: [
    'sports', 'sport', 'recreation', 'athletics', 'hockey', 'curling', 'fitness',
    'golf', 'rodeo', 'sportsevent',
  ],
  Family: [
    'family', 'family friendly', 'family-friendly', 'kids', 'children', 'youth',
    'kids & family', 'family & kids',
  ],
};

const ALIAS_LOOKUP = new Map();
for (const [cat, aliases] of Object.entries(CATEGORY_ALIASES)) {
  for (const alias of aliases) ALIAS_LOOKUP.set(alias, cat);
}

const CATEGORY_KEYWORDS = [
  ['Sports', [
    'hockey', 'curling', 'skating', 'skate', 'soccer', 'basketball',
    'baseball', 'softball', 'rodeo', 'tournament', 'marathon', '5k',
    '10k', 'fun run', 'road race', 'golf', 'volleyball', 'fitness',
    'yoga', 'swimming', 'pickleball', 'bowling', 'lacrosse', 'football',
    'wrestling', 'gymnastics', 'shinny', 'bonspiel',
  ]],
  ['Arts', [
    'concert', 'concerts', 'music', 'musical', 'acoustic', 'jam session',
    'open mic', 'theatre', 'theater', 'art', 'arts', 'gallery',
    'painting', 'pottery', 'clay', 'ceramics', 'sculpture', 'film',
    'cinema', 'choir', 'symphony', 'orchestra', 'museum', 'poetry',
    'author reading', 'comedy show', 'dance recital', 'ballet', 'beadwork',
  ]],
  ['Family', [
    'family', 'families', 'kids', 'kid-friendly', 'children', 'youth',
    'storytime', 'story time', 'toddler', 'preschool', 'santa',
    'carnival', 'playground', 'easter', 'halloween', 'trick or treat',
    'day camp', 'summer camp', 'kids craft', 'family craft', 'craft afternoon',
  ]],
  ['Community', [
    'community', 'council', 'municipal', 'municipality', 'civic',
    'town hall', 'public hearing', 'public notice', 'public meeting',
    'open house', 'bylaw', 'election', 'committee', 'board meeting',
    'agm', 'annual general meeting', 'garbage', 'recycling',
    'transfer station', 'water main', 'street sweeping', 'snow removal',
    'town office', 'village office', 'rm office', 'chamber of commerce',
    'farmers market', "farmer's market", 'market', 'trade show',
    'craft sale', 'bake sale', 'garage sale', 'rummage sale',
    'swap meet', 'festival', 'fair', 'exhibition', 'parade',
    'celebration', 'canada day', 'remembrance day', 'memorial',
    'ceremony', 'heritage', 'cultural', 'round dance', 'powwow',
    'pow wow', 'fundraiser', 'fundraising', 'charity', 'benefit',
    'telethon', 'food bank', 'blood donor', 'donation', 'volunteer',
    'feast', 'supper', 'pancake breakfast', 'breakfast', 'brunch',
    'luncheon', 'banquet', 'gala', 'potluck', 'bbq', 'barbecue',
    'picnic', 'tea', 'social', 'gathering', 'bingo', 'chase the ace',
    'raffle', 'auction', 'legion', 'rotary', 'lions club', 'kinette',
    'kinsmen', 'elks', 'knights of columbus', '4-h', 'seniors',
    'senior centre', 'senior center', 'library', 'workshop', 'webinar',
    'seminar', 'info session', 'information session', 'job fair',
    'career fair', 'cleanup', 'clean-up', 'neighbourhood',
    'neighborhood', 'block party',
  ]],
];

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const CATEGORY_PATTERNS = CATEGORY_KEYWORDS.map(([category, keywords]) => {
  const escaped = [...keywords].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|');
  return [category, new RegExp(`(?<![a-z0-9])(?:${escaped})(?![a-z0-9])`, 'i')];
});

const MUNICIPAL_SOURCE_RE = /(?:town of |village of |city of |rm of |rural municipality|prairie\.town|municipality|first nation)/i;
const ARTS_SOURCE_RE = /(?:arts council|art gallery|museum)/i;

export function normalizeCategoryLabel(raw) {
  const cleaned = String(raw || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!cleaned || cleaned === 'uncategorized' || cleaned === 'other' || cleaned === 'none') {
    return null;
  }
  if (CANONICAL_CATEGORY_LOWER[cleaned]) return CANONICAL_CATEGORY_LOWER[cleaned];
  if (ALIAS_LOOKUP.has(cleaned)) return ALIAS_LOOKUP.get(cleaned);
  return null;
}

export function classifyCategory(event) {
  const hints = [];
  if (event?.category) hints.push(event.category);
  if (Array.isArray(event?.categories)) hints.push(...event.categories);
  for (const hint of hints) {
    const normalized = normalizeCategoryLabel(hint);
    if (normalized && normalized !== 'Other') return normalized;
  }

  const haystack = `${event?.title || ''} ${event?.description || ''} ${event?.location || ''}`.toLowerCase();
  for (const [category, pattern] of CATEGORY_PATTERNS) {
    if (pattern.test(haystack)) return category;
  }

  const sourceText = `${event?.source_name || ''} ${event?.source_url || ''}`;
  if (MUNICIPAL_SOURCE_RE.test(sourceText)) return 'Community';
  if (ARTS_SOURCE_RE.test(sourceText)) return 'Arts';
  return 'Other';
}

export function invalid(message) {
  return Object.assign(new Error(message), { status: 400 });
}

export function text(value, name, max = 500, required = false) {
  if (value == null || value === '') {
    if (required) throw invalid(`${name} is required`);
    return null;
  }
  if (typeof value !== 'string' || value.trim().length > max) throw invalid(`${name} must be text of at most ${max} characters`);
  const result = value.trim();
  if (required && !result) throw invalid(`${name} is required`);
  return result || null;
}

export function localDate(value, name, required = false) {
  const result = text(value, name, 25, required);
  if (!result) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(result)) throw invalid(`${name} must be a local date and time`);
  const date = new Date(result.slice(0, 16) + '-06:00');
  const normalized = new Date(date.getTime() - 6 * 3600000);
  if (!Number.isFinite(date.getTime()) || normalized.toISOString().slice(0, 16) !== result.slice(0, 16)) throw invalid(`${name} is invalid`);
  return result.slice(0, 16);
}

export function normalizeMunicipality(municipality, location, address) {
  const explicit = text(municipality, 'municipality', 120);
  if (explicit) {
    const explicitLower = explicit.toLowerCase();
    if (RM_ESTEVAN_ALIASES.some(alias => explicitLower.includes(alias))) return 'RM of Estevan';
    for (const known of KNOWN_MUNICIPALITIES) {
      if (explicitLower === known.toLowerCase()) return known;
    }
    return explicit;
  }
  const haystack = `${location || ''} ${address || ''}`.toLowerCase();
  if (RM_ESTEVAN_ALIASES.some(alias => haystack.includes(alias))) return 'RM of Estevan';
  for (const known of KNOWN_MUNICIPALITIES) {
    if (haystack.includes(known.toLowerCase())) return known;
  }
  return null;
}

export function canonicalToken(value) {
  return String(value || '')
    .replace(/^\s*(?:\[(?:cancelled|canceled|postponed|rescheduled)\]|(?:cancelled|canceled|postponed|rescheduled)\s*[:\-–—])\s*/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function computeDedupFingerprint({ title, municipality, location, start_time }) {
  const canonTitle = canonicalToken(title);
  const canonPlace = canonicalToken(municipality || location || '');
  const startMinute = String(start_time || '').slice(0, 16);
  return createHash('sha256').update(`${canonTitle}|${canonPlace}|${startMinute}`).digest('hex');
}

export function validateEvent(body) {
  const event = {};
  for (const name of [
    'title', 'description', 'location', 'address', 'municipality',
    'category', 'contact_name', 'contact_phone', 'contact_email',
    'external_source_id', 'external_uid',
  ]) {
    event[name] = text(body[name], name, name === 'description' ? 10000 : 300, name === 'title');
  }
  const rawCategory = event.category;
  if (rawCategory) {
    const exactMatch = CANONICAL_CATEGORY_LOWER[rawCategory.toLowerCase()];
    if (exactMatch) {
      event.category = exactMatch;
    } else {
      const aliasMatch = normalizeCategoryLabel(rawCategory);
      if (!aliasMatch) throw invalid('Choose a supported category');
      event.category = aliasMatch;
    }
  } else {
    event.category = classifyCategory({
      ...event,
      categories: body?.categories,
      source_name: body?.source_name,
      source_url: body?.source_url,
    });
  }

  event.municipality = normalizeMunicipality(event.municipality, event.location, event.address);

  const rawProvince = text(body.province_code, 'province_code', 10);
  event.province_code = (rawProvince || 'SK').toUpperCase();
  if (!/^[A-Z]{2}$/.test(event.province_code)) throw invalid('province_code must be a 2-letter code');

  const rawMode = text(body.attendance_mode, 'attendance_mode', 20);
  event.attendance_mode = (rawMode || 'offline').toLowerCase();
  if (!ATTENDANCE_MODES.includes(event.attendance_mode)) throw invalid('Invalid attendance_mode');

  event.virtual_url = text(body.virtual_url, 'virtual_url', 2000);
  if (event.virtual_url) {
    if (!/^https?:\/\//.test(event.virtual_url)) throw invalid('virtual_url must use HTTP or HTTPS');
    try { new URL(event.virtual_url); } catch { throw invalid('Invalid virtual_url'); }
  }

  const rawEventStatus = text(body.event_status, 'event_status', 20);
  event.event_status = (rawEventStatus || 'scheduled').toLowerCase();
  if (!EVENT_STATUSES.includes(event.event_status)) throw invalid('Invalid event_status');

  const rawRule = text(body.rrule, 'rrule', 500);
  event.rrule = normalizeRRuleString(rawRule);
  if (event.rrule && !isValidRRule(event.rrule)) throw invalid('Invalid RFC 5545 rrule');

  event.timezone = text(body.timezone, 'timezone', 64) || 'America/Regina';

  event.license_type = text(body.license_type, 'license_type', 64);
  if (event.license_type && !LICENSE_TYPES.includes(event.license_type)) throw invalid('Invalid license_type');

  event.start_time = localDate(body.start_time, 'start_time', true);
  event.end_time = localDate(body.end_time, 'end_time');
  if (event.end_time && event.end_time < event.start_time) throw invalid('End time must be on or after start time');
  if (event.contact_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(event.contact_email)) throw invalid('Enter a valid contact email');

  event.dedup_fingerprint = computeDedupFingerprint(event);
  return event;
}

export function eventId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw invalid('Invalid event ID');
  return id;
}
