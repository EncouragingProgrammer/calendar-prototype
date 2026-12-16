import { createHash } from 'node:crypto';
import { isValidRRule, normalizeRRuleString } from './recurrence.js';
import { classifyWithOllama } from './ollamaClassifier.js';

export const CATEGORIES = ['Arts', 'Community', 'Family', 'Sports'];
export const KNOWN_MUNICIPALITIES = [
  'RM of Estevan',
  'Estevan',
  'Weyburn',
  'Bienfait',
  'Macoun',
  'Ocean Man First Nation',
  'Pheasant Rump Nakota First Nation',
  'White Bear First Nations',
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

const MUNICIPALITY_ALIASES = [
  ['RM of Estevan', ['rm of estevan', 'r.m. of estevan', 'rural municipality of estevan']],
  ['Pheasant Rump Nakota First Nation', ['pheasant rump nakota first nation', 'pheasant rump nakota nation', 'pheasant rump first nation', 'pheasant rump nakota', 'pheasant rump']],
  ['White Bear First Nations', ['white bear first nations', 'white bear first nation', 'white bear lake', 'white bear band', 'white bear', 'bear claw casino', 'bear claw hotel', 'bear claw resort', 'bear claw', 'carlyle lake']],
  ['Ocean Man First Nation', ['ocean man first nation', 'ocean man band', 'ocean man']],
];
export const ATTENDANCE_MODES = ['offline', 'online', 'mixed'];
export const EVENT_STATUSES = ['scheduled', 'cancelled', 'postponed', 'rescheduled'];
export const LICENSE_TYPES = ['first_party_submission', 'written_partner_agreement', 'open_municipal_feed'];
export const CLASSIFIER_VERSION = 'rule-v3';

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
    'events', 'featured', 'notice', 'notices',
  ],
  Arts: [
    'arts', 'art', 'arts & culture', 'arts and culture', 'culture', 'music',
    'concert', 'concerts', 'theatre', 'theater', 'visual arts', 'performing arts',
    'exhibition', 'exhibitions', 'gallery', 'film', 'musicevent', 'theaterevent',
    'visualartsevent', 'danceevent', 'comedyevent',
  ],
  Sports: [
    'sports', 'sport', 'recreation', 'athletics', 'hockey', 'sjhl', 'whl',
    'curling', 'fitness', 'golf', 'rodeo', 'sportsevent',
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

const SPECIFIC_KEYWORDS = [
  ['Sports', [
    'hockey', 'curling', 'skating', 'skate', 'soccer', 'basketball',
    'baseball', 'softball', 'fastball', 'slowpitch', 'slo-pitch',
    'rodeo', 'bull riding', 'barrel racing', 'team roping',
    'tournament', 'marathon', 'half marathon', '5k', '10k',
    'fun run', 'road race', 'golf', 'volleyball', 'fitness',
    'yoga', 'pilates', 'zumba', 'swimming', 'swim meet',
    'pickleball', 'bowling', 'lacrosse', 'football', 'rugby',
    'wrestling', 'boxing', 'mma', 'karate', 'taekwondo',
    'jiu-jitsu', 'archery', 'track and field', 'cross country',
    'triathlon', 'cycling', 'bike race', 'motocross', 'speedway',
    'stock car', 'drag racing', 'derby', 'figure skating',
    'ringette', 'broomball', 'badminton', 'tennis', 'squash',
    'disc golf', 'darts', 'trap shoot', 'trapshooting',
    'gymnastics', 'shinny', 'bonspiel',
    'vs', 'vs.', 'v.s.', 'sjhl', 'whl', 'nhl', 'cfl',
    'u18', 'u15', 'u13', 'u11', 'aaa', 'playoff', 'playoffs',
    'championship', 'championships', 'home opener', 'puck drop',
    'faceoff', 'face-off', 'exhibition game', 'regular season',
    'regular season game', 'preseason', 'pre-season', 'home game',
    'away game', 'doubleheader', 'scrimmage', 'tryout', 'tryouts',
    'league game', 'all-star game', 'game day', 'gameday',
    'red wings', 'bruins', 'broncos', 'millionaires', 'terriers',
    'bombers', 'mustangs', 'klippers', 'north stars', 'ice wolves',
    'warman wolverines', 'wolverines', 'hawks', 'gold wings',
    'estevan bears', 'regina pats', 'moose jaw warriors',
    'saskatoon blades', 'prince albert raiders', 'roughriders',
    'saskatchewan rush',
    'aquatic', 'aquatics', 'lane swim', 'public swim', 'aquafit',
    'aqua fit', 'water aerobics', 'swim lessons', 'swimming lessons',
    'lifeguard', 'public skating', 'public skate', 'holiday swim',
    'holiday skate', 'stick & puck', 'stick and puck',
    'drop-in hockey', 'drop-in basketball',
    'drop-in volleyball', 'drop-in pickleball',
    'drop-in fitness', 'group fitness', 'spin class',
  ]],
  ['Arts', [
    'concert', 'concerts', 'music', 'musical', 'acoustic', 'jam session',
    'open mic', 'theatre', 'theater', 'art', 'arts', 'artist', 'artists',
    'gallery', 'painting', 'paint', 'watercolour', 'watercolor',
    'oil pastel', 'pastel', 'stencil', 'stencils', 'pottery', 'clay',
    'ceramics', 'sculpture', 'henna', 'film', 'cinema', 'choir',
    'symphony', 'orchestra', 'museum', 'poetry', 'author reading',
    'comedy show', 'dance recital', 'ballet', 'beadwork',
  ]],
  ['Family', [
    'family', 'families', 'kids', 'kid-friendly', 'children', 'youth',
    'storytime', 'story time', 'toddler', 'preschool', 'santa',
    'carnival', 'playground', 'easter', 'halloween', 'trick or treat',
    'day camp', 'summer camp', 'kids craft', 'family craft', 'craft afternoon',
    'family swim', 'parent & tot swim', 'tot swim', 'kids swim',
    'vacation bible school', 'vbs',
  ]],
];

const TITLE_COMMUNITY_KEYWORDS = [
  'parade of lights', 'parade', 'farmers market', "farmer's market",
  'winter market', 'winter markets', 'market', 'markets', 'holiday train',
  'sparkles', 'sparkle', 'festival', 'council', 'town hall', 'public hearing',
  'fundraiser', 'supper', 'feast', 'pancake breakfast', 'bingo', 'dart night',
  'bible study', 'powwow', 'round dance', 'agm', 'sidewalk days',
  'block party', 'trade show', 'swap meet', 'bake sale', 'garage sale',
  'rummage sale',
];

const COMMUNITY_KEYWORDS = [
  'community', 'council', 'municipal', 'municipality', 'civic',
  'town hall', 'public hearing', 'public notice', 'public meeting',
  'open house', 'open to the public', 'bylaw', 'election', 'committee',
  'board meeting', 'agm', 'annual general meeting', 'garbage', 'recycling',
  'transfer station', 'water main', 'street sweeping', 'snow removal',
  'town office', 'village office', 'rm office', 'chamber of commerce',
  'farmers market', "farmer's market", 'winter market', 'winter markets',
  'market', 'markets', 'trade show', 'craft sale', 'bake sale',
  'garage sale', 'rummage sale', 'swap meet', 'festival', 'fair',
  'exhibition', 'parade of lights', 'parade', 'holiday lights',
  'light display', 'sparkles', 'sparkle', 'holiday train', 'holiday season',
  'celebration', 'canada day', 'remembrance day', 'memorial',
  'ceremony', 'heritage', 'cultural', 'round dance', 'powwow',
  'pow wow', 'fundraiser', 'fundraising', 'charity', 'benefit',
  'telethon', 'food bank', 'blood donor', 'donation', 'volunteer',
  'feast', 'supper', 'pancake breakfast', 'breakfast', 'brunch',
  'luncheon', 'banquet', 'gala', 'potluck', 'bbq', 'barbecue',
  'picnic', 'tea', 'social', 'gathering', 'bingo', 'dart night', 'chase the ace',
  'raffle', 'auction', 'legion', 'rotary', 'lions club', 'kinette',
  'kinsmen', 'elks', 'knights of columbus', '4-h', 'seniors',
  'senior centre', 'senior center', 'library', 'public library',
  'estevan public library', 'weyburn public library', 'southeast regional library',
  'book club', 'author talk', 'reading club',
  'workshop', 'webinar',
  'seminar', 'info session', 'information session', 'job fair',
  'career fair', 'cleanup', 'clean-up', 'neighbourhood',
  'neighborhood', 'block party', 'sidewalk days', 'mixer', 'street fair',
  'church', 'parish', 'cathedral', 'chapel', 'united church',
  'catholic', 'anglican', 'lutheran', 'baptist', 'presbyterian',
  'pentecostal', 'alliance church', 'gospel', 'fellowship', 'ministry',
  'vespers', 'christmas eve service', 'easter service', 'fowl supper',
  'fall supper', 'church supper', 'mosque', 'masjid', 'islamic centre',
  'islamic center', 'muslim', 'eid', 'eid al-fitr', 'eid al-adha',
  'iftar', 'ramadan', 'jumuah', 'jummah', 'synagogue', 'temple',
  'gurdwara', 'sikh', 'diwali', 'vaisakhi', 'hanukkah', 'chanukah',
  'passover', 'buddhist', 'interfaith', 'multi-faith', 'multifaith',
  'faith community', 'worship', 'prayer', 'bible study', 'memorial service',
];

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeMatchText(value) {
  return String(value || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .toLowerCase();
}

function compileKeywordPattern(keywords) {
  const escaped = [...keywords].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|');
  return new RegExp(`(?<![a-z0-9])(?:${escaped})(?![a-z0-9])`, 'i');
}

const SPECIFIC_PATTERNS = SPECIFIC_KEYWORDS.map(([category, keywords]) => [
  category,
  compileKeywordPattern(keywords),
]);
const TITLE_COMMUNITY_PATTERN = compileKeywordPattern(TITLE_COMMUNITY_KEYWORDS);
const COMMUNITY_PATTERN = compileKeywordPattern(COMMUNITY_KEYWORDS);

const ARTS_VENUE_RE = /(?:estevan arts council|signal hill arts centre|orpheum theatre|crocus 80 theatre|tommy douglas centre|weyburn concert series|souris valley museum|art gallery|museum)/i;
const SPORTS_AQUATICS_VENUE_RE = /(?:whitecap resources centre|access communications aquatic centre|estevan leisure centre|power dodge curling centre|power dodge arena|weyburn leisure centre|credit union spark centre)/i;
const FAMILY_RECREATION_RE = /(?<![a-z0-9])(?:family public swim|family public skate|family swim|family skate|parent\s*(?:&|and)\s*tot(?:\s+(?:swim|skate))?|tot swim|kids swim)(?![a-z0-9])/i;
const AFFINITY_PLACE_RE = /\baffinity place\b/i;
const SPORTS_CUE_RE = /\b(?:hockey|skate|skating|game|matchup|vs\.?|bruins|bears|tournament|curling|bonspiel|ice|rink)\b/i;
const FAMILY_CUE_RE = /\b(?:family|families|tot|tots|kids|children|youth)\b/i;

export function normalizeCategoryLabel(raw) {
  const cleaned = normalizeMatchText(raw).replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned === 'uncategorized' || cleaned === 'other' || cleaned === 'none') {
    return null;
  }
  if (CANONICAL_CATEGORY_LOWER[cleaned]) return CANONICAL_CATEGORY_LOWER[cleaned];
  if (ALIAS_LOOKUP.has(cleaned)) return ALIAS_LOOKUP.get(cleaned);
  return null;
}

export function classifyCategoryWithMeta(event) {
  const hints = [];
  if (event?.category) hints.push(event.category);
  if (Array.isArray(event?.categories)) hints.push(...event.categories);
  const normalizedHints = hints.map(normalizeCategoryLabel);

  // Tier 1: Explicit Sports, Arts, or Family category/tag hints.
  for (const normalized of normalizedHints) {
    if (normalized === 'Sports' || normalized === 'Arts' || normalized === 'Family') {
      return { category: normalized, classification_source: 'keyword_rule', classifier_version: CLASSIFIER_VERSION };
    }
  }

  // Tier 2a: Title-first checks so strong community titles (markets, parades, holiday train)
  // are not overshadowed by incidental description text, while family recreation & sports/arts titles win cleanly.
  const titleText = normalizeMatchText(event?.title);
  if (FAMILY_RECREATION_RE.test(titleText)) {
    return { category: 'Family', classification_source: 'keyword_rule', classifier_version: CLASSIFIER_VERSION };
  }
  for (const [category, pattern] of SPECIFIC_PATTERNS) {
    if (pattern.test(titleText)) {
      return { category, classification_source: 'keyword_rule', classifier_version: CLASSIFIER_VERSION };
    }
  }
  if (TITLE_COMMUNITY_PATTERN.test(titleText)) {
    return { category: 'Community', classification_source: 'keyword_rule', classifier_version: CLASSIFIER_VERSION };
  }

  // Tier 2b: Specific Sports, Arts, or Family keywords across full event text.
  const haystack = normalizeMatchText(`${event?.title || ''} ${event?.description || ''} ${event?.location || ''}`);
  for (const [category, pattern] of SPECIFIC_PATTERNS) {
    if (pattern.test(haystack)) {
      return { category, classification_source: 'keyword_rule', classifier_version: CLASSIFIER_VERSION };
    }
  }

  // Tier 2c: Dedicated Arts presenters/organizations take precedence over church/hall venue names in location.
  const presenterText = normalizeMatchText(`${event?.source_name || ''} ${event?.source_url || ''}`);
  if (ARTS_VENUE_RE.test(presenterText)) {
    return { category: 'Arts', classification_source: 'venue_rule', classifier_version: CLASSIFIER_VERSION };
  }

  // Tier 3: Community keywords across full event text.
  if (COMMUNITY_PATTERN.test(haystack)) {
    return { category: 'Community', classification_source: 'keyword_rule', classifier_version: CLASSIFIER_VERSION };
  }

  // Tier 4: Deterministic venue/organization fallback (Arts venues -> Arts, Sports/Aquatics venues -> Sports/Family), otherwise Community.
  const venueText = normalizeMatchText(`${event?.source_name || ''} ${event?.source_url || ''} ${event?.location || ''}`);
  if (ARTS_VENUE_RE.test(venueText)) {
    return { category: 'Arts', classification_source: 'venue_rule', classifier_version: CLASSIFIER_VERSION };
  }
  if (SPORTS_AQUATICS_VENUE_RE.test(venueText)) {
    const subCategory = FAMILY_CUE_RE.test(haystack) ? 'Family' : 'Sports';
    return { category: subCategory, classification_source: 'venue_rule', classifier_version: CLASSIFIER_VERSION };
  }
  if (AFFINITY_PLACE_RE.test(venueText) && SPORTS_CUE_RE.test(haystack)) {
    return { category: 'Sports', classification_source: 'venue_rule', classifier_version: CLASSIFIER_VERSION };
  }
  return { category: 'Community', classification_source: 'default_community', classifier_version: CLASSIFIER_VERSION };
}

export function classifyCategory(event) {
  return classifyCategoryWithMeta(event).category;
}

export async function classifyCategoryHybrid(event, ollamaOptions = {}) {
  const layer1 = classifyCategoryWithMeta(event);
  if (layer1.classification_source !== 'default_community') {
    return layer1;
  }
  const ollamaResult = await classifyWithOllama(event, ollamaOptions);
  return ollamaResult || layer1;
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
    const explicitLower = normalizeMatchText(explicit);
    for (const [canonical, aliases] of MUNICIPALITY_ALIASES) {
      if (aliases.some(alias => explicitLower.includes(alias))) return canonical;
    }
    for (const known of KNOWN_MUNICIPALITIES) {
      if (explicitLower === known.toLowerCase()) return known;
    }
    for (const known of KNOWN_MUNICIPALITIES) {
      if (explicitLower.includes(known.toLowerCase())) return known;
    }
    return explicit;
  }
  const haystack = normalizeMatchText(`${location || ''} ${address || ''}`);
  for (const [canonical, aliases] of MUNICIPALITY_ALIASES) {
    if (aliases.some(alias => haystack.includes(alias))) return canonical;
  }
  for (const known of KNOWN_MUNICIPALITIES) {
    if (haystack.includes(known.toLowerCase())) return known;
  }
  return null;
}

