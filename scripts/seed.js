// Strictly for isolated local testing and CI verification. Never import from server startup or run against staging/production databases.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { db, initDb } from '../db.js';
import { validateEvent } from '../services/validation.js';
import * as repository from '../repositories/eventRepository.js';

export const SYNTHETIC_SEED_EVENTS = [
  {
    external_source_id: 'synthetic-seed',
    external_uid: 'seed-estevan-harvest-weekend-2027',
    license_type: 'first_party_submission',
    title: 'Estevan Prairie Harvest Makers Weekend',
    description: 'Three-day community craft market, local food stalls, and live acoustic sets at Affinity Place.',
    start_time: '2027-01-15T10:00',
    end_time: '2027-01-17T17:00',
    location: 'Affinity Place',
    address: '701 Souris Avenue, Estevan, SK',
    municipality: 'Estevan',
    province_code: 'SK',
    attendance_mode: 'offline',
    category: 'Community',
    event_status: 'scheduled',
    source_name: 'Southeast SK Synthetic Seed',
    source_url: 'https://calendar-prototype.local/seed/estevan-harvest-weekend',
  },
  {
    external_source_id: 'synthetic-seed',
    external_uid: 'seed-weyburn-tuesday-jam-series',
    license_type: 'first_party_submission',
    title: 'Weyburn Tuesday Acoustic Jam & Open Mic',
    description: 'Weekly drop-in acoustic music circle welcoming local songwriters and listeners of all ages.',
    start_time: '2027-01-12T19:00',
    end_time: '2027-01-12T21:00',
    location: 'Signal Hill Arts Centre',
    address: '424 10th Avenue SE, Weyburn, SK',
    municipality: 'Weyburn',
    province_code: 'SK',
    attendance_mode: 'offline',
    category: 'Arts',
    event_status: 'scheduled',
    rrule: 'FREQ=WEEKLY;BYDAY=TU;COUNT=8',
    timezone: 'America/Regina',
    source_name: 'Southeast SK Synthetic Seed',
    source_url: 'https://calendar-prototype.local/seed/weyburn-tuesday-jam',
  },
  {
    external_source_id: 'synthetic-seed',
    external_uid: 'seed-bienfait-farmers-market',
    license_type: 'first_party_submission',
    title: 'Bienfait Coal Country Farmers Market',
    description: 'Fresh baking, preserves, and regional farm produce hosted inside the Bienfait Memorial Arena.',
    start_time: '2027-01-23T09:30',
    end_time: '2027-01-23T13:30',
    location: 'Bienfait Memorial Arena',
    address: '215 Weldon Street, Bienfait, SK',
    municipality: 'Bienfait',
    province_code: 'SK',
    attendance_mode: 'offline',
    category: 'Family',
    event_status: 'scheduled',
    source_name: 'Southeast SK Synthetic Seed',
    source_url: 'https://calendar-prototype.local/seed/bienfait-farmers-market',
  },
  {
    external_source_id: 'synthetic-seed',
    external_uid: 'seed-macoun-library-crafts',
    license_type: 'first_party_submission',
    title: 'Macoun Public Library Family Craft Afternoon',
    description: 'Free hands-on winter paper crafts and storytime for families in Macoun and surrounding RM.',
    start_time: '2027-01-30T13:30',
    end_time: '2027-01-30T15:30',
    location: 'Macoun Community Hall & Library Room',
    address: '104 Main Street, Macoun, SK',
    municipality: 'Macoun',
    province_code: 'SK',
    attendance_mode: 'offline',
    category: 'Family',
    event_status: 'scheduled',
    source_name: 'Southeast SK Synthetic Seed',
    source_url: 'https://calendar-prototype.local/seed/macoun-library-crafts',
  },
  {
    external_source_id: 'synthetic-seed',
    external_uid: 'seed-ocean-man-cultural-feast',
    license_type: 'first_party_submission',
    title: 'Ocean Man First Nation Community Feast & Cultural Showcase',
    description: 'Community supper, youth drumming, and storytelling gathering celebrating Southeast Saskatchewan heritage.',
    start_time: '2027-02-06T16:00',
    end_time: '2027-02-06T20:00',
    location: 'Ocean Man Community Band Hall',
    address: 'Ocean Man First Nation, SK',
    municipality: 'Ocean Man First Nation',
    province_code: 'SK',
    attendance_mode: 'offline',
    category: 'Community',
    event_status: 'scheduled',
    source_name: 'Southeast SK Synthetic Seed',
    source_url: 'https://calendar-prototype.local/seed/ocean-man-cultural-feast',
  },
  {
    external_source_id: 'synthetic-seed',
    external_uid: 'seed-estevan-cancelled-skate',
    license_type: 'first_party_submission',
    title: 'Estevan Outdoor Skating Social',
    description: 'Cancelled due to forecasted windchill. Watch for a rescheduled February date.',
    start_time: '2027-01-19T18:30',
    end_time: '2027-01-19T20:30',
    location: 'Royal Heights Outdoor Rink',
    address: '800 Valley Street, Estevan, SK',
    municipality: 'Estevan',
    province_code: 'SK',
    attendance_mode: 'offline',
    category: 'Sports',
    event_status: 'cancelled',
    source_name: 'Southeast SK Synthetic Seed',
    source_url: 'https://calendar-prototype.local/seed/estevan-cancelled-skate',
  },
  {
    external_source_id: 'synthetic-seed',
    external_uid: 'seed-se-sk-digital-webinar',
    license_type: 'first_party_submission',
    title: 'Southeast Saskatchewan Community Volunteer Onboarding Webinar',
    description: 'Online orientation session for regional non-profit boards and festival volunteers.',
    start_time: '2027-01-27T19:00',
    end_time: '2027-01-27T20:15',
    location: 'Online (Livestream)',
    municipality: 'Estevan',
    province_code: 'SK',
    attendance_mode: 'online',
    virtual_url: 'https://example.org/se-sk-volunteer-webinar',
    category: 'Community',
    event_status: 'scheduled',
    source_name: 'Southeast SK Synthetic Seed',
    source_url: 'https://calendar-prototype.local/seed/se-sk-volunteer-webinar',
  },
];