export function canonicalToken(value) {
  return String(value || '')
    .replace(/^\s*(?:[\[\(]\s*(?:cancelled|canceled|postponed|rescheduled)\s*[\]\)]|(?:cancelled|canceled|postponed|rescheduled)\s*[:\-–—])\s*/i, '')
    .replace(/\s*(?:[\[\(]\s*(?:cancelled|canceled|postponed|rescheduled)\s*[\]\)]|[:\-–—]\s*(?:cancelled|canceled|postponed|rescheduled))\s*$/i, '')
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

export function computeContentHash({ title, start_time, municipality, location }) {
  const canonTitle = canonicalToken(title);
  const startMinute = String(start_time || '').trim().slice(0, 16);
  const canonPlace = canonicalToken(municipality || location || '');
  return createHash('sha256').update(`${canonTitle}|${startMinute}|${canonPlace}`).digest('hex');
}

export function serializeRawPayload(rawPayload) {
  if (typeof rawPayload === 'string') {
    const trimmed = rawPayload.trim();
    return trimmed ? trimmed.slice(0, 50000) : null;
  }
  if (rawPayload && typeof rawPayload === 'object') {
    try {
      return JSON.stringify(rawPayload).slice(0, 50000);
    } catch {
      return null;
    }
  }
  return null;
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
  const explicitClassificationSource = text(body.classification_source, 'classification_source', 64);
  const explicitClassifierVersion = text(body.classifier_version, 'classifier_version', 64);

  const rawCategory = event.category;
  if (rawCategory && rawCategory.toLowerCase() !== 'other') {
    const exactMatch = CANONICAL_CATEGORY_LOWER[rawCategory.toLowerCase()];
    if (exactMatch) {
      event.category = exactMatch;
    } else {
      const aliasMatch = normalizeCategoryLabel(rawCategory);
      if (!aliasMatch) throw invalid('Choose a supported category');
      event.category = aliasMatch;
    }
    event.classification_source = explicitClassificationSource || 'manual_submission';
    event.classifier_version = explicitClassifierVersion || CLASSIFIER_VERSION;
  } else {
    const classified = classifyCategoryWithMeta({
      ...event,
      category: null,
      categories: body?.categories,
      source_name: body?.source_name,
      source_url: body?.source_url,
    });
    event.category = classified.category;
    event.classification_source = explicitClassificationSource || classified.classification_source;
    event.classifier_version = explicitClassifierVersion || classified.classifier_version;
  }

  event.category_locked = Number(body.category_locked) ? 1 : 0;
  event.raw_payload_json = serializeRawPayload(body.raw_payload_json ?? body.raw_payload);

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
  event.content_hash = computeContentHash(event);
  return event;
}

export function eventId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw invalid('Invalid event ID');
  return id;
}