export function isSampleSeedingEnabled(env = process.env) {
  if (String(env?.NODE_ENV || '').trim().toLowerCase() === 'production') {
    return false;
  }
  const isTruthy = value => ['true', '1', 'yes'].includes(String(value || '').trim().toLowerCase());
  return isTruthy(env?.SEED_SAMPLE_DATA) || isTruthy(env?.AUTO_SEED);
}

export function seedSyntheticEvents({ force = false, env = process.env } = {}) {
  initDb();
  const isProd = String(env?.NODE_ENV || '').trim().toLowerCase() === 'production';
  if (isProd || (!force && !isSampleSeedingEnabled(env))) {
    const reason = isProd ? 'disabled_in_production' : 'seed_sample_data_disabled';
    return { inserted: 0, skipped: 0, total: SYNTHETIC_SEED_EVENTS.length, disabled: true, reason };
  }

  let inserted = 0;
  let skipped = 0;
  const now = new Date().toISOString();

  repository.transaction(() => {
    for (const raw of SYNTHETIC_SEED_EVENTS) {
      const existing = repository.findByExternalUid(raw.external_source_id, raw.external_uid);
      if (existing) {
        skipped++;
        continue;
      }
      const event = validateEvent(raw);
      const id = repository.createEvent(
        event,
        { name: raw.source_name, url: raw.source_url },
        'approved',
        null,
      );
      repository.reviewEvent(id, 'approved', 'Synthetic Southeast SK seed fixture', now);
      inserted++;
    }
  });

  return { inserted, skipped, total: SYNTHETIC_SEED_EVENTS.length, disabled: false };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const force = process.argv.includes('--force');
  const result = seedSyntheticEvents({ force });
  if (result.disabled) {
    console.log(
      result.reason === 'disabled_in_production'
        ? 'Sample seeding skipped: disabled when NODE_ENV=production.'
        : 'Sample seeding skipped: SEED_SAMPLE_DATA is disabled (set SEED_SAMPLE_DATA=true or pass --force to insert sample events).',
    );
  } else {
    console.log(`Seeded Southeast Saskatchewan synthetic events: ${result.inserted} inserted, ${result.skipped} skipped (total ${result.total}).`);
  }
  db.close();
}
