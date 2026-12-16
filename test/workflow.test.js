import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';

const execFileAsync = promisify(execFile);

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const directory = mkdtempSync(join(tmpdir(), 'calendar-test-'));
process.env.DATABASE_PATH = join(directory, 'test.db');
process.env.UPLOAD_DIR = join(directory, 'uploads');
// Exercise an older database before optional contact fields and archived status existed.
const legacy = new DatabaseSync(process.env.DATABASE_PATH);
legacy.exec(`CREATE TABLE events (id INTEGER PRIMARY KEY, title TEXT NOT NULL, description TEXT,
  start_time TEXT NOT NULL, end_time TEXT, location TEXT, category TEXT,
  source_name TEXT NOT NULL, source_url TEXT NOT NULL,
  status TEXT CHECK(status IN ('pending','approved','rejected')) DEFAULT 'pending',
  review_notes TEXT, reviewed_at TEXT, scraped_at TEXT);
  INSERT INTO events (id,title,start_time,source_name,source_url,status) VALUES (1,'Existing event','2020-01-01T10:00','Legacy','https://example.com/old','approved');`);
legacy.close();
const { createApp } = await import('../app.js');
const { db, initDb } = await import('../db.js');
const { ingestEvent } = await import('../services/ingestion.js');
const { getEvent } = await import('../repositories/eventRepository.js');
const INGEST_KEY = 'test-ingest-key-secret';
const app = createApp({
  adminPassword: 'test-password-long',
  sessionSecret: 'test-secret-long-enough-for-session',
  ingestApiKey: INGEST_KEY,
});
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
let cookie = '';
async function request(path, method = 'GET', body, admin = false) {
  return fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(admin ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
}
after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
  rmSync(directory, { recursive: true, force: true });
});
const event = { title: 'Community skate', start_time: '2030-11-12T18:00', category: 'Family', location: 'Arena' };

test('existing database migrates once and preserves its events', () => {
  const row1 = getEvent(1);
  assert.equal(row1.title, 'Existing event');
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
  initDb();
  const migratedRow1 = getEvent(1);
  assert.equal(migratedRow1.status, 'approved');
  assert.equal(migratedRow1.province_code, 'SK');
  assert.equal(migratedRow1.attendance_mode, 'offline');
  assert.equal(migratedRow1.event_status, 'scheduled');
  assert.equal(migratedRow1.timezone, 'America/Regina');
  assert.match(migratedRow1.content_hash, /^[a-f0-9]{64}$/);
  assert.equal(migratedRow1.category_locked, 0);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3);
  const cols = new Set(db.prepare('PRAGMA table_info(events)').all().map(c => c.name));
  for (const col of ['raw_payload_json', 'content_hash', 'classification_source', 'classifier_version', 'category_locked']) {
    assert.ok(cols.has(col), `Expected v3 column ${col}`);
  }
});
test('submission, private review, editing, approval and archive work through HTTP', async () => {
  let response = await request('/api/events', 'POST', event);
  assert.equal(response.status, 201);
  const { id } = await response.json();
  assert.equal((await request('/api/events/' + id)).status, 404);
  assert.equal((await request('/api/events?status=pending')).status, 401);
  assert.equal((await request(`/api/events/${id}/review`, 'POST', { status: 'approved' })).status, 401);
  response = await request('/api/session', 'POST', { password: 'test-password-long' });
  cookie = response.headers.get('set-cookie').split(';')[0];
  assert.equal(response.status, 200);
  assert.equal((await request('/api/events/' + id, 'PUT', { location: 'Updated arena' }, true)).status, 200);
  assert.equal((await request(`/api/events/${id}/review`, 'POST', { status: 'approved', notes: 'Private editorial note' }, true)).status, 200);
  const published = await (await request('/api/events/' + id)).json();
  assert.equal(published.location, 'Updated arena');
  assert.equal(published.review_notes, undefined);
  const filtered = await (await request('/api/events?category=Family&q=Updated')).json();
  assert.deepEqual(filtered.map(row => row.id), [id]);
  assert.deepEqual(await (await request('/api/events?category=Arts&q=Updated')).json(), []);
  assert.deepEqual(await (await request('/api/events?q=%27%20OR%201%3D1--')).json(), []);
  assert.equal((await request('/api/events/99999/review', 'POST', { status: 'approved' }, true)).status, 404);
  response = await request('/api/events/archive-past', 'POST', {}, true);
  assert.equal((await response.json()).archived, 1);
  assert.equal(getEvent(1).status, 'archived');
});
test('server rejects invalid dates, reversed times, unsafe images and malformed inputs', async () => {
  for (const change of [{ title: ' ' }, { title: {} }, { start_time: '2030-02-30T10:00' }, { end_time: '2020-01-01T10:00' }, { photo_url: 'javascript:alert(1)' }, { photo_url: 'data:image/jpeg;base64,YWJj' }]) {
    assert.equal((await request('/api/events', 'POST', { ...event, ...change })).status, 400);
  }
  assert.equal((await request('/api/events?status[x]=pending')).status, 200);
  assert.equal((await request('/api/events/NaN')).status, 400);
  assert.equal((await request('/api/events?q=%27%20OR%201%3D1--')).status, 200);
});
test('image is decoded, stored as a file and served as JPEG', async () => {
  const bytes = await sharp({ create: { width: 600, height: 315, channels: 3, background: 'red' } }).png().toBuffer();
  const response = await request('/api/events', 'POST', { ...event, photo_url: 'data:image/png;base64,' + bytes.toString('base64') });
  assert.equal(response.status, 201);
  const row = getEvent((await response.json()).id);
  assert.match(row.photo_url, /^\/uploads\/[a-f0-9]{64}\.jpg$/);
  assert.equal((await fetch(base + row.photo_url)).headers.get('content-type'), 'image/jpeg');
});
test('repeated imports stay single and changed details await review', async () => {
  const raw = { ...event, source_name: 'Test source', source_url: 'https://example.com/events/skate' };
  assert.equal(ingestEvent(raw), 'added');
  assert.equal(ingestEvent(raw), 'unchanged');
  const row = db.prepare('SELECT * FROM events WHERE source_url = ?').get(raw.source_url);
  db.prepare("UPDATE events SET status = 'approved', title = 'Editor title' WHERE id = ?").run(row.id);
  assert.equal(ingestEvent({ ...raw, start_time: '2030-11-13T18:00' }), 'updated');
  assert.equal(getEvent(row.id).title, 'Editor title');
  assert.equal(getEvent(row.id).start_time, event.start_time);
  assert.equal(db.prepare('SELECT count(*) AS n FROM events WHERE source_url = ?').get(raw.source_url).n, 1);
  const proposal = db.prepare('SELECT * FROM source_events WHERE event_id = ?').get(row.id);
  assert.equal((await request('/api/imports/resolve', 'POST', { ...proposal, accept: true }, true)).status, 200);
  assert.equal(getEvent(row.id).start_time, '2030-11-13T18:00');
  assert.equal(getEvent(row.id).status, 'approved');
  assert.equal((await request('/api/imports/resolve', 'POST', { ...proposal, accept: true }, true)).status, 409);
});
test('cross-origin writes are denied and logout removes access', async () => {
  const response = await fetch(base + '/api/events', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://elsewhere.example' }, body: JSON.stringify(event) });
  assert.equal(response.status, 403);
  assert.equal((await request('/api/session', 'DELETE', {}, true)).status, 200);
  assert.equal((await request('/api/events?status=pending', 'GET', undefined, true)).status, 401);
});

test('10 MB parser accepts a 9 MB request and rejects oversized or malformed JSON consistently', async () => {
  const accepted = await request('/api/events', 'POST', { ...event, padding: 'x'.repeat(9 * 1024 * 1024) });
  assert.equal(accepted.status, 201);
  const oversized = await request('/api/events', 'POST', { ...event, padding: 'x'.repeat(10 * 1024 * 1024) });
  assert.equal(oversized.status, 413);
  assert.deepEqual(Object.keys(await oversized.json()), ['error']);
  const malformed = await fetch(base + '/api/events', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{',
  });
  assert.equal(malformed.status, 400);
  assert.deepEqual(Object.keys(await malformed.json()), ['error']);
});

test('scraper filter retains existing decisions through the service and compatibility entry point', async () => {
  const { keepEvent } = await import('../services/eventService.js');
  const { keepEvent: legacyFilter } = await import('../scraper/filters.js');
  const { classifyCategory, extractEventStatus } = await import('../services/ingestion.js');
  assert.equal(keepEvent, legacyFilter);
  assert.deepEqual(keepEvent({ ...event, source_url: 'https://example.com/event' }), [true, 'ok']);
  assert.deepEqual(keepEvent({ ...event, source_url: 'https://example.com/event', description: 'BUY CHEAP tickets' }), [false, "blocked word 'buy cheap'"]);
  assert.deepEqual(keepEvent({ ...event, source_url: 'https://example.com/event', start_time: '2020-01-01T10:00' }), [false, 'event is in the past']);
  assert.deepEqual(keepEvent({ ...event, source_url: 'https://example.com/event', start_time: '2030-02-30T10:00' }), [false, 'invalid start_time']);
  assert.deepEqual(keepEvent(event), [false, 'missing source_url']);
  assert.equal(classifyCategory({ title: 'Estevan Hockey Tournament', category: 'Other' }), 'Sports');
  assert.deepEqual(extractEventStatus('CANCELLED: Winter Brass Concert'), {
    event_status: 'cancelled',
    title: 'Winter Brass Concert',
  });
});

test('recurrence helper validates and expands RRULE series in America/Regina', async () => {
  const { isValidRRule, expandEventOccurrences } = await import('../services/recurrence.js');
  assert.equal(isValidRRule('FREQ=WEEKLY;BYDAY=TU;COUNT=4'), true);
  assert.equal(isValidRRule('NOT_AN_RRULE'), false);
  const occurrences = expandEventOccurrences(
    {
      id: 99,
      title: 'Weekly Acoustic Jam',
      start_time: '2027-01-12T19:00',
      end_time: '2027-01-12T21:00',
      rrule: 'FREQ=WEEKLY;BYDAY=TU;COUNT=4',
    },
    '2027-01-01T00:00',
    '2027-02-01T23:59',
  );
  assert.equal(occurrences.length, 3);
  assert.equal(occurrences[0].occurrence_start, '2027-01-12T19:00');
  assert.equal(occurrences[0].occurrence_end, '2027-01-12T21:00');
});

test('synthetic Southeast Saskatchewan seed is idempotent and filterable by town', async () => {
  const { seedSyntheticEvents, SYNTHETIC_SEED_EVENTS } = await import('../scripts/seed.js');
  const first = seedSyntheticEvents({ force: true });
  assert.equal(first.inserted, SYNTHETIC_SEED_EVENTS.length);
  assert.equal(first.skipped, 0);
  const second = seedSyntheticEvents({ force: true });
  assert.equal(second.inserted, 0);
  assert.equal(second.skipped, SYNTHETIC_SEED_EVENTS.length);

  const bienfait = await (await request('/api/events?town=Bienfait')).json();
  assert.equal(bienfait.length, 1);
  assert.equal(bienfait[0].municipality, 'Bienfait');
  assert.equal(bienfait[0].province_code, 'SK');

  const allApproved = await (await request('/api/events')).json();
  assert.ok(allApproved.some(e => e.municipality === 'Ocean Man First Nation'));
  assert.ok(allApproved.some(e => e.event_status === 'cancelled'));
  assert.ok(allApproved.some(e => e.attendance_mode === 'online'));
  assert.ok(allApproved.some(e => Boolean(e.rrule)));
});

test('POST /api/ingest requires X-Ingest-Key, records filtered events, and runs python_scraper end-to-end', async () => {
  const unauthorized = await request('/api/ingest', 'POST', { events: [] });
  assert.equal(unauthorized.status, 401);

  const wrongKey = await fetch(base + '/api/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Ingest-Key': 'wrong-key' },
    body: JSON.stringify({ events: [] }),
  });
  assert.equal(wrongKey.status, 401);

  // Default dry-run against tracked template with all sources disabled emits 0 events (no synthetic data leak).
  const { stdout: defaultDryRunOut } = await execFileAsync(
    'python',
    ['-m', 'python_scraper.run', '--sources-config', 'python_scraper/sources/sources.example.json', '--dry-run'],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  assert.deepEqual(JSON.parse(defaultDryRunOut), {
    dry_run: true,
    collected: 0,
    would_keep: 0,
    would_filter: 0,
    events: [],
  });

  const { stdout: dryRunOut } = await execFileAsync(
    'python',
    ['-m', 'python_scraper.run', '--fixture-dir', 'test/fixtures', '--dry-run'],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  const dryRunJson = JSON.parse(dryRunOut);
  assert.equal(dryRunJson.dry_run, true);
  assert.equal(dryRunJson.collected, 8);
  assert.equal(dryRunJson.would_keep, 6);
  assert.equal(dryRunJson.would_filter, 2);

  const { stdout: liveOut } = await execFileAsync(
    'python',
    ['-m', 'python_scraper.run', '--fixture-dir', 'test/fixtures', '--api-url', `${base}/api/ingest`, '--api-key', INGEST_KEY],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  assert.match(liveOut, /created=6/);
  assert.match(liveOut, /filtered=2/);

  const pendingEvents = db.prepare("SELECT * FROM events WHERE external_source_id = 'stage1-fixtures' AND status = 'pending'").all();
  assert.equal(pendingEvents.length, 6);
  const cancelled = pendingEvents.find(row => row.external_uid === 'fixture-weyburn-cancelled-concert-2027');
  assert.equal(cancelled.event_status, 'cancelled');
  assert.equal(cancelled.municipality, 'Weyburn');
  assert.equal(cancelled.title, 'Weyburn Winter Brass Concert');

  const filteredEvents = db.prepare("SELECT * FROM events WHERE external_source_id = 'stage1-fixtures' AND status = 'filtered'").all();
  assert.equal(filteredEvents.length, 2);
  assert.ok(filteredEvents.some(row => row.filter_reason === "blocked word 'buy cheap'"));
  assert.ok(filteredEvents.some(row => row.filter_reason === 'event is in the past'));

  // Re-running Python collector keeps pending items unchanged without duplicating them.
  const { stdout: rerunOut } = await execFileAsync(
    'python',
    ['-m', 'python_scraper.run', '--fixture-dir', 'test/fixtures', '--api-url', `${base}/api/ingest`, '--api-key', INGEST_KEY],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  assert.match(rerunOut, /created=0/);
  assert.match(rerunOut, /unchanged=6/);

  // Dedup fingerprint prevents duplicate ingestion from a different source_url/source_id.
  const dupResponse = await fetch(base + '/api/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Ingest-Key': INGEST_KEY },
    body: JSON.stringify({
      title: 'Estevan Woodlawn Winter Lantern Walk',
      start_time: '2027-02-13T18:30',
      municipality: 'Estevan',
      source_name: 'Alternate Source',
      source_url: 'https://example.org/alternate/lantern-walk',
    }),
  });
  assert.equal(dupResponse.status, 200);
  assert.equal((await dupResponse.json()).duplicate, 1);

  // PoliteFetcher enforces the hard denylist for discoverestevan.com and gwevents.ca.
  const { stdout: denylistCheck } = await execFileAsync(
    'python',
    [
      '-c',
      "from python_scraper.fetcher import PoliteFetcher, BlockedDomainError\nf = PoliteFetcher()\nfor u in ('https://discoverestevan.com/events', 'https://estevan.gwevents.ca/'):\n  try:\n    f.fetch_text(u)\n    raise SystemExit(2)\n  except BlockedDomainError:\n    pass\nprint('blocked-ok')",
    ],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  assert.match(denylistCheck, /blocked-ok/);
});

test('GET /api/events supports from, to, expand=true, and town=Online filtering', async () => {
  const expandedRes = await request('/api/events?expand=true&from=2027-01-01&to=2027-02-01&town=Weyburn');
  assert.equal(expandedRes.status, 200);
  const expanded = await expandedRes.json();
  assert.equal(expanded.length, 3);
  assert.deepEqual(
    expanded.map(e => e.occurrence_start),
    ['2027-01-12T19:00', '2027-01-19T19:00', '2027-01-26T19:00'],
  );
  assert.equal(expanded[0].occurrence_end, '2027-01-12T21:00');
  assert.equal(expanded[0].municipality, 'Weyburn');
  assert.match(expanded[0].recurrence_summary, /week/i);

  const onlineRes = await request('/api/events?town=Online');
  assert.equal(onlineRes.status, 200);
  const onlineEvents = await onlineRes.json();
  assert.ok(onlineEvents.length >= 1);
  assert.ok(onlineEvents.every(e => e.attendance_mode === 'online' || e.attendance_mode === 'mixed'));

  const badFrom = await request('/api/events?from=not-a-date');
  assert.equal(badFrom.status, 400);
  const reversedRange = await request('/api/events?from=2027-02-01&to=2027-01-01');
  assert.equal(reversedRange.status, 400);
});

test('POST /api/events/check-duplicate returns non-destructive matches without leaking private fields', async () => {
  const exactRes = await request('/api/events/check-duplicate', 'POST', {
    title: 'Estevan Prairie Harvest Makers Weekend',
    start_time: '2027-01-15T10:00',
    municipality: 'Estevan',
    location: 'Affinity Place',
  });
  assert.equal(exactRes.status, 200);
  const exactBody = await exactRes.json();
  assert.ok(exactBody.duplicates.length >= 1);
  assert.equal(exactBody.duplicates[0].title, 'Estevan Prairie Harvest Makers Weekend');
  assert.equal(exactBody.duplicates[0].status, 'approved');
  assert.equal(exactBody.duplicates[0].review_notes, undefined);
  assert.equal(exactBody.duplicates[0].filter_reason, undefined);

  const sameDayRes = await request('/api/events/check-duplicate', 'POST', {
    title: 'Estevan Prairie Harvest Makers Weekend',
    start_time: '2027-01-15T14:30',
    municipality: 'Estevan',
    location: 'Different Room',
  });
  assert.equal(sameDayRes.status, 200);
  assert.ok((await sameDayRes.json()).duplicates.length >= 1);

  const uniqueRes = await request('/api/events/check-duplicate', 'POST', {
    title: 'Completely Unique Autumn Potluck',
    start_time: '2027-09-12T17:00',
    municipality: 'Macoun',
  });
  assert.equal(uniqueRes.status, 200);
  assert.deepEqual(await uniqueRes.json(), { duplicates: [] });

  const incompleteRes = await request('/api/events/check-duplicate', 'POST', { title: 'Partial Input' });
  assert.equal(incompleteRes.status, 200);
  assert.deepEqual(await incompleteRes.json(), { duplicates: [] });
});

test('GET /events.ics and GET /events/:id.ics emit valid RFC 5545 feeds with filtering', async () => {
  const fullRes = await fetch(`${base}/events.ics`);
  assert.equal(fullRes.status, 200);
  assert.match(fullRes.headers.get('content-type'), /text\/calendar/i);
  assert.match(fullRes.headers.get('content-disposition'), /inline;\s*filename="southeast-sk-events\.ics"/);
  const fullIcs = await fullRes.text();
  assert.match(fullIcs, /BEGIN:VCALENDAR/);
  assert.match(fullIcs, /VERSION:2\.0/);
  assert.match(fullIcs, /PRODID:-\/\/SE SK Community Calendar\/\/EN/);
  assert.match(fullIcs, /CALSCALE:GREGORIAN/);
  assert.match(fullIcs, /X-WR-TIMEZONE:America\/Regina/);
  assert.match(fullIcs, /STATUS:CANCELLED/);
  assert.match(fullIcs, /RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=8/);

  const weyburnRes = await fetch(`${base}/events.ics?town=Weyburn&category=Arts`);
  assert.equal(weyburnRes.status, 200);
  const weyburnIcs = await weyburnRes.text();
  assert.match(weyburnIcs, /Weyburn Tuesday Acoustic Jam/);
  assert.doesNotMatch(weyburnIcs, /Bienfait Coal Country Farmers Market/);

  const approvedSeries = db.prepare("SELECT id FROM events WHERE external_uid = 'seed-weyburn-tuesday-jam-series'").get();
  const singleRes = await fetch(`${base}/events/${approvedSeries.id}.ics`);
  assert.equal(singleRes.status, 200);
  assert.match(singleRes.headers.get('content-disposition'), new RegExp(`attachment;\\s*filename="event-${approvedSeries.id}\\.ics"`));
  const singleIcs = await singleRes.text();
  assert.equal((singleIcs.match(/BEGIN:VEVENT/g) || []).length, 1);
  assert.match(singleIcs, /RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=8/);

  const pendingRow = db.prepare("SELECT id FROM events WHERE status = 'pending' LIMIT 1").get();
  assert.equal((await fetch(`${base}/events/${pendingRow.id}.ics`)).status, 404);
});

test('GET /event.html injects SSR Schema.org Event JSON-LD and public routes emit zero Set-Cookie', async () => {
  const cancelledRow = db.prepare("SELECT id FROM events WHERE external_uid = 'seed-estevan-cancelled-skate'").get();
  const onlineRow = db.prepare("SELECT id FROM events WHERE external_uid = 'seed-se-sk-digital-webinar'").get();

  const htmlRes = await fetch(`${base}/event.html?id=${cancelledRow.id}`);
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers.get('set-cookie'), null);
  assert.equal(htmlRes.headers.get('cache-control'), 'public, max-age=30, s-maxage=120, stale-while-revalidate=600');
  const html = await htmlRes.text();
  const ldMatch = /<script id="event-jsonld" type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(ldMatch, 'Expected SSR JSON-LD script block on /event.html');
  const cancelledLd = JSON.parse(ldMatch[1]);
  assert.equal(cancelledLd['@context'], 'https://schema.org');
  assert.equal(cancelledLd['@type'], 'Event');
  assert.equal(cancelledLd.eventStatus, 'https://schema.org/EventCancelled');
  assert.equal(cancelledLd.location['@type'], 'Place');
  assert.equal(cancelledLd.location.address.addressRegion, 'SK');

  const onlineHtml = await (await fetch(`${base}/event.html?id=${onlineRow.id}`)).text();
  const onlineLd = JSON.parse(/<script id="event-jsonld" type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(onlineHtml)[1]);
  assert.equal(onlineLd.eventAttendanceMode, 'https://schema.org/OnlineEventAttendanceMode');
  assert.equal(onlineLd.location['@type'], 'VirtualLocation');
  assert.equal(onlineLd.location.url, 'https://example.org/se-sk-volunteer-webinar');

  for (const path of ['/events.ics', `/events/${onlineRow.id}.ics`, '/api/events', `/api/events/${onlineRow.id}`]) {
    const publicRes = await fetch(`${base}${path}`);
    assert.equal(publicRes.status, 200);
    assert.equal(publicRes.headers.get('set-cookie'), null, `Unexpected Set-Cookie on ${path}`);
    assert.equal(
      publicRes.headers.get('cache-control'),
      'public, max-age=30, s-maxage=120, stale-while-revalidate=600',
      `Unexpected Cache-Control on ${path}`,
    );
  }

  const loginRes = await request('/api/session', 'POST', { password: 'test-password-long' });
  assert.equal(loginRes.status, 200);
  const adminCookie = loginRes.headers.get('set-cookie').split(';')[0];
  const pendingRes = await fetch(`${base}/api/events?status=pending`, { headers: { Cookie: adminCookie } });
  assert.equal(pendingRes.status, 200);
  assert.equal(pendingRes.headers.get('cache-control'), 'no-store');
  await fetch(`${base}/api/session`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: '{}',
  });
});

test('python_scraper municipal_feeds loads example config, parses local .ics and JSON-LD feeds, and blocks denied domains', async () => {
  const pythonScript = `
import http.server
import json
from pathlib import Path
import tempfile
import threading

from python_scraper.fetcher import BlockedDomainError, PoliteFetcher
from python_scraper.sources.municipal_feeds import (
    DEFAULT_REGIONAL_SLOTS,
    FeedSource,
    load_feed_sources,
)

# 1. Verify sources.example.json ships disabled by default and regional slots cover core + expanded SE SK communities.
example_sources = load_feed_sources("python_scraper/sources/sources.example.json")
assert example_sources == [], f"Expected empty enabled list, got {example_sources}"
municipalities = {slot["municipality"] for slot in DEFAULT_REGIONAL_SLOTS}
assert {
    "Estevan",
    "Weyburn",
    "Bienfait",
    "Macoun",
    "Ocean Man First Nation",
    "Lampman",
    "Midale",
    "Oxbow",
    "Carnduff",
    "Carlyle",
}.issubset(municipalities)

ics_body = Path("test/fixtures/sample_events.ics").read_bytes()
html_body = Path("test/fixtures/sample_events.html").read_bytes()

class FeedHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/robots.txt":
            payload = b"User-agent: *\\nAllow: /\\n"
            ctype = "text/plain; charset=utf-8"
        elif self.path == "/estevan.ics":
            payload = ics_body
            ctype = "text/calendar; charset=utf-8"
        elif self.path == "/weyburn.html":
            payload = html_body
            ctype = "text/html; charset=utf-8"
        else:
            self.send_response(404)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, format, *args):
        return

server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FeedHandler)
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()

try:
    port = server.server_address[1]
    with tempfile.TemporaryDirectory() as tmpdir:
        cfg_path = Path(tmpdir) / "sources.json"
        cfg_path.write_text(
            json.dumps({
                "sources": [
                    {
                        "source_id": "disabled-feed",
                        "name": "Disabled Municipal Feed",
                        "municipality": "Macoun",
                        "feed_type": "ics",
                        "feed_url": f"http://127.0.0.1:{port}/estevan.ics",
                        "enabled": False,
                    },
                    {
                        "source_id": "local-estevan-ics",
                        "name": "Local Estevan iCalendar Test Feed",
                        "municipality": "Estevan",
                        "license_type": "open_municipal_feed",
                        "feed_type": "ics",
                        "feed_url": f"http://127.0.0.1:{port}/estevan.ics",
                        "enabled": True,
                    },
                    {
                        "source_id": "local-weyburn-jsonld",
                        "name": "Local Weyburn JSON-LD Test Feed",
                        "municipality": "Weyburn",
                        "license_type": "open_municipal_feed",
                        "feed_type": "jsonld",
                        "feed_url": f"http://127.0.0.1:{port}/weyburn.html",
                        "enabled": True,
                    },
                ]
            }),
            encoding="utf-8",
        )

        enabled_sources = load_feed_sources(str(cfg_path))
        assert [s.SOURCE_ID for s in enabled_sources] == [
            "local-estevan-ics",
            "local-weyburn-jsonld",
        ]

        fetcher = PoliteFetcher(min_delay_seconds=0)
        ics_events = enabled_sources[0].collect(fetcher)
        jsonld_events = enabled_sources[1].collect(fetcher)

        assert len(ics_events) == 3
        assert any(e.get("rrule") == "FREQ=WEEKLY;BYDAY=WE;COUNT=6" for e in ics_events)

        assert len(jsonld_events) == 5
        online_items = [e for e in jsonld_events if e.get("attendance_mode") == "online"]
        assert len(online_items) == 1
        assert online_items[0].get("virtual_url") == "https://example.org/se-sk/grant-webinar-join"
        assert online_items[0].get("municipality") == "Weyburn"

        blocked_urls = [
            "https://discoverestevan.com/events",
            "https://estevan.gwevents.ca/",
            "https://gwevents.ca/events.ics",
        ]
        blocked_count = 0
        for bad_url in blocked_urls:
            bad_source = FeedSource(
                name="Blocked Policy Target",
                source_id="blocked-policy",
                municipality="Estevan",
                feed_url=bad_url,
                enabled=True,
            )
            try:
                bad_source.collect(fetcher)
                raise AssertionError(f"Expected BlockedDomainError for {bad_url}")
            except BlockedDomainError:
                blocked_count += 1

        print(json.dumps({
            "ics_count": len(ics_events),
            "jsonld_count": len(jsonld_events),
            "blocked_count": blocked_count,
        }))
finally:
    server.shutdown()
    server.server_close()
`;

  const { stdout } = await execFileAsync('python', ['-c', pythonScript], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  const summary = JSON.parse(stdout);
  assert.equal(summary.ics_count, 3);
  assert.equal(summary.jsonld_count, 5);
  assert.equal(summary.blocked_count, 3);
});

test('POST /api/admin/scrape requires auth, reports empty config, and runs active feeds end-to-end', async () => {
  // Anonymous /api/session stays cookie-free and returns authenticated: false.
  const anonSession = await fetch(`${base}/api/session`);
  assert.equal(anonSession.status, 200);
  assert.equal(anonSession.headers.get('set-cookie'), null);
  assert.deepEqual(await anonSession.json(), { authenticated: false });

  // Unauthenticated scrape requests are rejected with 401.
  const unauthScrape = await request('/api/admin/scrape', 'POST', {});
  assert.equal(unauthScrape.status, 401);

  const loginRes = await request('/api/session', 'POST', { password: 'test-password-long' });
  assert.equal(loginRes.status, 200);
  const adminCookie = loginRes.headers.get('set-cookie').split(';')[0];

  const prevSourcesConfig = process.env.SCRAPER_SOURCES_CONFIG;
  process.env.SCRAPER_SOURCES_CONFIG = join(repoRoot, 'python_scraper', 'sources', 'sources.example.json');

  let localFeedServer;
  try {
    // 1. Default run with no active sources returns structured 0-feed message and logs to scrape_runs.
    const emptyScrapeRes = await fetch(`${base}/api/admin/scrape`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: '{}',
    });
    assert.equal(emptyScrapeRes.status, 200);
    assert.equal(emptyScrapeRes.headers.get('cache-control'), 'no-store');
    const emptyBody = await emptyScrapeRes.json();
    assert.equal(emptyBody.ok, true);
    assert.equal(emptyBody.activeFeeds, 0);
    assert.equal(emptyBody.fetched, 0);
    assert.equal(emptyBody.accepted, 0);
    assert.equal(emptyBody.duplicates, 0);
    assert.equal(emptyBody.filtered, 0);
    assert.equal(
      emptyBody.message,
      'Collector ran: 0 active feeds configured (enable feeds in python_scraper/sources/sources.json or SCRAPER_SOURCES_CONFIG).',
    );

    const importsAfterEmpty = await (await fetch(`${base}/api/imports`, {
      headers: { Cookie: adminCookie },
    })).json();
    assert.ok(importsAfterEmpty.runs.some(r => r.source_name === 'Python Collector'));

    // 2. Configured local .ics feed ingests new events into pending moderation queue.
    const feedIcs = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//SE SK Test Feed//EN',
      'BEGIN:VEVENT',
      'UID:admin-scrape-estevan-2027',
      'DTSTART:20270515T180000',
      'DTEND:20270515T200000',
      'SUMMARY:Estevan Civic Makers Evening',
      'DESCRIPTION:Community workshop at Affinity Place.',
      'LOCATION:Affinity Place, Estevan, SK',
      'CATEGORIES:Community',
      'URL:https://example.org/se-sk/makers-evening',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:admin-scrape-macoun-2027',
      'DTSTART:20270520T140000',
      'DTEND:20270520T160000',
      'SUMMARY:Macoun Heritage Tea Afternoon',
      'DESCRIPTION:Neighborhood gathering at the hall.',
      'LOCATION:Macoun Memorial Hall, Macoun, SK',
      'CATEGORIES:Community',
      'URL:https://example.org/se-sk/macoun-tea',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    localFeedServer = createServer((req, res) => {
      if (req.url === '/robots.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('User-agent: *\nAllow: /\n');
        return;
      }
      if (req.url === '/civic.ics') {
        res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8' });
        res.end(feedIcs);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise(resolve => localFeedServer.listen(0, '127.0.0.1', resolve));
    const feedPort = localFeedServer.address().port;

    const configPath = join(directory, 'test-sources.json');
    writeFileSync(configPath, JSON.stringify({
      sources: [
        {
          source_id: 'disabled-feed-entry',
          name: 'Disabled Entry',
          municipality: 'Bienfait',
          feed_type: 'ics',
          feed_url: `http://127.0.0.1:${feedPort}/civic.ics`,
          enabled: false,
        },
        {
          source_id: 'enabled-civic-feed',
          name: 'Estevan & Area Civic Test Feed',
          municipality: 'Estevan',
          license_type: 'open_municipal_feed',
          feed_type: 'ics',
          feed_url: `http://127.0.0.1:${feedPort}/civic.ics`,
          enabled: true,
        },
      ],
    }));

    process.env.SCRAPER_SOURCES_CONFIG = configPath;
    const activeScrapeRes = await fetch(`${base}/api/admin/scrape`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: '{}',
    });
    assert.equal(activeScrapeRes.status, 200);
    const activeBody = await activeScrapeRes.json();
    assert.equal(activeBody.ok, true);
    assert.equal(activeBody.activeFeeds, 1);
    assert.equal(activeBody.disabledCount, 1);
    assert.equal(activeBody.fetched, 2);
    assert.equal(activeBody.accepted, 2);
    assert.equal(activeBody.duplicates, 0);
    assert.equal(activeBody.filtered, 0);
    assert.equal(activeBody.sources.length, 1);
    assert.equal(activeBody.sources[0].municipality, 'Estevan');
    assert.equal(activeBody.sources[0].fetched, 2);

    const pendingAfterScrape = db
      .prepare("SELECT external_uid, status FROM events WHERE external_source_id = 'enabled-civic-feed'")
      .all();
    assert.equal(pendingAfterScrape.length, 2);
    assert.ok(pendingAfterScrape.every(row => row.status === 'pending'));
  } finally {
    if (localFeedServer) {
      await new Promise(resolve => localFeedServer.close(resolve));
    }
    if (prevSourcesConfig === undefined) {
      delete process.env.SCRAPER_SOURCES_CONFIG;
    } else {
      process.env.SCRAPER_SOURCES_CONFIG = prevSourcesConfig;
    }
    await fetch(`${base}/api/session`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: '{}',
    });
  }
});

test('admin counts, bulk review, undo restore, and SQLite DB backup endpoint work securely', async () => {
  assert.equal((await request('/api/admin/counts')).status, 401);
  assert.equal((await request('/api/events/bulk-review', 'POST', { ids: [1], status: 'approved' })).status, 401);
  assert.equal((await request('/api/admin/backup')).status, 401);

  const loginRes = await request('/api/session', 'POST', { password: 'test-password-long' });
  assert.equal(loginRes.status, 200);
  const adminCookie = loginRes.headers.get('set-cookie').split(';')[0];

  try {
    const countsBefore = await (await fetch(`${base}/api/admin/counts`, {
      headers: { Cookie: adminCookie },
    })).json();
    const dbPending = db.prepare("SELECT id, status, review_notes FROM events WHERE status = 'pending' ORDER BY id LIMIT 2").all();
    assert.equal(dbPending.length, 2);
    assert.equal(
      countsBefore.pending,
      db.prepare("SELECT COUNT(*) AS n FROM events WHERE status = 'pending'").get().n,
    );
    assert.equal(
      countsBefore.filtered,
      db.prepare("SELECT COUNT(*) AS n FROM events WHERE status = 'filtered'").get().n,
    );

    // Bulk approve 2 pending items and check live counts + previous snapshot.
    const bulkRes = await fetch(`${base}/api/events/bulk-review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ ids: dbPending.map(r => r.id), status: 'approved' }),
    });
    assert.equal(bulkRes.status, 200);
    const bulkBody = await bulkRes.json();
    assert.equal(bulkBody.updated, 2);
    assert.equal(bulkBody.previous.length, 2);

    const countsAfterBulk = await (await fetch(`${base}/api/admin/counts`, {
      headers: { Cookie: adminCookie },
    })).json();
    assert.equal(countsAfterBulk.pending, countsBefore.pending - 2);
    assert.equal(countsAfterBulk.approved, countsBefore.approved + 2);

    // Undo via bulk-review items payload restores exact prior counts.
    const undoRes = await fetch(`${base}/api/events/bulk-review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ items: bulkBody.previous }),
    });
    assert.equal(undoRes.status, 200);
    const countsAfterUndo = await (await fetch(`${base}/api/admin/counts`, {
      headers: { Cookie: adminCookie },
    })).json();
    assert.deepEqual(countsAfterUndo, countsBefore);

    // Verify authenticated SQLite backup download streams a valid SQLite 3 database snapshot.
    const backupRes = await fetch(`${base}/api/admin/backup`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(backupRes.status, 200);
    assert.match(backupRes.headers.get('content-type'), /application\/vnd\.sqlite3/i);
    assert.match(backupRes.headers.get('content-disposition'), /attachment;\s*filename="calendar-backup-\d{4}-\d{2}-\d{2}\.db"/);
    assert.equal(backupRes.headers.get('cache-control'), 'no-store');
    const backupBuf = Buffer.from(await backupRes.arrayBuffer());
    assert.equal(backupBuf.subarray(0, 16).toString('utf8'), 'SQLite format 3\0');
  } finally {
    await fetch(`${base}/api/session`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: '{}',
    });
  }
});

test('python_scraper supports tribe_json, auto discovery, SE SK municipality normalization, and DENIED_DOMAINS', async () => {
  const { normalizeMunicipality, KNOWN_MUNICIPALITIES } = await import('../services/validation.js');
  for (const town of ['RM of Estevan', 'Lampman', 'Midale', 'Oxbow', 'Carnduff', 'Carlyle', 'Stoughton', 'Torquay', 'Benson', 'Alameda']) {
    assert.ok(KNOWN_MUNICIPALITIES.includes(town), `Expected ${town} in KNOWN_MUNICIPALITIES`);
    assert.equal(normalizeMunicipality(null, `${town} Arena`, `${town}, SK`), town);
  }
  assert.equal(normalizeMunicipality('Rural Municipality of Estevan No. 5', 'Office', 'Estevan, SK'), 'RM of Estevan');

  const pythonScript = `
import http.server
import json
import threading

from python_scraper.fetcher import BlockedDomainError, PoliteFetcher
from python_scraper.normalizer import normalize_event
from python_scraper.parsers import parse_tribe_json_events
from python_scraper.sources.municipal_feeds import FeedSource

# 1. WordPress The Events Calendar REST JSON parsing + HTML entity cleanup + Saskatchewan -> SK
tribe_payload = json.dumps({
    "events": [
        {
            "id": 3158,
            "global_id": "estevanartscouncil.org?id=3158",
            "title": "Pottery &amp; Clay Night",
            "description": "<p>Hand-built mug workshop with <strong>local</strong> clay.</p>",
            "start_date": "2027-06-10 18:00:00",
            "end_date": "2027-06-10 21:00:00",
            "timezone": "America/Regina",
            "url": "https://example.org/tribe/pottery",
            "venue": {
                "venue": "Estevan Arts Council Art Room",
                "address": "701 Souris Ave",
                "city": "Estevan",
                "province": "Saskatchewan",
                "zip": "S4A 0X1",
            },
            "categories": [{"name": "Arts"}],
            "image": {"url": "https://example.org/images/pottery.jpg"},
        },
        {
            "id": 9001,
            "global_id": "lampman.example?id=9001",
            "title": "Lampman Summer Picnic",
            "description": "Community gathering in Lampman.",
            "start_date": "2027-07-04 12:00:00",
            "url": "https://example.org/tribe/lampman-picnic",
            "venue": [],
            "categories": [{"name": "Community"}],
        },
    ]
})

tribe_parsed = parse_tribe_json_events(tribe_payload, "https://example.org/wp-json/tribe/events/v1/events")
assert len(tribe_parsed) == 2
norm_pottery = normalize_event(tribe_parsed[0], source_name="Estevan Arts Council")
assert norm_pottery["title"] == "Pottery & Clay Night"
assert norm_pottery["description"] == "Hand-built mug workshop with local clay."
assert norm_pottery["start_time"] == "2027-06-10T18:00"
assert norm_pottery["province_code"] == "SK"
assert norm_pottery["municipality"] == "Estevan"
assert norm_pottery["photo_url"] == "https://example.org/images/pottery.jpg"

# Expanded SE SK municipality inference across all towns + RM of Estevan precedence
expected_towns = [
    ("Lampman Rec Hall, Lampman, SK", "Lampman"),
    ("Midale Civic Centre, Midale, SK", "Midale"),
    ("Oxbow Memorial Hall, Oxbow, SK", "Oxbow"),
    ("Carnduff Rink, Carnduff, SK", "Carnduff"),
    ("Carlyle Sports Arena, Carlyle, SK", "Carlyle"),
    ("Stoughton Hall, Stoughton, SK", "Stoughton"),
    ("Torquay Rink, Torquay, SK", "Torquay"),
    ("Benson Town Hall, Benson, SK", "Benson"),
    ("Alameda Fairgrounds, Alameda, SK", "Alameda"),
    ("Rural Municipality of Estevan No. 5 Shop", "RM of Estevan"),
]
muni_verified = []
for loc_text, expected in expected_towns:
    ev = normalize_event(
        {"title": "Town Meeting", "start_time": "2027-08-01T18:00", "location": loc_text, "source_url": "https://example.org/m"},
        source_name="Municipal Check",
    )
    assert ev["municipality"] == expected, f"Expected {expected}, got {ev['municipality']} for {loc_text}"
    muni_verified.append(ev["municipality"])

# 2. Auto-discovery HTML page linking <link rel="alternate" type="text/calendar">, <a href=".ics">, and nested ItemList JSON-LD
html_auto = """<!DOCTYPE html>
<html><head>
  <link rel="alternate" type="text/calendar" href="/calendar/oxbow.ics" />
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@graph": [{
      "@type": "ItemList",
      "itemListElement": [{
        "@type": "ListItem",
        "item": {
          "@type": "Event",
          "identifier": "auto-carlyle-2027",
          "name": "Carlyle Heritage Concert",
          "startDate": "2027-08-14T19:00:00-06:00",
          "location": {"@type": "Place", "name": "Carlyle Civic Centre", "address": {"@type": "PostalAddress", "addressLocality": "Carlyle", "addressRegion": "SK"}}
        }
      }]
    }]
  }
  </script>
</head><body>
  <a href="/calendar/oxbow.ics">Subscribe .ics</a>
</body></html>"""

ics_auto = """BEGIN:VCALENDAR\\r\\nVERSION:2.0\\r\\nBEGIN:VEVENT\\r\\nUID:auto-oxbow-2027\\r\\nDTSTART:20270815T100000\\r\\nSUMMARY:Oxbow Pancake Breakfast\\r\\nLOCATION:Oxbow Community Hall, Oxbow, SK\\r\\nURL:https://example.org/oxbow\\r\\nEND:VEVENT\\r\\nEND:VCALENDAR\\r\\n"""

html_blocked_link = """<!DOCTYPE html><html><head><link rel="alternate" type="text/calendar" href="https://discoverestevan.com/events/feed.ics" /></head><body></body></html>"""

class AutoHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/robots.txt":
            body, ctype = b"User-agent: *\\nAllow: /\\n", "text/plain"
        elif self.path == "/events/":
            body, ctype = html_auto.encode("utf-8"), "text/html"
        elif self.path == "/calendar/oxbow.ics":
            body, ctype = ics_auto.encode("utf-8"), "text/calendar"
        elif self.path == "/blocked-link":
            body, ctype = html_blocked_link.encode("utf-8"), "text/html"
        else:
            self.send_response(404); self.end_headers(); return
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *args):
        return

srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), AutoHandler)
t = threading.Thread(target=srv.serve_forever, daemon=True)
t.start()
try:
    port = srv.server_address[1]
    fetcher = PoliteFetcher(min_delay_seconds=0)
    auto_src = FeedSource(
        name="Auto Test Town",
        source_id="auto-test",
        municipality="",
        feed_url=f"http://127.0.0.1:{port}/events/",
        format="auto",
        enabled=True,
    )
    auto_events = auto_src.collect(fetcher)
    titles = [e["title"] for e in auto_events]
    assert "Carlyle Heritage Concert" in titles
    assert "Oxbow Pancake Breakfast" in titles

    # Auto-discovery refuses to follow discovered links pointing to DENIED_DOMAINS
    blocked_src = FeedSource(
        name="Blocked Link Page",
        source_id="blocked-link",
        municipality="Estevan",
        feed_url=f"http://127.0.0.1:{port}/blocked-link",
        format="auto",
        enabled=True,
    )
    blocked_ok = False
    try:
        blocked_src.collect(fetcher)
    except BlockedDomainError:
        blocked_ok = True
    assert blocked_ok, "Expected BlockedDomainError when auto-discovery finds discoverestevan.com"

    print(json.dumps({"tribe_count": len(tribe_parsed), "auto_titles": titles, "muni_count": len(muni_verified), "blocked_ok": blocked_ok}))
finally:
    srv.shutdown()
    srv.server_close()
`;

  const { stdout } = await execFileAsync('python', ['-c', pythonScript], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.tribe_count, 2);
  assert.equal(parsed.muni_count, 10);
  assert.equal(parsed.blocked_ok, true);
  assert.ok(parsed.auto_titles.includes('Carlyle Heritage Concert'));
  assert.ok(parsed.auto_titles.includes('Oxbow Pancake Breakfast'));
});

test('Community category classification avoids substring false positives and normalizes civic/market/festival feeds', async () => {
  const { classifyCategory, validateEvent } = await import('../services/validation.js');

  // Substring false-positive protection ("starts" != "arts", "brunch" != "run")
  assert.equal(
    classifyCategory({
      title: 'Town Council Meeting',
      description: 'Public meeting starts at 7 PM with budget discussion.',
      location: 'Estevan City Hall',
    }),
    'Community',
  );
  assert.equal(
    classifyCategory({
      title: 'Charity Pancake Brunch Fundraiser',
      description: 'Supports local community programs.',
      location: 'Legion Hall',
    }),
    'Community',
  );

  for (const title of [
    'Weyburn Farmers Market',
    'Canada Day Parade',
    'Bienfait Summer Festival',
    'RM of Estevan Public Hearing',
  ]) {
    assert.equal(classifyCategory({ title, description: '', location: '' }), 'Community');
  }

  // validateEvent infers Community when omitted, normalizes Municipal alias, maps Other -> Community, and rejects invalid labels
  assert.equal(
    validateEvent({ title: 'Weyburn Farmers Market', start_time: '2027-06-10T10:00' }).category,
    'Community',
  );
  assert.equal(
    validateEvent({ title: 'Budget Notice', start_time: '2027-06-10T10:00', category: 'Municipal' }).category,
    'Community',
  );
  assert.equal(
    validateEvent({ title: 'Special Announcement', start_time: '2027-06-10T10:00', category: 'Other' }).category,
    'Community',
  );
  assert.throws(
    () => validateEvent({ title: 'Bad Category', start_time: '2027-06-10T10:00', category: 'NotARealCategory' }),
    { status: 400 },
  );

  const pythonScript = `
import json
from python_scraper.filters import classify_category
from python_scraper.normalizer import normalize_event
from python_scraper.parsers import parse_ics_events, parse_tribe_json_events

assert classify_category({
    "title": "Town Council Meeting",
    "description": "Public meeting starts at 7 PM.",
    "location": "City Hall",
}) == "Community"
assert classify_category({
    "title": "Charity Pancake Brunch Fundraiser",
    "description": "Supports the food bank.",
    "location": "Legion",
}) == "Community"
for title in (
    "Weyburn Farmers Market",
    "Canada Day Parade",
    "Bienfait Summer Festival",
    "RM of Estevan Public Hearing",
):
    assert classify_category({"title": title}) == "Community"

tribe_payload = json.dumps({
    "events": [{
        "id": 777,
        "title": "Downtown Market & Gathering",
        "description": "Saturday event starting downtown.",
        "start_date": "2027-07-10 09:00:00",
        "url": "https://example.org/tribe/777",
        "categories": [{"name": "Uncategorized"}, {"name": "Public Notices"}],
    }]
})
tribe_events = parse_tribe_json_events(tribe_payload, "https://example.org/wp-json/tribe/events/v1/events")
norm_tribe = normalize_event(tribe_events[0], source_name="Town of Carnduff Events")
assert norm_tribe["category"] == "Community"

ics_payload = "\\r\\n".join([
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:ics-cat-2027",
    "DTSTART:20270801T140000",
    "SUMMARY:Summer Transfer Station Notice",
    "CATEGORIES:General,Municipal",
    "URL:https://example.org/oxbow/notice",
    "END:VEVENT",
    "END:VCALENDAR",
])
ics_events = parse_ics_events(ics_payload, "https://oxbow.prairie.town/events.ics")
norm_ics = normalize_event(ics_events[0], source_name="Town of Oxbow Events")
assert norm_ics["category"] == "Community"

# Municipal source fallback vs explicit Sports title
norm_office = normalize_event(
    {"title": "Town Office Holiday Hours", "start_time": "2027-12-24T09:00", "source_url": "https://oxbow.prairie.town/events"},
    source_name="Town of Oxbow Events",
)
assert norm_office["category"] == "Community"

norm_hockey = normalize_event(
    {"title": "Minor Hockey Tournament", "start_time": "2027-11-15T10:00", "source_url": "https://oxbow.prairie.town/events"},
    source_name="Town of Oxbow Events",
)
assert norm_hockey["category"] == "Sports"

print("classification-ok")
`;

  const { stdout } = await execFileAsync('python', ['-c', pythonScript], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.match(stdout, /classification-ok/);
});

test('Sports vs Community classification and non-localhost calendar export URLs work accurately', async () => {
  const { classifyCategory } = await import('../services/validation.js');
  const { buildSingleEventIcs, isLocalUrl, resolveExportEventUrl } = await import('../services/ical.js');

  // Sports events must classify as Sports even when an external feed supplies a generic tag like "Events" or "Community Events"
  for (const raw of [
    {
      title: 'Weyburn Red Wings VS. Humboldt Broncos',
      description: 'SJHL regular season home game at Crescent Point Place.',
      location: 'Crescent Point Place, Weyburn, SK',
      category: 'Events',
      source_name: 'Weyburn Tourism Events',
    },
    {
      title: 'Estevan Bruins vs. Melville Millionaires',
      description: 'Friday night hockey matchup.',
      location: 'Affinity Place',
      category: 'Community Events',
    },
    {
      title: 'Minor Hockey Tournament',
      category: 'Events',
    },
    {
      title: 'Weyburn Curling Bonspiel',
      category: 'General',
    },
  ]) {
    assert.equal(classifyCategory(raw), 'Sports', `Expected Sports for ${raw.title}`);
  }

  // Genuine community/tourism & arts events map cleanly without leaving Community empty
  assert.equal(
    classifyCategory({
      title: 'Downtown Sidewalk Days',
      description: 'Local street fair and summer celebration.',
      category: 'Events',
      source_name: 'Weyburn Tourism Events',
    }),
    'Community',
  );
  assert.equal(
    classifyCategory({
      title: 'Bath Teas Workshop',
      description: 'Creative botanical studio workshop.',
      category: 'Arts',
      source_name: 'Estevan Arts Council Events',
    }),
    'Arts',
  );

  // Python side parity check
  const pythonScript = `
import json
from python_scraper.filters import classify_category
from python_scraper.normalizer import normalize_event
from python_scraper.parsers import parse_tribe_json_events

for title, cat in (
    ("Weyburn Red Wings VS. Humboldt Broncos", "Events"),
    ("Estevan Bruins vs. Melville Millionaires", "Community Events"),
    ("Minor Hockey Tournament", "Events"),
    ("Weyburn Curling Bonspiel", "General"),
):
    assert classify_category({
        "title": title,
        "category": cat,
        "source_name": "Weyburn Tourism Events",
    }) == "Sports", f"Expected Sports for {title}"

tribe_sports = json.dumps({
    "events": [{
        "id": 505,
        "title": "Weyburn Red Wings VS. Humboldt Broncos",
        "description": "<p>SJHL matchup at Crescent Point Place.</p>",
        "start_date": "2027-01-22 19:00:00",
        "url": "https://weyburntourism.com/event/red-wings-vs-broncos",
        "categories": [{"name": "Events"}],
    }]
})
parsed_sports = parse_tribe_json_events(tribe_sports, "https://weyburntourism.com/wp-json/tribe/events/v1/events")
norm_sports = normalize_event(parsed_sports[0], source_name="Weyburn Tourism Events")
assert norm_sports["category"] == "Sports"

sidewalk = normalize_event(
    {
        "title": "Downtown Sidewalk Days",
        "description": "Community street fair and festival.",
        "start_time": "2027-07-18T10:00",
        "category": "Events",
        "source_url": "https://weyburntourism.com/event/sidewalk-days",
    },
    source_name="Weyburn Tourism Events",
)
assert sidewalk["category"] == "Community"
print("sports-community-parity-ok")
`;

  const { stdout } = await execFileAsync('python', ['-c', pythonScript], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.match(stdout, /sports-community-parity-ok/);

  // Export URL hygiene: never leak localhost or 127.0.0.1 in .ics URLs or SSR meta tags
  assert.equal(isLocalUrl('http://localhost:3000/event.html?id=1'), true);
  assert.equal(isLocalUrl('http://127.0.0.1:3000/event.html?id=1'), true);
  assert.equal(isLocalUrl('https://weyburntourism.com/event/red-wings'), false);

  assert.equal(
    resolveExportEventUrl({ id: 5, source_url: 'https://weyburntourism.com/event/red-wings' }, 'http://localhost:3000'),
    'https://weyburntourism.com/event/red-wings',
  );
  assert.equal(
    resolveExportEventUrl({ id: 5, source_url: 'manual-uuid-123' }, 'http://localhost:3000'),
    '',
  );
  assert.equal(
    resolveExportEventUrl({ id: 5, source_url: 'manual-uuid-123' }, 'https://seskcalendar.example'),
    'https://seskcalendar.example/event.html?id=5',
  );

  // Manual approved event from local seed: .ics requested from 127.0.0.1 omits URL: completely
  const manualRow = db.prepare("SELECT * FROM events WHERE source_url LIKE 'https://calendar-prototype.local/%' OR source_url LIKE 'manual-%' LIMIT 1").get();
  if (manualRow) {
    const manualIcsNoHost = buildSingleEventIcs({ ...manualRow, source_url: 'manual-local-1' }, { baseUrl: '' });
    assert.doesNotMatch(manualIcsNoHost, /localhost|127\.0\.0\.1/);
    assert.doesNotMatch(manualIcsNoHost, /^URL:/m);
  }

  // External approved event requested from 127.0.0.1 emits external source_url in URL:, never 127.0.0.1
  const externalRow = db.prepare("SELECT id, source_url FROM events WHERE external_uid = 'seed-se-sk-digital-webinar'").get();
  assert.ok(externalRow);
  const externalIcsRes = await fetch(`${base}/events/${externalRow.id}.ics`);
  assert.equal(externalIcsRes.status, 200);
  const externalIcsBody = await externalIcsRes.text();
  assert.doesNotMatch(externalIcsBody, /127\.0\.0\.1|localhost/);
  assert.match(externalIcsBody, new RegExp(`URL:${externalRow.source_url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

  // When PUBLIC_BASE_URL is set to a deployed domain, /event.html injects meta[name="public-base-url"] and .ics falls back to it when no external URL exists
  const prevPublicBase = process.env.PUBLIC_BASE_URL;
  process.env.PUBLIC_BASE_URL = 'https://seskcalendar.example';
  try {
    const deployedHtml = await (await fetch(`${base}/event.html?id=${externalRow.id}`)).text();
    assert.match(deployedHtml, /<meta name="public-base-url" content="https:\/\/seskcalendar\.example">/);
    const deployedIcs = buildSingleEventIcs(
      { id: externalRow.id, title: 'Local Submission', start_time: '2027-03-01T18:00', source_url: 'manual-local-99' },
      { baseUrl: process.env.PUBLIC_BASE_URL },
    );
    assert.match(deployedIcs, /URL:https:\/\/seskcalendar\.example\/event\.html\?id=/);
  } finally {
    if (prevPublicBase === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = prevPublicBase;
  }
});

test('title-first Community/Sports classification and reclassifyDatabaseCategories eliminate Other rows', async () => {
  const { classifyCategory } = await import('../services/validation.js');
  const { reclassifyDatabaseCategories } = await import('../services/categoryBackfill.js');

  assert.equal(
    classifyCategory({
      title: 'Weyburn Red Wings VS. Warman Wolverines',
      description: 'Regular Season Game | Click here to purchase tickets',
      location: 'Whitecap Resources Centre',
      source_name: 'Weyburn Tourism Events',
    }),
    'Sports',
  );
  for (const communityCase of [
    { title: 'Parade of Lights', description: '', location: 'Downtown Weyburn', source_name: 'Weyburn Tourism Events' },
    {
      title: 'River Park Sparkles',
      description: 'Enjoy the sparkling campground by driving through River Park.',
      location: 'River Park Campground',
      source_name: 'Weyburn Tourism Events',
    },
    { title: 'Weyburn Artisan Farmer’s Market', description: '', location: '', source_name: 'Weyburn Tourism Events' },
    {
      title: 'Market on the Farm – Winter Markets',
      description: 'Food | Gifts | Music | $2 admission',
      location: 'Weyburn Legion',
      source_name: 'Weyburn Tourism Events',
    },
    {
      title: 'CPKC Holiday Train',
      description: 'Festive lights, live music, and support local food banks.',
      location: '512 Railway Avenue',
      source_name: 'Weyburn Tourism Events',
    },
  ]) {
    assert.equal(classifyCategory(communityCase), 'Community', `Expected Community for ${communityCase.title}`);
  }

  // Insert legacy "Other" collector rows into isolated DB and verify reclassifyDatabaseCategories fixes them in-place
  const insertStmt = db.prepare(`INSERT INTO events (
    title, description, start_time, location, municipality, category, source_name, source_url, status
  ) VALUES (?, ?, '2027-12-10T19:00', ?, 'Weyburn', 'Other', 'Weyburn Tourism Events', ?, 'approved')`);
  const rSports = insertStmt.run(
    'Weyburn Red Wings VS. Warman Wolverines',
    'Regular Season Game | Click here to purchase tickets',
    'Whitecap Resources Centre',
    'https://weyburntourism.com/event/backfill-wings-1',
  );
  const rParade = insertStmt.run(
    'Parade of Lights',
    null,
    'Downtown Weyburn',
    'https://weyburntourism.com/event/backfill-parade-1',
  );
  const rSparkles = insertStmt.run(
    'River Park Sparkles',
    'Open to the public through January 3.',
    'River Park Campground',
    'https://weyburntourism.com/event/backfill-sparkles-1',
  );

  const summary = reclassifyDatabaseCategories(db);
  assert.ok(summary.updated >= 3);
  assert.equal(summary.afterCounts.Other || 0, 0);
  assert.equal(db.prepare('SELECT category FROM events WHERE id = ?').get(Number(rSports.lastInsertRowid)).category, 'Sports');
  assert.equal(db.prepare('SELECT category FROM events WHERE id = ?').get(Number(rParade.lastInsertRowid)).category, 'Community');
  assert.equal(db.prepare('SELECT category FROM events WHERE id = ?').get(Number(rSparkles.lastInsertRowid)).category, 'Community');

  // Re-running backfill is a clean no-op
  const second = reclassifyDatabaseCategories(db);
  assert.equal(second.updated, 0);
});

test('Phase 1: idempotent v2->v3 migration, raw_payload_json capture, and deterministic content_hash upsert', async () => {
  const { computeContentHash, CLASSIFIER_VERSION } = await import('../services/validation.js');

  // 1. Verify v2 -> v3 migration runs idempotently on an existing v2 DB
  const v2DbPath = join(directory, 'v2-upgrade.db');
  const legacyV2 = new DatabaseSync(v2DbPath);
  legacyV2.exec(`CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    description TEXT,
    start_time TEXT NOT NULL,
    end_time TEXT,
    location TEXT,
    address TEXT,
    municipality TEXT,
    province_code TEXT NOT NULL DEFAULT 'SK',
    attendance_mode TEXT NOT NULL DEFAULT 'offline',
    virtual_url TEXT,
    contact_name TEXT,
    contact_phone TEXT,
    contact_email TEXT,
    photo_url TEXT,
    attachments TEXT,
    account_id TEXT,
    category TEXT DEFAULT 'Community',
    event_status TEXT NOT NULL DEFAULT 'scheduled',
    rrule TEXT,
    timezone TEXT NOT NULL DEFAULT 'America/Regina',
    dedup_fingerprint TEXT,
    source_name TEXT NOT NULL,
    source_url TEXT NOT NULL,
    external_source_id TEXT,
    external_uid TEXT,
    license_type TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    filter_reason TEXT,
    review_notes TEXT,
    reviewed_at TEXT,
    scraped_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
  INSERT INTO events (title, start_time, location, municipality, category, source_name, source_url, status)
  VALUES ('Legacy V2 Parade', '2027-07-01T11:00', 'Downtown', 'Weyburn', 'Other', 'Weyburn Tourism Events', 'https://weyburntourism.com/parade', 'approved');
  PRAGMA user_version = 2;`);
  legacyV2.close();

  const migrateCheckScript = `
    import { db, initDb } from './db.js';
    initDb();
    initDb(); // idempotent second call
    const cols = new Set(db.prepare('PRAGMA table_info(events)').all().map(c => c.name));
    const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='events_content_hash_idx'").get();
    const row = db.prepare('SELECT id, title, category, content_hash, classification_source, classifier_version, category_locked FROM events WHERE id = 1').get();
    const ver = db.prepare('PRAGMA user_version').get().user_version;
    console.log(JSON.stringify({ cols: [...cols], hasIdx: Boolean(idx), row, ver }));
    db.close();
  `;
  const { stdout: v2Out } = await execFileAsync(
    process.execPath,
    ['--input-type=module', '-e', migrateCheckScript],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, DATABASE_PATH: v2DbPath },
    },
  );
  const v2Summary = JSON.parse(v2Out);
  assert.equal(v2Summary.ver, 3);
  assert.equal(v2Summary.hasIdx, true);
  assert.equal(v2Summary.row.category, 'Community');
  assert.match(v2Summary.row.content_hash, /^[a-f0-9]{64}$/);
  assert.equal(v2Summary.row.category_locked, 0);
  for (const col of ['raw_payload_json', 'content_hash', 'classification_source', 'classifier_version', 'category_locked']) {
    assert.ok(v2Summary.cols.includes(col), `Expected column ${col} after v2->v3 migration`);
  }

  // 2. Verify Python normalize_event() produces byte-for-byte matching content_hash + raw_payload_json + metadata
  const pyOut = (await execFileAsync(
    'python',
    [
      '-c',
      `import json\nfrom python_scraper.normalizer import normalize_event\nraw = {"title": "Estevan Bruins vs. Weyburn Red Wings", "description": "SJHL regular season matchup.", "start_time": "2027-11-20 19:30:00", "location": "Affinity Place", "municipality": "Estevan", "categories": [{"name": "Events"}], "source_url": "https://example.org/hockey/1"}\nprint(json.dumps(normalize_event(raw, source_name="Estevan Sports Feed", external_source_id="estevan-sports")))`,
    ],
    { cwd: repoRoot, encoding: 'utf8' },
  )).stdout;
  const pyNormalized = JSON.parse(pyOut);
  assert.equal(
    pyNormalized.content_hash,
    computeContentHash({
      title: 'Estevan Bruins vs. Weyburn Red Wings',
      start_time: '2027-11-20T19:30',
      municipality: 'Estevan',
      location: 'Affinity Place',
    }),
  );
  assert.equal(pyNormalized.category, 'Sports');
  assert.equal(pyNormalized.classification_source, 'keyword_rule');
  assert.equal(pyNormalized.classifier_version, CLASSIFIER_VERSION);
  assert.equal(pyNormalized.category_locked, 0);
  const parsedRawPayload = JSON.parse(pyNormalized.raw_payload_json);
  assert.equal(parsedRawPayload.title, 'Estevan Bruins vs. Weyburn Red Wings');
  assert.deepEqual(parsedRawPayload.categories, [{ name: 'Events' }]);

  // 3. POST /api/ingest persists raw_payload_json, content_hash & metadata, and upserts cleanly on same-source content_hash
  const firstIngestRes = await fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Ingest-Key': INGEST_KEY },
    body: JSON.stringify({ events: [pyNormalized] }),
  });
  assert.equal(firstIngestRes.status, 200);
  const firstIngestBody = await firstIngestRes.json();
  assert.equal(firstIngestBody.created, 1);
  const insertedId = firstIngestBody.results[0].id;
  const dbAfterInsert = getEvent(insertedId);
  assert.equal(dbAfterInsert.content_hash, pyNormalized.content_hash);
  assert.equal(dbAfterInsert.raw_payload_json, pyNormalized.raw_payload_json);
  assert.equal(dbAfterInsert.classification_source, 'keyword_rule');
  assert.equal(dbAfterInsert.classifier_version, CLASSIFIER_VERSION);
  assert.equal(dbAfterInsert.category_locked, 0);

  // Lock category manually and verify same-source re-scrape with different source_url + updated description updates in place without overwriting locked category
  db.prepare('UPDATE events SET category = ?, category_locked = 1 WHERE id = ?').run('Community', insertedId);
  const secondIngestRes = await fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Ingest-Key': INGEST_KEY },
    body: JSON.stringify({
      events: [{
        ...pyNormalized,
        external_uid: 'new-uid-variant',
        source_url: 'https://example.org/hockey/1-updated',
        description: 'SJHL regular season matchup. Doors open at 6:30 PM.',
      }],
    }),
  });
  assert.equal(secondIngestRes.status, 200);
  const secondIngestBody = await secondIngestRes.json();
  assert.equal(secondIngestBody.updated, 1);
  assert.equal(secondIngestBody.created, 0);
  assert.equal(secondIngestBody.duplicate, 0);
  const countSameHash = db.prepare('SELECT COUNT(*) AS n FROM events WHERE content_hash = ?').get(pyNormalized.content_hash).n;
  assert.equal(countSameHash, 1);
  const dbAfterUpsert = getEvent(insertedId);
  assert.equal(dbAfterUpsert.description, 'SJHL regular season matchup. Doors open at 6:30 PM.');
  assert.equal(dbAfterUpsert.source_url, 'https://example.org/hockey/1-updated');
  assert.equal(dbAfterUpsert.category, 'Community');
  assert.equal(dbAfterUpsert.category_locked, 1);

  // Approve and verify public API strips internal capture/classification fields
  db.prepare("UPDATE events SET status = 'approved' WHERE id = ?").run(insertedId);
  const publicJson = await (await request(`/api/events/${insertedId}`)).json();
  assert.equal(publicJson.raw_payload_json, undefined);
  assert.equal(publicJson.content_hash, undefined);
  assert.equal(publicJson.classification_source, undefined);
  assert.equal(publicJson.classifier_version, undefined);
  assert.equal(publicJson.category_locked, undefined);
});

test('Phase 2: venue/aquatics/library/faith rules, First Nations aliases, Ollama fallback, and manual override lock', async () => {
  const {
    classifyCategoryWithMeta,
    classifyCategoryHybrid,
    normalizeMunicipality,
    KNOWN_MUNICIPALITIES,
  } = await import('../services/validation.js');

  // 1. First Nations regional normalization in Node + Python
  assert.ok(KNOWN_MUNICIPALITIES.includes('Pheasant Rump Nakota First Nation'));
  assert.ok(KNOWN_MUNICIPALITIES.includes('White Bear First Nations'));
  assert.equal(normalizeMunicipality(null, 'Pheasant Rump Nakota Hall', 'Kisbey, SK'), 'Pheasant Rump Nakota First Nation');
  assert.equal(normalizeMunicipality(null, 'White Bear Lake Recreation Centre', 'Carlyle, SK'), 'White Bear First Nations');
  assert.equal(normalizeMunicipality('White Bear First Nation', '', ''), 'White Bear First Nations');
  assert.equal(normalizeMunicipality(null, 'Ocean Man Band Hall', ''), 'Ocean Man First Nation');

  // 2. Aquatics/Sports venues, Public Libraries, and inclusive Multi-Tradition Faith rules
  assert.equal(
    classifyCategoryWithMeta({ title: 'Evening Ice Session', location: 'Whitecap Resources Centre', source_name: 'Weyburn Feed' }).category,
    'Sports',
  );
  assert.equal(
    classifyCategoryWithMeta({ title: 'Evening Lane Swim', location: 'Access Communications Aquatic Centre' }).category,
    'Sports',
  );
  assert.equal(
    classifyCategoryWithMeta({ title: 'Sunday Family Swim', location: 'Access Communications Aquatic Centre' }).category,
    'Family',
  );
  assert.equal(
    classifyCategoryWithMeta({ title: 'Tuesday Evening Book Club', location: 'Estevan Public Library' }).category,
    'Community',
  );
  assert.equal(
    classifyCategoryWithMeta({ title: 'Preschool Storytime', location: 'Estevan Public Library' }).category,
    'Family',
  );
  for (const faithEvent of [
    { title: 'United Church Fall Supper', location: 'St. Pauls United Church' },
    { title: 'Community Iftar & Dinner', location: 'Estevan Islamic Centre & Masjid' },
    { title: 'Eid al-Fitr Community Gathering', location: 'Weyburn' },
    { title: 'Parish Pancake Breakfast', location: 'St. John the Baptist Catholic Parish' },
    { title: 'Interfaith Prayer & Fellowship Night', location: 'Estevan' },
  ]) {
    assert.equal(classifyCategoryWithMeta(faithEvent).category, 'Community', `Expected Community for ${faithEvent.title}`);
  }
  assert.equal(
    classifyCategoryWithMeta({
      title: 'Ménestrel with guest artist Vincent Lauzer',
      location: 'St. Paul’s United Church',
      source_name: 'Estevan Arts Council Events',
    }).category,
    'Arts',
  );

  // 3. Layer 2 Ollama fallback: off by default, works against mock HTTP endpoint, fails gracefully offline
  const ambiguousEvent = { title: 'Friday Evening Special Event', location: 'Main Street', source_name: 'Local Org' };
  const defaultMeta = await classifyCategoryHybrid(ambiguousEvent);
  assert.equal(defaultMeta.category, 'Community');
  assert.equal(defaultMeta.classification_source, 'default_community');

  const ollamaMockServer = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/generate') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ response: 'Arts' }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => ollamaMockServer.listen(0, '127.0.0.1', resolve));
  try {
    const ollamaPort = ollamaMockServer.address().port;
    const llmResult = await classifyCategoryHybrid(ambiguousEvent, {
      enabled: true,
      url: `http://127.0.0.1:${ollamaPort}/api/generate`,
      model: 'mock-llama',
    });
    assert.equal(llmResult.category, 'Arts');
    assert.equal(llmResult.classification_source, 'llm_fallback');
    assert.equal(llmResult.classifier_version, 'ollama:mock-llama');

    const unreachableResult = await classifyCategoryHybrid(ambiguousEvent, {
      enabled: true,
      url: 'http://127.0.0.1:9/api/generate',
      timeoutMs: 300,
    });
    assert.equal(unreachableResult.category, 'Community');
    assert.equal(unreachableResult.classification_source, 'default_community');
  } finally {
    await new Promise(resolve => ollamaMockServer.close(resolve));
  }

  // 4. Python parity for First Nations aliases, aquatics/library/faith rules, and Ollama fallback
  const pyScript = `
import http.server, json, threading
from python_scraper.filters import classify_category_with_meta, classify_event_hybrid
from python_scraper.parsers import extract_municipality

assert extract_municipality(None, "Pheasant Rump Nakota Hall", "Kisbey, SK") == "Pheasant Rump Nakota First Nation"
assert extract_municipality(None, "White Bear Lake Centre", "Carlyle, SK") == "White Bear First Nations"
assert extract_municipality("Ocean Man Band Hall", None, None) == "Ocean Man First Nation"

assert classify_category_with_meta({"title": "Evening Lane Swim", "location": "Access Communications Aquatic Centre"})[0] == "Sports"
assert classify_category_with_meta({"title": "Sunday Family Swim", "location": "Access Communications Aquatic Centre"})[0] == "Family"
assert classify_category_with_meta({"title": "Community Iftar", "location": "Estevan Islamic Centre"})[0] == "Community"
assert classify_category_with_meta({"title": "Ménestrel", "location": "St. Paul's United Church", "source_name": "Estevan Arts Council"})[0] == "Arts"

ambig = {"title": "Friday Evening Special Event", "location": "Main Street", "source_name": "Local Org"}
assert classify_event_hybrid(ambig, ollama_enabled=False)[:2] == ("Community", "default_community")

class MockOllama(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length > 0:
            self.rfile.read(length)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        payload = json.dumps({"response": "Arts"}).encode("utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)
    def log_message(self, *args):
        return

srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockOllama)
t = threading.Thread(target=srv.serve_forever, daemon=True)
t.start()
try:
    port = srv.server_address[1]
    res = classify_event_hybrid(ambig, ollama_enabled=True, ollama_url=f"http://127.0.0.1:{port}/api/generate", ollama_model="mock-py")
    assert res == ("Arts", "llm_fallback", "ollama:mock-py"), f"Unexpected {res}"
    res_offline = classify_event_hybrid(ambig, ollama_enabled=True, ollama_url="http://127.0.0.1:9/api/generate", ollama_timeout=0.3)
    assert res_offline[:2] == ("Community", "default_community")
finally:
    srv.shutdown()
    srv.server_close()

print("phase2-python-ok")
`;
  const { stdout: pyOut } = await execFileAsync('python', ['-c', pyScript], { cwd: repoRoot, encoding: 'utf8' });
  assert.match(pyOut, /phase2-python-ok/);

  // 5. PUT /api/events/:id sets category_locked=1 & manual_override; POST /api/admin/reclassify skips locked rows
  const loginRes = await request('/api/session', 'POST', { password: 'test-password-long' });
  assert.equal(loginRes.status, 200);
  const adminCookie = loginRes.headers.get('set-cookie').split(';')[0];
  try {
    const unlockedIns = db.prepare(`INSERT INTO events (
      title, description, start_time, location, municipality, category, source_name, source_url, status, category_locked
    ) VALUES (?, ?, '2027-12-15T19:00', ?, 'Weyburn', 'Other', 'Weyburn Tourism Events', ?, 'pending', 0)`).run(
      'Weyburn Red Wings VS. Humboldt Broncos',
      'Regular Season Game',
      'Whitecap Resources Centre',
      'https://weyburntourism.com/event/reclassify-unlocked-1',
    );
    const lockedIns = db.prepare(`INSERT INTO events (
      title, description, start_time, location, municipality, category, source_name, source_url, status, category_locked
    ) VALUES (?, ?, '2027-12-16T19:00', ?, 'Weyburn', 'Other', 'Weyburn Tourism Events', ?, 'pending', 0)`).run(
      'Estevan Bruins vs. Weyburn Red Wings',
      'Regular Season Game',
      'Whitecap Resources Centre',
      'https://weyburntourism.com/event/reclassify-locked-1',
    );
    const unlockedId = Number(unlockedIns.lastInsertRowid);
    const lockedId = Number(lockedIns.lastInsertRowid);

    const putRes = await fetch(`${base}/api/events/${lockedId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ category: 'Family' }),
    });
    assert.equal(putRes.status, 200);
    const afterPut = getEvent(lockedId);
    assert.equal(afterPut.category, 'Family');
    assert.equal(afterPut.category_locked, 1);
    assert.equal(afterPut.classification_source, 'manual_override');

    assert.equal((await request('/api/admin/reclassify', 'POST', {})).status, 401);
    const reclassifyRes = await fetch(`${base}/api/admin/reclassify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: '{}',
    });
    assert.equal(reclassifyRes.status, 200);
    const reclassifyBody = await reclassifyRes.json();
    assert.equal(reclassifyBody.ok, true);
    assert.ok(reclassifyBody.lockedSkipped >= 1);
    assert.equal(getEvent(unlockedId).category, 'Sports');
    assert.equal(getEvent(lockedId).category, 'Family');
    assert.equal(getEvent(lockedId).category_locked, 1);
  } finally {
    await fetch(`${base}/api/session`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: '{}',
    });
  }
});

test('Estevan collectors: ActiveNet, Library PDF/HTML, and Regional Legions/Churches/Villages offline fixtures & v3 ingest', async () => {
  const { writeFileSync } = await import('node:fs');
  const collectorScript = `
import http.server
import io
import json
import os
import sys
import tempfile
import threading
import zlib
from contextlib import redirect_stdout

from python_scraper.fetcher import BlockedDomainError, PoliteFetcher
from python_scraper.normalizer import normalize_event
from python_scraper.run import run_collection
from python_scraper.sources import (
    EstevanActiveNetSource,
    EstevanCommunitySource,
    EstevanLibrarySource,
    inspect_feed_sources,
    load_sources,
)
from python_scraper.sources.estevan_activenet import (
    is_public_session,
    normalize_estevan_facility,
    parse_activenet_html,
    parse_activenet_payload,
)
from python_scraper.sources.estevan_community import normalize_community_venue
from python_scraper.sources.estevan_library import (
    discover_library_pdf_links,
    extract_pdf_text,
    parse_library_pdf_text,
)

def build_test_pdf(lines, compress=False):
    stream_lines = ["BT", "/F1 12 Tf", "72 720 Td"]
    for idx, line in enumerate(lines):
        escaped = line.replace("\\\\", "\\\\\\\\").replace("(", "\\\\(").replace(")", "\\\\)")
        if idx > 0:
            stream_lines.append("0 -18 Td")
        stream_lines.append(f"({escaped}) Tj")
    stream_lines.append("ET")
    raw_stream = "\\n".join(stream_lines).encode("latin-1")
    if compress:
        payload = zlib.compress(raw_stream)
        dict_part = f"<< /Length {len(payload)} /Filter /FlateDecode >>".encode("latin-1")
    else:
        payload = raw_stream
        dict_part = f"<< /Length {len(payload)} >>".encode("latin-1")
    obj = b"4 0 obj\\n" + dict_part + b"\\nstream\\n" + payload + b"\\nendstream\\nendobj\\n"
    return (
        b"%PDF-1.4\\n"
        b"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\\n"
        b"2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\\n"
        b"3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\\n"
        + obj
        + b"%%EOF\\n"
    )

# 1. Policy assertions: examples disabled + DENIED_DOMAINS enforced across all 3 collectors
assert load_sources("python_scraper/sources/sources.example.json") == []
fetcher_policy = PoliteFetcher(min_delay_seconds=0)
for blocked_url in (
    "https://estevan.gwevents.ca/events",
    "https://discoverestevan.com/events",
):
    for src in (
        EstevanActiveNetSource(feed_url=blocked_url, enabled=True),
        EstevanLibrarySource(feed_url=blocked_url, enabled=True),
        EstevanCommunitySource(feed_url=blocked_url, enabled=True),
    ):
        try:
            src.collect(fetcher_policy)
            raise AssertionError(f"Expected BlockedDomainError for {blocked_url}")
        except BlockedDomainError:
            pass

# 2. Pure unit assertions for ActiveNet filtering, facility mapping, and HTML fallback
assert is_public_session("Family Swim") is True
assert is_public_session("Stick & Puck") is True
assert is_public_session("Private Ice Rental - U15") is False
assert is_public_session("Pool Maintenance Closure") is False
assert normalize_estevan_facility("Access Communications Aquatic") == "Access Communications Aquatic Centre"
assert normalize_estevan_facility("Power Dodge Arena Ice") == "Power Dodge Arena"
assert normalize_estevan_facility("Affinity Place Rink") == "Affinity Place"

activenet_json = {
    "body": {
        "center_events": [
            {
                "center_name": "Estevan Pool & Aquatic Centre",
                "events": [
                    {"id": 101, "title": "Public Swim", "start_time": "2027-12-05T13:00:00", "end_time": "2027-12-05T16:00:00"},
                    {"id": 102, "title": "Lane Swim", "start_time": "2027-12-05T07:00:00", "end_time": "2027-12-05T08:30:00"},
                    {"id": 103, "title": "Family Swim", "start_time": "2027-12-06T14:00:00", "end_time": "2027-12-06T16:00:00"},
                    {"id": 104, "title": "Parent & Tot Swim", "start_time": "2027-12-07T09:30:00", "end_time": "2027-12-07T11:00:00"},
                    {"id": 105, "title": "Pool Maintenance Closure", "start_time": "2027-12-08T08:00:00", "end_time": "2027-12-08T12:00:00"},
                ],
            },
            {
                "center_name": "Affinity Place",
                "events": [
                    {"id": 201, "title": "Public Skating", "start_time": "2027-12-06T18:00:00", "end_time": "2027-12-06T19:30:00"},
                    {"id": 202, "title": "Adult Shinny", "start_time": "2027-12-07T12:00:00", "end_time": "2027-12-07T13:00:00"},
                    {"id": 203, "title": "Private Ice Rental", "start_time": "2027-12-07T20:00:00", "end_time": "2027-12-07T21:30:00"},
                ],
            },
            {
                "center_name": "Power Dodge Arena",
                "events": [
                    {"id": 301, "title": "Stick & Puck", "start_time": "2027-12-08T15:30:00", "end_time": "2027-12-08T16:30:00"},
                    {"id": 302, "title": "Holiday Skate", "start_time": "2027-12-26T13:00:00", "end_time": "2027-12-26T15:00:00"},
                    {"id": 303, "title": "Birthday Party Rental", "start_time": "2027-12-27T14:00:00", "end_time": "2027-12-27T16:00:00"},
                ],
            },
        ]
    }
}
activenet_html_table = """
<html><body><table>
  <tr><td>Public Swim</td><td>Access Communications Aquatic Centre</td><td>2027-12-09</td><td>1:00 PM - 3:00 PM</td></tr>
  <tr><td>Private Room Rental</td><td>Estevan Leisure Centre</td><td>2027-12-09</td><td>5:00 PM - 7:00 PM</td></tr>
</table></body></html>
"""
html_sessions = parse_activenet_html(activenet_html_table)
assert len(html_sessions) == 1 and html_sessions[0]["location"] == "Access Communications Aquatic Centre"

# 3. Pure unit assertions for Library PDF extraction (uncompressed & FlateDecode)
raw_pdf = build_test_pdf([
    "December 2027 Program Calendar",
    "Dec 10 10:30 AM - 11:30 AM Toddler Storytime",
], compress=False)
raw_text = extract_pdf_text(raw_pdf)
raw_parsed = parse_library_pdf_text(raw_text)
assert len(raw_parsed) == 1 and raw_parsed[0]["start_time"] == "2027-12-10T10:30"

flate_pdf = build_test_pdf([
    "December 2027 Estevan Public Library",
    "Dec 11 10:30 AM - 11:30 AM Toddler Storytime",
    "Dec 13 6:00 PM - 7:30 PM Adult Book Club",
    "Dec 16 4:00 PM Teen Chess Club",
], compress=True)
flate_links = discover_library_pdf_links(
    '<a href="/files/Board-Policy-2027.pdf">Board Policy</a>'
    '<a href="/files/Estevan-December-2027-Program-Calendar.pdf">December 2027 Program Calendar</a>',
    page_url="https://southeastlibrary.ca/branch/327",
)
assert len(flate_links) == 1 and flate_links[0].endswith("Estevan-December-2027-Program-Calendar.pdf")

# 4. Pure unit assertions for Legions/Churches/Villages venue normalization
assert normalize_community_venue(location="Estevan Legion Br 60") == ("Royal Canadian Legion Br. 60", "Estevan")
assert normalize_community_venue(location="Bienfait Legion") == ("Bienfait Legion", "Bienfait")
assert normalize_community_venue(location="Macoun Community Hall") == ("Macoun Community Hall", "Macoun")

# 5. Serve local fixture endpoints over HTTP and run full dry-run Source Breakdown + return normalized events
library_branch_html = """
<html><body>
  <h1>Estevan Public Library</h1>
  <a href="/files/Board-Policy-2027.pdf">Governance Policy</a>
  <a href="/files/Estevan-December-2027-Program-Calendar.pdf">Monthly Program Calendar PDF</a>
</body></html>
"""
library_html_fallback = """
<html><body>
  <h1>Estevan Public Library</h1>
  <div class="program-card"><h3>Family LEGO Club</h3><p>2027-12-18 2:00 PM - 3:30 PM</p></div>
</body></html>
"""
community_html = """
<html><body>
  <article class="event-card">
    <h3>Weekly Bingo</h3>
    <span>2027-12-03</span><span>7:00 PM - 9:30 PM</span>
    <span>Estevan Legion Br. 60</span>
  </article>
  <article class="event-card">
    <h3>Weekly Bingo</h3>
    <span>2027-12-10</span><span>7:00 PM - 9:30 PM</span>
    <span>Estevan Legion Br. 60</span>
  </article>
  <article class="event-card">
    <h3>Legion Dart Night</h3>
    <span>2027-12-04</span><span>7:30 PM - 10:00 PM</span>
    <span>Bienfait Legion</span>
  </article>
  <article class="event-card">
    <h3>Wednesday Bible Study</h3>
    <span>2027-12-09</span><span>7:00 PM - 8:30 PM</span>
    <span>St. Paul's United Church, Estevan</span>
  </article>
  <article class="event-card">
    <h3>Heritage Museum Evening</h3>
    <span>2027-12-12</span><span>6:00 PM</span>
    <span>Souris Valley Museum</span>
  </article>
</body></html>
"""
villages_ics = """BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:macoun-supper-1
SUMMARY:Macoun Community Fowl Supper
LOCATION:Macoun Memorial Hall
DTSTART:20271211T173000
END:VEVENT
BEGIN:VEVENT
UID:benson-social-1
SUMMARY:Benson Community Social
LOCATION:Benson Hall
DTSTART:20271212T183000
END:VEVENT
BEGIN:VEVENT
UID:lampman-market-1
SUMMARY:Lampman Winter Craft Market
LOCATION:Lampman Legion Hall
DTSTART:20271213T100000
END:VEVENT
BEGIN:VEVENT
UID:midale-skating-1
SUMMARY:Midale Community Public Skating
LOCATION:Midale Harry O Memorial Arena
DTSTART:20271214T140000
END:VEVENT
END:VCALENDAR
"""

class FixtureHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        del format, args

    def do_GET(self):
        if self.path == "/robots.txt":
            body = b"User-agent: *\\nAllow: /\\n"
            ctype = "text/plain"
        elif self.path.startswith("/activenet/events.json"):
            body = json.dumps(activenet_json).encode("utf-8")
            ctype = "application/json"
        elif self.path == "/library/branch/327":
            body = library_branch_html.encode("utf-8")
            ctype = "text/html"
        elif self.path == "/library/no-pdf":
            body = library_html_fallback.encode("utf-8")
            ctype = "text/html"
        elif self.path == "/files/Estevan-December-2027-Program-Calendar.pdf":
            body = flate_pdf
            ctype = "application/pdf"
        elif self.path == "/community/estevan":
            body = community_html.encode("utf-8")
            ctype = "text/html"
        elif self.path == "/community/villages.ics":
            body = villages_ics.encode("utf-8")
            ctype = "text/calendar"
        else:
            self.send_response(404)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FixtureHandler)
port = srv.server_port
thread = threading.Thread(target=srv.serve_forever, daemon=True)
thread.start()

try:
    base_url = f"http://127.0.0.1:{port}"
    # Verify HTML fallback directly when no PDF links are present
    lib_fallback_src = EstevanLibrarySource(feed_url=f"{base_url}/library/no-pdf", enabled=True)
    lib_fallback_events = lib_fallback_src.collect(PoliteFetcher(min_delay_seconds=0))
    assert len(lib_fallback_events) == 1
    assert lib_fallback_events[0]["municipality"] == "Estevan"
    assert lib_fallback_events[0]["location"] == "Estevan Public Library"

    cfg = {
        "sources": [
            {
                "source_id": "estevan-pool-rinks-activenet",
                "name": "Estevan Pool & Rinks",
                "municipality": "Estevan",
                "format": "activenet",
                "feed_url": f"{base_url}/activenet/events.json",
                "enabled": True,
            },
            {
                "source_id": "estevan-public-library",
                "name": "Estevan Public Library",
                "municipality": "Estevan",
                "format": "library_pdf",
                "feed_url": f"{base_url}/library/branch/327",
                "enabled": True,
            },
            {
                "source_id": "estevan-regional-community",
                "name": "Estevan/Regional Legions & Community",
                "municipality": "Estevan",
                "format": "community_regional",
                "feed_url": f"{base_url}/community/estevan",
                "extra_feed_urls": [f"{base_url}/community/villages.ics"],
                "enabled": True,
            },
        ]
    }
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as tmp_cfg:
        json.dump(cfg, tmp_cfg)
        cfg_path = tmp_cfg.name
    try:
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = run_collection(dry_run=True, sources_config=cfg_path)
        assert rc == 0
        dry_payload = json.loads(buf.getvalue())
    finally:
        os.unlink(cfg_path)

    print(json.dumps(dry_payload))
finally:
    srv.shutdown()
    srv.server_close()
`;

  const pyRes = await execFileAsync('python', ['-c', collectorScript], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 2 * 1024 * 1024,
  });
  const dryRun = JSON.parse(pyRes.stdout.trim());

  // 1. Source breakdown contains clear names and expected fetched/kept counts
  const bySource = Object.fromEntries(dryRun.sources.map(s => [s.name, s]));
  assert.equal(bySource['Estevan Pool & Rinks'].fetched, 8);
  assert.equal(bySource['Estevan Pool & Rinks'].kept, 8);
  assert.equal(bySource['Estevan Public Library'].fetched, 3);
  assert.equal(bySource['Estevan Public Library'].kept, 3);
  assert.equal(bySource['Estevan/Regional Legions & Community'].fetched, 9);
  assert.equal(bySource['Estevan/Regional Legions & Community'].kept, 9);

  const byTitle = new Map();
  for (const ev of dryRun.events) {
    if (!byTitle.has(ev.title)) byTitle.set(ev.title, []);
    byTitle.get(ev.title).push(ev);
  }

  // ActiveNet classification & venue verification
  assert.equal(byTitle.get('Family Swim')[0].category, 'Family');
  assert.equal(byTitle.get('Parent & Tot Swim')[0].category, 'Family');
  assert.equal(byTitle.get('Lane Swim')[0].category, 'Sports');
  assert.equal(byTitle.get('Public Skating')[0].category, 'Sports');
  assert.equal(byTitle.get('Adult Shinny')[0].category, 'Sports');
  assert.equal(byTitle.get('Stick & Puck')[0].category, 'Sports');
  assert.equal(byTitle.get('Stick & Puck')[0].location, 'Power Dodge Arena');
  assert.equal(byTitle.get('Family Swim')[0].location, 'Access Communications Aquatic Centre');
  assert.equal(byTitle.get('Public Skating')[0].location, 'Affinity Place');
  assert.equal(byTitle.get('Private Ice Rental'), undefined);
  assert.equal(byTitle.get('Pool Maintenance Closure'), undefined);

  // Library verification
  assert.equal(byTitle.get('Toddler Storytime')[0].municipality, 'Estevan');
  assert.equal(byTitle.get('Toddler Storytime')[0].location, 'Estevan Public Library');
  assert.equal(byTitle.get('Adult Book Club')[0].category, 'Community');

  // Legions, Churches, Museum, and surrounding villages verification
  const bingos = byTitle.get('Weekly Bingo');
  assert.equal(bingos.length, 2);
  assert.equal(bingos[0].location, 'Royal Canadian Legion Br. 60');
  assert.equal(bingos[0].municipality, 'Estevan');
  assert.equal(bingos[0].category, 'Community');
  assert.notEqual(bingos[0].content_hash, bingos[1].content_hash);
  assert.equal(byTitle.get('Legion Dart Night')[0].location, 'Bienfait Legion');
  assert.equal(byTitle.get('Legion Dart Night')[0].municipality, 'Bienfait');
  assert.equal(byTitle.get('Legion Dart Night')[0].category, 'Community');
  assert.equal(byTitle.get('Wednesday Bible Study')[0].category, 'Community');
  assert.equal(byTitle.get('Macoun Community Fowl Supper')[0].municipality, 'Macoun');
  assert.equal(byTitle.get('Benson Community Social')[0].municipality, 'Benson');
  assert.equal(byTitle.get('Lampman Winter Craft Market')[0].municipality, 'Lampman');
  assert.equal(byTitle.get('Midale Community Public Skating')[0].municipality, 'Midale');

  // 2. Push collected events twice via POST /api/ingest and assert v3 metadata + idempotent dedup
  const firstIngest = await fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-ingest-key': INGEST_KEY },
    body: JSON.stringify({ events: dryRun.events }),
  });
  assert.equal(firstIngest.status, 200);
  const firstSummary = await firstIngest.json();
  assert.equal(firstSummary.created, dryRun.events.length);
  assert.equal(firstSummary.errors.length, 0);

  const insertedRow = db.prepare("SELECT category, content_hash, raw_payload_json, classification_source, classifier_version FROM events WHERE title = 'Weekly Bingo' LIMIT 1").get();
  assert.equal(insertedRow.category, 'Community');
  assert.match(insertedRow.content_hash, /^[a-f0-9]{64}$/);
  assert.ok(insertedRow.raw_payload_json.includes('Royal Canadian Legion Br. 60'));
  assert.ok(insertedRow.classifier_version);

  const secondIngest = await fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-ingest-key': INGEST_KEY },
    body: JSON.stringify({ events: dryRun.events }),
  });
  assert.equal(secondIngest.status, 200);
  const secondSummary = await secondIngest.json();
  assert.equal(secondSummary.created, 0);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS count FROM events WHERE title = 'Weekly Bingo'").get().count,
    2,
  );
});

test('metadata-only re-scrapes do not create proposed Source update cards', async () => {
  const { INTERNAL_METADATA_FIELDS } = await import('../services/ingestion.js');
  const sourceUrl = 'https://example.org/events/meta-only-test';
  const basePayload = {
    title: 'Estevan Pottery Open Studio',
    description: 'Drop-in open ceramics studio session.',
    start_time: '2030-06-15T18:00',
    end_time: '2030-06-15T20:00',
    location: 'Estevan Leisure Centre',
    municipality: 'Estevan',
    source_name: 'Estevan Arts Feed',
    source_url: sourceUrl,
    external_source_id: 'estevan-arts-meta',
    external_uid: 'pottery-open-studio-1',
    classification_source: 'keyword_rule',
    classifier_version: 'rule-v3',
    raw_payload_json: JSON.stringify({ title: 'Estevan Pottery Open Studio', pass: 1 }),
  };

  const firstRes = await fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-ingest-key': INGEST_KEY },
    body: JSON.stringify({ events: [basePayload] }),
  });
  assert.equal(firstRes.status, 200);
  const firstBody = await firstRes.json();
  assert.equal(firstBody.created, 1);
  const eventIdCreated = firstBody.results[0].id;

  // Approve event and simulate a legacy snapshot containing stale internal metadata fields
  db.prepare("UPDATE events SET status = 'approved' WHERE id = ?").run(eventIdCreated);
  const initialSourceRow = db.prepare('SELECT * FROM source_events WHERE event_id = ?').get(eventIdCreated);
  const initialSnapshotObj = JSON.parse(initialSourceRow.snapshot);
  for (const internalKey of INTERNAL_METADATA_FIELDS) {
    assert.equal(Object.hasOwn(initialSnapshotObj, internalKey), false, `Snapshot must exclude ${internalKey}`);
  }
  const legacySnapshot = JSON.stringify({
    ...initialSnapshotObj,
    raw_payload_json: '{"legacy":true}',
    content_hash: '0'.repeat(64),
    classification_source: 'legacy',
    classifier_version: 'rule-v1',
    category_locked: 0,
    updated_at: '2025-01-01T00:00:00Z',
  });
  db.prepare('UPDATE source_events SET snapshot = ? WHERE event_id = ?').run(legacySnapshot, eventIdCreated);

  // Re-scrape with altered internal metadata only -> must be unchanged and proposed must stay null
  const metaOnlyRes = await fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-ingest-key': INGEST_KEY },
    body: JSON.stringify({
      events: [{
        ...basePayload,
        classification_source: 'llm_fallback',
        classifier_version: 'ollama:llama3.2:3b',
        raw_payload_json: JSON.stringify({ title: 'Estevan Pottery Open Studio', pass: 2, note: 're-scraped' }),
      }],
    }),
  });
  assert.equal(metaOnlyRes.status, 200);
  const metaOnlyBody = await metaOnlyRes.json();
  assert.equal(metaOnlyBody.unchanged, 1);
  assert.equal(metaOnlyBody.updated, 0);

  const afterMetaRow = db.prepare('SELECT * FROM source_events WHERE event_id = ?').get(eventIdCreated);
  assert.equal(afterMetaRow.proposed, null);
  const upgradedSnapshotObj = JSON.parse(afterMetaRow.snapshot);
  for (const internalKey of INTERNAL_METADATA_FIELDS) {
    assert.equal(Object.hasOwn(upgradedSnapshotObj, internalKey), false, `Upgraded snapshot must exclude ${internalKey}`);
  }

  // Re-scrape with an actual visible listing change -> proposes an update without internal metadata keys
  const visibleChangeRes = await fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-ingest-key': INGEST_KEY },
    body: JSON.stringify({
      events: [{
        ...basePayload,
        location: 'Signal Hill Arts Centre',
      }],
    }),
  });
  assert.equal(visibleChangeRes.status, 200);
  const visibleChangeBody = await visibleChangeRes.json();
  assert.equal(visibleChangeBody.updated, 1);

  const afterVisibleRow = db.prepare('SELECT * FROM source_events WHERE event_id = ?').get(eventIdCreated);
  assert.ok(afterVisibleRow.proposed);
  const proposedObj = JSON.parse(afterVisibleRow.proposed);
  assert.equal(proposedObj.location, 'Signal Hill Arts Centre');
  for (const internalKey of INTERNAL_METADATA_FIELDS) {
    assert.equal(Object.hasOwn(proposedObj, internalKey), false, `Proposed JSON must exclude ${internalKey}`);
  }
});

test('collector runner tracks running state, blocks concurrent 409, and exposes status endpoint', async () => {
  const { createCollectorRunner } = await import('../services/collectorService.js');
  const { createApp } = await import('../app.js');

  // Unauthenticated request to status endpoint is rejected cleanly
  const unauthStatus = await request('/api/admin/scrape/status');
  assert.equal(unauthStatus.status, 401);
  assert.deepEqual(Object.keys(await unauthStatus.json()), ['error']);

  let gateResolve;
  const gatePromise = new Promise(resolve => { gateResolve = resolve; });
  const runner = createCollectorRunner({
    ingestApiKey: INGEST_KEY,
    execCollector: async () => {
      await gatePromise;
      return {
        stdout: JSON.stringify({
          dry_run: false,
          active_feeds: 0,
          disabled_count: 10,
          fetched: 0,
          accepted: 0,
          created: 0,
          updated: 0,
          unchanged: 0,
          duplicates: 0,
          filtered: 0,
          errors: [],
          sources: [],
          message: 'Collector ran: controlled test run complete.',
        }),
        stderr: '',
      };
    },
  });

  assert.equal(runner.getStatus().running, false);

  const isolatedServer = createApp({
    adminPassword: 'status-test-password',
    sessionSecret: 'status-test-session-secret',
    ingestApiKey: INGEST_KEY,
    collectorRunner: runner,
  }).listen(0, '127.0.0.1');
  await new Promise(resolve => isolatedServer.once('listening', resolve));
  const isoBase = `http://127.0.0.1:${isolatedServer.address().port}`;
  try {
    const loginRes = await fetch(`${isoBase}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'status-test-password' }),
    });
    assert.equal(loginRes.status, 200);
    const isoCookie = loginRes.headers.get('set-cookie').split(';')[0];

    const idleStatusRes = await fetch(`${isoBase}/api/admin/scrape/status`, {
      headers: { Cookie: isoCookie },
    });
    assert.equal(idleStatusRes.status, 200);
    assert.equal((await idleStatusRes.json()).running, false);

    // Start run in background without resolving gate yet
    const scrapePromise = fetch(`${isoBase}/api/admin/scrape`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: isoCookie },
      body: '{}',
    });

    for (let attempt = 0; attempt < 20 && !runner.getStatus().running; attempt++) {
      await new Promise(r => setTimeout(r, 10));
    }
    assert.equal(runner.getStatus().running, true);

    const activeStatusRes = await fetch(`${isoBase}/api/admin/scrape/status`, {
      headers: { Cookie: isoCookie },
    });
    assert.equal(activeStatusRes.status, 200);
    const activeStatus = await activeStatusRes.json();
    assert.equal(activeStatus.running, true);
    assert.ok(activeStatus.startedAt);
    assert.equal(typeof activeStatus.elapsedMs, 'number');
    assert.ok(activeStatus.stage);
    assert.ok(Array.isArray(activeStatus.logs));

    // Concurrent POST /api/admin/scrape rejects with 409 while active
    const conflictRes = await fetch(`${isoBase}/api/admin/scrape`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: isoCookie },
      body: '{}',
    });
    assert.equal(conflictRes.status, 409);

    gateResolve();
    const scrapeRes = await scrapePromise;
    assert.equal(scrapeRes.status, 200);
    const scrapeBody = await scrapeRes.json();
    assert.equal(scrapeBody.ok, true);

    const doneStatusRes = await fetch(`${isoBase}/api/admin/scrape/status`, {
      headers: { Cookie: isoCookie },
    });
    assert.equal(doneStatusRes.status, 200);
    const doneStatus = await doneStatusRes.json();
    assert.equal(doneStatus.running, false);
    assert.ok(doneStatus.finishedAt);
    assert.equal(doneStatus.stage, 'completed');
    assert.equal(doneStatus.percent, 100);
    assert.equal(doneStatus.lastResult.message, 'Collector ran: controlled test run complete.');
  } finally {
    gateResolve?.();
    await new Promise(resolve => isolatedServer.close(resolve));
  }
});

test('4-pattern collectors, regional venue/First Nation normalization, unchanged skip, and circuit breaker', async () => {
  const { normalizeMunicipality } = await import('../services/validation.js');

  // Verify Node <-> Python municipality/First Nation alias parity
  assert.equal(normalizeMunicipality(null, 'Bear Claw Casino', 'Carlyle Lake, SK'), 'White Bear First Nations');
  assert.equal(normalizeMunicipality(null, 'Carlyle Lake Community Hall', ''), 'White Bear First Nations');
  assert.equal(normalizeMunicipality(null, 'Carlyle Memorial Hall', 'Carlyle, SK'), 'Carlyle');
  assert.equal(normalizeMunicipality(null, 'Ocean Man Community Centre', ''), 'Ocean Man First Nation');
  assert.equal(normalizeMunicipality(null, 'Pheasant Rump Nakota Cultural Hall', ''), 'Pheasant Rump Nakota First Nation');

  const script = `
import http.server
import io
import json
import os
import tempfile
import threading
import zlib
from contextlib import redirect_stdout

from python_scraper.fetcher import BlockedDomainError, PoliteFetcher
from python_scraper.normalizer import normalize_event
from python_scraper.run import run_collection
from python_scraper.sources import (
    EstevanMunicipalSource,
    IcsFeedSource,
    PdfScheduleSource,
    RegionalHubSource,
    ScheduleApiSource,
    SourceHealthTracker,
    load_sources,
)
from python_scraper.venues import normalize_venue_and_municipality

def build_test_pdf(lines, compress=False):
    stream_lines = ["BT", "/F1 12 Tf", "72 720 Td"]
    for idx, line in enumerate(lines):
        escaped = line.replace("\\\\", "\\\\\\\\").replace("(", "\\\\(").replace(")", "\\\\)")
        if idx > 0:
            stream_lines.append("0 -18 Td")
        stream_lines.append(f"({escaped}) Tj")
    stream_lines.append("ET")
    raw_stream = "\\n".join(stream_lines).encode("latin-1")
    if compress:
        payload = zlib.compress(raw_stream)
        dict_part = f"<< /Length {len(payload)} /Filter /FlateDecode >>".encode("latin-1")
    else:
        payload = raw_stream
        dict_part = f"<< /Length {len(payload)} >>".encode("latin-1")
    obj = b"4 0 obj\\n" + dict_part + b"\\nstream\\n" + payload + b"\\nendstream\\nendobj\\n"
    return (
        b"%PDF-1.4\\n"
        b"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\\n"
        b"2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\\n"
        b"3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\\n"
        + obj
        + b"%%EOF\\n"
    )

# 1. Policy assertions: all example sources disabled + DENIED_DOMAINS enforced
assert load_sources("python_scraper/sources/sources.example.json") == []
policy_fetcher = PoliteFetcher(min_delay_seconds=0)
for bad_url in ("https://discoverestevan.com/events", "https://estevan.gwevents.ca/events"):
    for src in (
        EstevanMunicipalSource(feed_url=bad_url, routes=["/events/"], enabled=True),
        ScheduleApiSource(name="Bad", source_id="bad-sched", feed_url=bad_url, enabled=True),
        RegionalHubSource(feed_url=bad_url, enabled=True),
        PdfScheduleSource(name="Bad", source_id="bad-pdf", feed_url=bad_url, enabled=True),
        IcsFeedSource(feed_url=bad_url, enabled=True),
    ):
        try:
            src.collect(policy_fetcher)
            raise AssertionError(f"Expected BlockedDomainError for {bad_url}")
        except BlockedDomainError:
            pass

# 2. Venue, town & First Nation dictionary assertions
expected_estevan_venues = [
    ("Affinity Place Rink", "Affinity Place"),
    ("Estevan Leisure Centre", "Estevan Leisure Centre"),
    ("Access Communications Aquatic Centre", "Access Communications Aquatic Centre"),
    ("Power Dodge Arena", "Power Dodge Arena"),
    ("Power Dodge Curling Centre", "Power Dodge Curling Centre"),
    ("Souris Valley Museum", "Souris Valley Museum"),
    ("Orpheum Theatre", "Orpheum Theatre"),
    ("Estevan Arts Council Art Room", "Estevan Arts Council"),
    ("Estevan Legion Br. 60", "Royal Canadian Legion Br. 60"),
]
for raw_venue, expected_clean in expected_estevan_venues:
    clean_v, resolved_m = normalize_venue_and_municipality(location=raw_venue)
    assert clean_v == expected_clean, f"Expected {expected_clean}, got {clean_v}"
    assert resolved_m == "Estevan", f"Expected Estevan for {raw_venue}, got {resolved_m}"

for town in ("Estevan", "Weyburn", "Macoun", "Bienfait", "Carlyle", "Oxbow", "Lampman", "Midale", "Stoughton", "Carnduff", "Alameda"):
    _, resolved = normalize_venue_and_municipality(location=f"{town} Community Hall")
    assert resolved == town, f"Expected {town}, got {resolved}"

assert normalize_venue_and_municipality(location="Ocean Man Cultural Grounds") == ("Ocean Man Cultural Grounds", "Ocean Man First Nation")
assert normalize_venue_and_municipality(location="Pheasant Rump Nakota Community Hall") == ("Pheasant Rump Nakota Community Hall", "Pheasant Rump Nakota First Nation")
assert normalize_venue_and_municipality(location="Bear Claw Casino & Hotel") == ("Bear Claw Casino & Hotel", "White Bear First Nations")
assert normalize_venue_and_municipality(location="Bear Claw Cultural Grounds") == ("Bear Claw Cultural Grounds", "White Bear First Nations")
assert normalize_venue_and_municipality(location="Carlyle Lake Recreation Hall") == ("Carlyle Lake Recreation Hall", "White Bear First Nations")

# 3. Local HTTP fixtures for all 4 collector patterns + unchanged cache + circuit breaker
events_html = """
<html><body>
  <article class="event-card"><h3>Souris Valley Cultural Gala</h3><time datetime="2028-02-10T19:00">2028-02-10</time><span class="venue">Souris Valley Museum</span></article>
  <article class="event-card"><h3>Facility Rental Rates & Fee Schedule</h3><time datetime="2028-02-11T09:00">2028-02-11</time><span>City of Estevan</span></article>
</body></html>
"""
news_html = """
<html><body>
  <article class="news-card"><h3>City Council Regular Meeting</h3><time datetime="2028-02-14T17:00">2028-02-14</time><span class="venue">Estevan City Hall</span></article>
  <article class="news-card"><h3>Pool Admission Policy Handbook</h3><time datetime="2028-02-14T08:00">2028-02-14</time><span>Access Communications Aquatic Centre</span></article>
</body></html>
"""
ice_html = """
<html><body><table>
  <tr><td>Public Skating</td><td>Power Dodge Arena</td><td>2028-02-15</td><td>6:00 PM - 7:30 PM</td></tr>
  <tr><td>Adult Shinny</td><td>Affinity Place</td><td>2028-02-16</td><td>12:00 PM - 1:00 PM</td></tr>
  <tr><td>Private Ice Rental</td><td>Power Dodge Arena</td><td>2028-02-16</td><td>8:00 PM - 9:30 PM</td></tr>
</table></body></html>
"""
aquatic_html = """
<html><body><table>
  <tr><td>Public Swim</td><td>Access Communications Aquatic Centre</td><td>2028-02-17</td><td>1:00 PM - 3:00 PM</td></tr>
  <tr><td>Family Swim</td><td>Access Communications Aquatic Centre</td><td>2028-02-18</td><td>2:00 PM - 4:00 PM</td></tr>
  <tr><td>Lane Swim</td><td>Access Communications Aquatic Centre</td><td>2028-02-19</td><td>7:00 AM - 8:30 AM</td></tr>
  <tr><td>Pool Maintenance Closure</td><td>Access Communications Aquatic Centre</td><td>2028-02-20</td><td>8:00 AM - 12:00 PM</td></tr>
</table></body></html>
"""
fitness_html = """
<html><body><table>
  <tr><td>Drop-In Fitness</td><td>Estevan Leisure Centre</td><td>2028-02-21</td><td>5:30 PM - 6:30 PM</td></tr>
  <tr><td>Private Room Rental</td><td>Estevan Leisure Centre</td><td>2028-02-21</td><td>7:00 PM - 9:00 PM</td></tr>
</table></body></html>
"""
hockeytech_json = json.dumps({
    "SiteKit": {
        "Schedule": [
            {
                "game_id": "sjhl-901",
                "date_played": "2028-02-22",
                "schedule_time": "7:00 pm",
                "home_team_name": "Estevan Bruins",
                "visiting_team_name": "Weyburn Red Wings",
                "venue_name": "Affinity Place",
                "league_name": "SJHL",
            },
            {
                "game_id": "sjhl-902",
                "date_played": "2028-02-24",
                "schedule_time": "7:00 pm",
                "home_team_name": "Weyburn Red Wings",
                "visiting_team_name": "Estevan Bruins",
                "venue_name": "Whitecap Resources Centre",
                "league_name": "SJHL",
            },
        ]
    }
})
regional_hub_html = """
<html><head>
<script type="application/ld+json">
[
  {
    "@context": "https://schema.org",
    "@type": "Event",
    "name": "Orpheum Classic Film Night",
    "startDate": "2028-03-02T19:30",
    "location": {"@type": "Place", "name": "Orpheum Theatre"}
  },
  {
    "@context": "https://schema.org",
    "@type": "Event",
    "name": "Carlyle Community Pancake Breakfast",
    "startDate": "2028-03-03T08:30",
    "location": {"@type": "Place", "name": "Carlyle Memorial Hall", "address": {"addressLocality": "Carlyle", "addressRegion": "SK"}}
  }
]
</script>
</head><body>
  <article class="event-card">
    <h3>Macoun Heritage Supper</h3>
    <time datetime="2028-03-04T17:30">2028-03-04</time>
    <span class="location">Macoun Memorial Hall</span>
  </article>
  <article class="event-card">
    <h3>Oxbow Winter Curling Mixer</h3>
    <time datetime="2028-03-05T14:00">2028-03-05</time>
    <span class="municipality">Oxbow</span>
  </article>
  <article class="event-card">
    <h3>Ocean Man Elders Tea</h3>
    <time datetime="2028-03-06T13:00">2028-03-06</time>
    <span class="location">Ocean Man Community Hall</span>
  </article>
  <article class="event-card">
    <h3>White Bear Lake Winter Gathering</h3>
    <time datetime="2028-03-07T15:00">2028-03-07</time>
    <span class="location">Carlyle Lake Recreation Centre</span>
  </article>
</body></html>
"""
library_page_html = '<html><body><a href="/files/Carlyle-Feb-2028-Calendar.pdf">Carlyle Library Program Calendar PDF</a></body></html>'
library_pdf_bytes = build_test_pdf([
    "February 2028 Carlyle Public Library",
    "Feb 12 10:30 AM - 11:30 AM Family Storytime",
], compress=True)
rec_pdf_bytes = build_test_pdf([
    "February 2028 Access Communications Aquatic Centre",
    "Feb 19 1:00 PM - 3:00 PM Family Swim",
    "Feb 19 5:00 PM - 6:00 PM Private Pool Rental",
], compress=True)
legion_ics = "\\r\\n".join([
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:legion-br60-2028",
    "DTSTART:20280310T180000",
    "SUMMARY:Friday Chase the Ace",
    "LOCATION:Estevan Legion Br. 60",
    "END:VEVENT",
    "END:VCALENDAR",
])
church_ics = "\\r\\n".join([
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:bienfait-community-2028",
    "DTSTART:20280312T173000",
    "SUMMARY:Bienfait Community Supper",
    "LOCATION:Bienfait Legion",
    "END:VEVENT",
    "END:VCALENDAR",
])

hits = {"legion": 0, "church": 0, "broken": 0}

class FourPatternHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        del format, args

    def do_GET(self):
        if self.path == "/robots.txt":
            body, ctype = b"User-agent: *\\nAllow: /\\n", "text/plain"
        elif self.path == "/events/":
            body, ctype = events_html.encode("utf-8"), "text/html"
        elif self.path == "/news-room/":
            body, ctype = news_html.encode("utf-8"), "text/html"
        elif self.path == "/ice-schedule/":
            body, ctype = ice_html.encode("utf-8"), "text/html"
        elif self.path == "/aquatic-schedule/":
            body, ctype = aquatic_html.encode("utf-8"), "text/html"
        elif self.path == "/fitness-schedule/":
            body, ctype = fitness_html.encode("utf-8"), "text/html"
        elif self.path == "/hockeytech/schedule.json":
            body, ctype = hockeytech_json.encode("utf-8"), "application/json"
        elif self.path == "/regional-hub":
            body, ctype = regional_hub_html.encode("utf-8"), "text/html"
        elif self.path == "/library/carlyle":
            body, ctype = library_page_html.encode("utf-8"), "text/html"
        elif self.path == "/files/Carlyle-Feb-2028-Calendar.pdf":
            body, ctype = library_pdf_bytes, "application/pdf"
        elif self.path == "/files/Estevan-Aquatics-Feb-2028.pdf":
            body, ctype = rec_pdf_bytes, "application/pdf"
        elif self.path == "/legion.ics":
            hits["legion"] += 1
            if self.headers.get("If-None-Match") == '"legion-v1"':
                self.send_response(304)
                self.send_header("ETag", '"legion-v1"')
                self.end_headers()
                return
            body = legion_ics.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/calendar")
            self.send_header("ETag", '"legion-v1"')
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        elif self.path == "/church-no-etag.ics":
            hits["church"] += 1
            body, ctype = church_ics.encode("utf-8"), "text/calendar"
        elif self.path == "/broken-feed.ics":
            hits["broken"] += 1
            self.send_response(500)
            self.end_headers()
            return
        else:
            self.send_response(404)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FourPatternHandler)
port = srv.server_port
thread = threading.Thread(target=srv.serve_forever, daemon=True)
thread.start()

try:
    base_url = f"http://127.0.0.1:{port}"
    with tempfile.TemporaryDirectory() as tmp_dir:
        cache_file = os.path.join(tmp_dir, "http-cache.json")
        health_file = os.path.join(tmp_dir, "health.json")
        cfg_all_path = os.path.join(tmp_dir, "all-patterns.json")
        cfg_cb_path = os.path.join(tmp_dir, "circuit-breaker.json")

        cfg_all = {
            "sources": [
                {
                    "source_id": "estevan-ca-multi",
                    "name": "City of Estevan Multi-Route",
                    "municipality": "Estevan",
                    "format": "estevan_ca",
                    "feed_url": f"{base_url}",
                    "routes": ["/events/", "/news-room/", "/ice-schedule/", "/aquatic-schedule/", "/fitness-schedule/"],
                    "enabled": True,
                },
                {
                    "source_id": "estevan-bruins-sjhl",
                    "name": "SJHL Schedule API",
                    "municipality": "Estevan",
                    "format": "schedule_api",
                    "provider": "hockeytech",
                    "feed_url": f"{base_url}/hockeytech/schedule.json",
                    "enabled": True,
                },
                {
                    "source_id": "explore-se-sask-hub",
                    "name": "Explore SE Sask Hub",
                    "municipality": "",
                    "format": "regional_hub",
                    "feed_url": f"{base_url}/regional-hub",
                    "enabled": True,
                },
                {
                    "source_id": "carlyle-library-pdf",
                    "name": "Carlyle Branch PDF",
                    "municipality": "",
                    "format": "pdf_schedule",
                    "feed_url": f"{base_url}/library/carlyle",
                    "enabled": True,
                },
                {
                    "source_id": "estevan-rec-pdf",
                    "name": "Estevan Aquatic Rec PDF",
                    "municipality": "Estevan",
                    "format": "pdf_schedule",
                    "public_only": True,
                    "feed_url": f"{base_url}/files/Estevan-Aquatics-Feb-2028.pdf",
                    "enabled": True,
                },
                {
                    "source_id": "legion-ics-feed",
                    "name": "Legion Br 60 ICS",
                    "municipality": "Estevan",
                    "format": "ics_feed",
                    "feed_url": f"{base_url}/legion.ics",
                    "enabled": True,
                },
                {
                    "source_id": "church-no-etag-ics",
                    "name": "Church Community ICS",
                    "municipality": "",
                    "format": "ics_feed",
                    "feed_url": f"{base_url}/church-no-etag.ics",
                    "enabled": True,
                },
            ]
        }
        with open(cfg_all_path, "w", encoding="utf-8") as fh:
            json.dump(cfg_all, fh)

        # Dry run #1: collect all 4 patterns
        buf1 = io.StringIO()
        with redirect_stdout(buf1):
            rc1 = run_collection(dry_run=True, sources_config=cfg_all_path, cache_path=cache_file, health_path=health_file)
        assert rc1 == 0
        run1 = json.loads(buf1.getvalue())

        events_by_source = {}
        for ev in run1["events"]:
            events_by_source.setdefault(ev["source_name"], []).append(ev)

        # Check Pattern 1a (City of Estevan routes)
        estevan_ca_titles = {ev["title"] for ev in events_by_source["City of Estevan Multi-Route"]}
        assert estevan_ca_titles == {
            "Souris Valley Cultural Gala",
            "City Council Regular Meeting",
            "Public Skating",
            "Adult Shinny",
            "Public Swim",
            "Family Swim",
            "Lane Swim",
            "Drop-In Fitness",
        }, f"Unexpected estevan_ca titles: {estevan_ca_titles}"
        for ev in events_by_source["City of Estevan Multi-Route"]:
            assert ev["municipality"] == "Estevan"
        fitness_ev = next(ev for ev in events_by_source["City of Estevan Multi-Route"] if ev["title"] == "Drop-In Fitness")
        assert fitness_ev["category"] == "Sports"

        # Check Pattern 1b (HockeyTech SJHL schedule)
        sjhl_events = events_by_source["SJHL Schedule API"]
        assert len(sjhl_events) == 2
        bruins_home = next(ev for ev in sjhl_events if ev["location"] == "Affinity Place")
        assert bruins_home["title"] == "Estevan Bruins vs. Weyburn Red Wings"
        assert bruins_home["municipality"] == "Estevan"
        assert bruins_home["category"] == "Sports"
        wings_home = next(ev for ev in sjhl_events if ev["location"] == "Whitecap Resources Centre")
        assert wings_home["municipality"] == "Weyburn"
        assert wings_home["category"] == "Sports"

        # Check Pattern 2 (Regional multi-town routing)
        hub_map = {ev["title"]: ev["municipality"] for ev in events_by_source["Explore SE Sask Hub"]}
        assert hub_map == {
            "Orpheum Classic Film Night": "Estevan",
            "Carlyle Community Pancake Breakfast": "Carlyle",
            "Macoun Heritage Supper": "Macoun",
            "Oxbow Winter Curling Mixer": "Oxbow",
            "Ocean Man Elders Tea": "Ocean Man First Nation",
            "White Bear Lake Winter Gathering": "White Bear First Nations",
        }, f"Unexpected hub routing: {hub_map}"

        # Check Pattern 3 (Library + public-only municipal rec PDF preserving raw source_meta)
        carlyle_pdf_events = events_by_source["Carlyle Branch PDF"]
        assert len(carlyle_pdf_events) == 1
        assert carlyle_pdf_events[0]["municipality"] == "Carlyle"
        assert carlyle_pdf_events[0]["location"] == "Carlyle Public Library"
        carlyle_raw = json.loads(carlyle_pdf_events[0]["raw_payload_json"])
        assert carlyle_raw["source_meta"]["pdf_url"].endswith("Carlyle-Feb-2028-Calendar.pdf")
        assert carlyle_raw["source_meta"]["pdf_backend"] in ("pypdf", "pdfplumber", "stdlib_flate")
        assert "Family Storytime" in carlyle_raw["source_meta"]["raw_line"]

        rec_pdf_events = events_by_source["Estevan Aquatic Rec PDF"]
        assert len(rec_pdf_events) == 1 and rec_pdf_events[0]["title"] == "Family Swim"
        assert rec_pdf_events[0]["location"] == "Access Communications Aquatic Centre"
        assert rec_pdf_events[0]["municipality"] == "Estevan"

        # Check Pattern 4 (ICS events normalized cleanly)
        legion_ev = events_by_source["Legion Br 60 ICS"][0]
        assert legion_ev["location"] == "Royal Canadian Legion Br. 60"
        assert legion_ev["municipality"] == "Estevan"
        church_ev = events_by_source["Church Community ICS"][0]
        assert church_ev["location"] == "Bienfait Legion"
        assert church_ev["municipality"] == "Bienfait"

        # Re-run unchanged ICS feeds directly via cfg with only the 2 ICS feeds:
        # legion.ics -> HTTP 304; church-no-etag.ics -> HTTP 200 identical SHA-256 -> both skipped!
        cfg_cb = {
            "sources": [
                {
                    "source_id": "legion-ics-feed",
                    "name": "Legion Br 60 ICS",
                    "municipality": "Estevan",
                    "format": "ics_feed",
                    "feed_url": f"{base_url}/legion.ics",
                    "enabled": True,
                },
                {
                    "source_id": "church-no-etag-ics",
                    "name": "Church Community ICS",
                    "municipality": "",
                    "format": "ics_feed",
                    "feed_url": f"{base_url}/church-no-etag.ics",
                    "enabled": True,
                },
                {
                    "source_id": "broken-ics-feed",
                    "name": "Broken ICS Feed",
                    "municipality": "Estevan",
                    "format": "ics_feed",
                    "feed_url": f"{base_url}/broken-feed.ics",
                    "enabled": True,
                },
            ]
        }
        with open(cfg_cb_path, "w", encoding="utf-8") as fh:
            json.dump(cfg_cb, fh)

        for expected_failures in (1, 2, 3):
            cb_buf = io.StringIO()
            with redirect_stdout(cb_buf):
                rc_err = run_collection(dry_run=True, sources_config=cfg_cb_path, cache_path=cache_file, health_path=health_file)
            assert rc_err == 1
            cb_out = json.loads(cb_buf.getvalue())
            rep_map = {r["source_id"]: r for r in cb_out["sources"]}
            assert rep_map["legion-ics-feed"]["status"] == "unchanged"
            assert rep_map["church-no-etag-ics"]["status"] == "unchanged"
            assert rep_map["broken-ics-feed"]["status"] == "error"
            assert rep_map["broken-ics-feed"]["consecutive_failures"] == expected_failures
            assert rep_map["broken-ics-feed"]["paused"] is (expected_failures == 3)

        assert hits["broken"] == 3

        # Run 4th time: broken-ics-feed MUST be paused by circuit breaker (zero HTTP hits!) and run exits cleanly (0)
        cb_buf4 = io.StringIO()
        with redirect_stdout(cb_buf4):
            rc4 = run_collection(dry_run=True, sources_config=cfg_cb_path, cache_path=cache_file, health_path=health_file)
        assert rc4 == 0, f"Expected exit 0 when broken source is paused cleanly, got {rc4}"
        assert hits["broken"] == 3, "Paused source must not be fetched again"
        cb_out4 = json.loads(cb_buf4.getvalue())
        rep_map4 = {r["source_id"]: r for r in cb_out4["sources"]}
        assert rep_map4["broken-ics-feed"]["status"] == "paused"
        assert rep_map4["legion-ics-feed"]["status"] == "unchanged"

        # Verify tracker persisted state on disk
        tracker = SourceHealthTracker(state_path=health_file)
        assert tracker.is_paused("broken-ics-feed") is True
        assert tracker.is_paused("legion-ics-feed") is False

        print(json.dumps({"sample_events": [bruins_home, carlyle_pdf_events[0], next(ev for ev in events_by_source["Explore SE Sask Hub"] if ev["title"] == "White Bear Lake Winter Gathering"), legion_ev]}))
finally:
    srv.shutdown()
    srv.server_close()
`;

  const pyRes = await execFileAsync('python', ['-c', script], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
  const parsedOut = JSON.parse(pyRes.stdout.trim());
  assert.equal(parsedOut.sample_events.length, 4);

  // End-to-end ingest check across representative events from all 4 patterns
  const ingestRes = await fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Ingest-Key': INGEST_KEY },
    body: JSON.stringify({ events: parsedOut.sample_events }),
  });
  assert.equal(ingestRes.status, 200);
  const ingestBody = await ingestRes.json();
  assert.equal(ingestBody.created, 4);

  const insertedWb = getEvent(ingestBody.results[2].id);
  assert.equal(insertedWb.municipality, 'White Bear First Nations');
  const insertedPdf = getEvent(ingestBody.results[1].id);
  assert.equal(insertedPdf.municipality, 'Carlyle');
  assert.ok(insertedPdf.raw_payload_json.includes('Carlyle-Feb-2028-Calendar.pdf'));
});

test('strict priority status detection prevents false-positive cancelled on cancellation policy boilerplate', async () => {
  const { extractEventStatus } = await import('../services/ingestion.js');

  const artsCouncilBoilerplate =
    'Explore acrylic layering and palette knife textures in this beginner-friendly evening class. '
    + 'Cancellation: If a class is cancelled due to insufficient registration, a full refund will be issued. '
    + 'Please provide 48 hours notice prior to class for participant cancellations.';

  // 1. Node-side extractEventStatus verification
  assert.deepEqual(
    extractEventStatus('Adult Acrylic Landscape Class', artsCouncilBoilerplate),
    { event_status: 'scheduled', title: 'Adult Acrylic Landscape Class' },
  );
  assert.deepEqual(
    extractEventStatus(
      'Watercolour Workshop',
      'Cancellation policy: No refunds within 48 hours of start time. If a workshop is cancelled due to weather, a credit towards a future session is provided.',
    ),
    { event_status: 'scheduled', title: 'Watercolour Workshop' },
  );
  assert.deepEqual(
    extractEventStatus('[CANCELLED] Pottery Night', artsCouncilBoilerplate),
    { event_status: 'cancelled', title: 'Pottery Night' },
  );
  assert.deepEqual(
    extractEventStatus('Spring Workshop - Cancelled', artsCouncilBoilerplate),
    { event_status: 'cancelled', title: 'Spring Workshop' },
  );
  assert.deepEqual(
    extractEventStatus('Community Choir (Postponed)', ''),
    { event_status: 'postponed', title: 'Community Choir' },
  );
  assert.deepEqual(
    extractEventStatus('Pottery Studio Evening', '', 'https://schema.org/EventCancelled'),
    { event_status: 'cancelled', title: 'Pottery Studio Evening' },
  );
  assert.deepEqual(
    extractEventStatus(
      'Civic Youth Night',
      `${artsCouncilBoilerplate}\nPlease note: this event has been cancelled due to storm warnings.`,
    ),
    { event_status: 'cancelled', title: 'Civic Youth Night' },
  );

  // 2. Python filters + normalizer + JSON-LD / ICS parsers verification
  const pyStatusScript = `
from python_scraper.filters import extract_event_status
from python_scraper.normalizer import normalize_event
from python_scraper.parsers import parse_ics_events, parse_jsonld_events

boilerplate = ${JSON.stringify(artsCouncilBoilerplate)}

# Estevan Arts Council boilerplate stays scheduled
assert extract_event_status("Adult Acrylic Landscape Class", boilerplate) == ("scheduled", "Adult Acrylic Landscape Class")
norm_bp = normalize_event(
    {
        "title": "Adult Acrylic Landscape Class",
        "description": boilerplate,
        "start_time": "2028-04-12T18:30",
        "location": "Estevan Arts Council",
        "municipality": "Estevan",
        "source_url": "https://estevanartscouncil.org/event/acrylic-1",
    },
    source_name="Estevan Arts Council Events",
)
assert norm_bp["event_status"] == "scheduled", f"False-positive status: {norm_bp['event_status']}"

# Structured Schema.org EventCancelled & iCalendar STATUS:CANCELLED take top priority
jsonld_html = '''
<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "Event",
  "name": "Gallery Opening Reception",
  "eventStatus": "https://schema.org/EventCancelled",
  "startDate": "2028-04-15T19:00",
  "location": {"@type": "Place", "name": "Estevan Art Gallery & Museum"}
}
</script>
'''
jsonld_items = parse_jsonld_events(jsonld_html, "https://example.org/events")
assert len(jsonld_items) == 1 and jsonld_items[0]["event_status"] == "cancelled"
assert normalize_event(jsonld_items[0], source_name="Arts Feed")["event_status"] == "cancelled"

ics_text = "\\r\\n".join([
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:ics-cancelled-1",
    "SUMMARY:Outdoor Concert",
    "STATUS:CANCELLED",
    "DTSTART:20280420T190000",
    "LOCATION:Souris Valley Museum",
    "END:VEVENT",
    "END:VCALENDAR",
])
ics_items = parse_ics_events(ics_text, "https://example.org/events.ics")
assert len(ics_items) == 1 and ics_items[0]["event_status"] == "cancelled"
assert normalize_event(ics_items[0], source_name="ICS Feed")["event_status"] == "cancelled"

# Title marker cases (prefix & suffix, even when structured_status defaults to EventScheduled)
assert extract_event_status("[CANCELLED] Evening Sketch Club", boilerplate, "EventScheduled") == ("cancelled", "Evening Sketch Club")
assert extract_event_status("CANCELLED: Youth Choir", "") == ("cancelled", "Youth Choir")
assert extract_event_status("Printmaking Class - Cancelled", boilerplate) == ("cancelled", "Printmaking Class")
assert extract_event_status("Sculpture Workshop (Postponed)", "") == ("postponed", "Sculpture Workshop")

# Active-tense description notice triggers even alongside policy footer
active_notice_desc = f"{boilerplate}\\nUpdate: Class is cancelled tonight due to power outage."
assert extract_event_status("Sculpture Open Studio", active_notice_desc) == ("cancelled", "Sculpture Open Studio")

print("status-priority-ok")
`;

  const { stdout } = await execFileAsync('python', ['-c', pyStatusScript], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.match(stdout, /status-priority-ok/);

  // 3. End-to-end POST /api/ingest check confirming boilerplate stays scheduled while structured/title cancelled persist cleanly
  const statusIngestRes = await fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Ingest-Key': INGEST_KEY },
    body: JSON.stringify({
      events: [
        {
          title: 'Adult Acrylic Landscape Class',
          description: artsCouncilBoilerplate,
          start_time: '2028-04-12T18:30',
          municipality: 'Estevan',
          location: 'Estevan Arts Council',
          source_name: 'Estevan Arts Council Events',
          source_url: 'https://estevanartscouncil.org/event/acrylic-status-test',
        },
        {
          title: '[CANCELLED] Oil Pastel Class',
          description: artsCouncilBoilerplate,
          start_time: '2028-04-13T18:30',
          municipality: 'Estevan',
          location: 'Estevan Arts Council',
          source_name: 'Estevan Arts Council Events',
          source_url: 'https://estevanartscouncil.org/event/pastel-status-test',
        },
      ],
    }),
  });
  assert.equal(statusIngestRes.status, 200);
  const statusIngestBody = await statusIngestRes.json();
  assert.equal(statusIngestBody.created, 2);
  assert.equal(getEvent(statusIngestBody.results[0].id).event_status, 'scheduled');
  assert.equal(getEvent(statusIngestBody.results[1].id).event_status, 'cancelled');
  assert.equal(getEvent(statusIngestBody.results[1].id).title, 'Oil Pastel Class');
});

test('import history schema migration, skipped_details_json capture, 200-entry cap, and GET /api/imports parsing', async () => {
  const { createApp } = await import('../server.js');

  // 1. Safe idempotent migration adds skipped_details_json to a pre-existing scrape_runs table without it
  const legacyRunsDbPath = join(directory, 'legacy-runs.db');
  const legacyRunsDb = new DatabaseSync(legacyRunsDbPath);
  legacyRunsDb.exec(`
    CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      start_time TEXT NOT NULL,
      category TEXT DEFAULT 'Community',
      source_name TEXT NOT NULL,
      source_url TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
    );
    CREATE TABLE scrape_runs (
      id INTEGER PRIMARY KEY,
      source_name TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      added INTEGER DEFAULT 0,
      updated INTEGER DEFAULT 0,
      skipped INTEGER DEFAULT 0,
      error TEXT
    );
    INSERT INTO scrape_runs (id, source_name, started_at, finished_at, added, updated, skipped)
    VALUES (1, 'Legacy Feed', '2026-01-01T00:00:00Z', '2026-01-01T00:01:00Z', 2, 0, 1);
    PRAGMA user_version = 3;
  `);
  legacyRunsDb.close();

  const migrateRunsScript = `
    import { db, ensureImportHistorySchema } from './db.js';
    const first = ensureImportHistorySchema(db);
    const second = ensureImportHistorySchema(db);
    const cols = new Set(db.prepare('PRAGMA table_info(scrape_runs)').all().map(c => c.name));
    const row = db.prepare('SELECT id, source_name, skipped_details_json FROM scrape_runs WHERE id = 1').get();
    console.log(JSON.stringify({ first, second, hasCol: cols.has('skipped_details_json'), row }));
    db.close();
  `;
  const { stdout: migOut } = await execFileAsync(
    process.execPath,
    ['--input-type=module', '-e', migrateRunsScript],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, DATABASE_PATH: legacyRunsDbPath },
    },
  );
  const migSummary = JSON.parse(migOut);
  assert.equal(migSummary.first, true);
  assert.equal(migSummary.second, false);
  assert.equal(migSummary.hasCol, true);
  assert.equal(migSummary.row.source_name, 'Legacy Feed');
  assert.equal(migSummary.row.skipped_details_json, null);

  // 2. Post mixed batch via /api/ingest (new event, unchanged duplicate, past event, missing start_time, validation error)
  // and verify skipped_details_json + GET /api/imports output using an isolated app instance
  const isolatedServer = createApp({
    adminPassword: 'imports-test-password',
    sessionSecret: 'imports-test-session-secret',
    ingestApiKey: INGEST_KEY,
  }).listen(0, '127.0.0.1');
  await new Promise(resolve => isolatedServer.once('listening', resolve));
  const isoBase = `http://127.0.0.1:${isolatedServer.address().port}`;
  try {
    const loginRes = await fetch(`${isoBase}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'imports-test-password' }),
    });
    assert.equal(loginRes.status, 200);
    const isoCookie = loginRes.headers.get('set-cookie').split(';')[0];

    const seedEvent = {
      title: 'Estevan Civic Heritage Talk',
      description: 'Public heritage presentation.',
      start_time: '2028-06-14T19:00',
      municipality: 'Estevan',
      location: 'Souris Valley Museum',
      source_name: 'Skipped Details Test Feed',
      source_url: 'https://example.org/se-sk/heritage-talk',
      external_uid: 'skipped-details-heritage-1',
    };
    const firstRes = await fetch(`${isoBase}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ingest-Key': INGEST_KEY },
      body: JSON.stringify({ events: [seedEvent] }),
    });
    assert.equal(firstRes.status, 200);
    assert.equal((await firstRes.json()).created, 1);

    // Mixed batch with 4 skipped items
    const mixedRes = await fetch(`${isoBase}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ingest-Key': INGEST_KEY },
      body: JSON.stringify({
        events: [
          seedEvent,
          {
            title: 'Old 2020 Pancake Breakfast',
            start_time: '2020-06-01T09:00',
            municipality: 'Bienfait',
            source_name: 'Skipped Details Test Feed',
            source_url: 'https://example.org/se-sk/old-pancake',
          },
          {
            title: 'Unscheduled Mystery Notice',
            municipality: 'Macoun',
            source_name: 'Skipped Details Test Feed',
            source_url: 'https://example.org/se-sk/no-date',
          },
          {
            title: 'Reversed Clock Workshop',
            start_time: '2028-06-20T18:00',
            end_time: '2028-06-20T16:00',
            municipality: 'Estevan',
            source_name: 'Skipped Details Test Feed',
            source_url: 'https://example.org/se-sk/reversed-clock',
          },
        ],
      }),
    });
    assert.equal(mixedRes.status, 200);
    const mixedBody = await mixedRes.json();
    assert.equal(mixedBody.unchanged, 1);
    assert.equal(mixedBody.filtered, 2);
    assert.equal(mixedBody.errors.length, 1);
    assert.equal(mixedBody.skipped_details.length, 4);

    // Verify GET /api/imports parses skipped_details from skipped_details_json
    const importsRes = await fetch(`${isoBase}/api/imports`, {
      headers: { Cookie: isoCookie },
    });
    assert.equal(importsRes.status, 200);
    const importsData = await importsRes.json();
    const targetRun = importsData.runs.find(
      run => run.source_name === 'Skipped Details Test Feed' && Number(run.skipped) === 4,
    );
    assert.ok(targetRun, 'Expected Skipped Details Test Feed run in /api/imports');
    assert.ok(typeof targetRun.skipped_details_json === 'string' && targetRun.skipped_details_json.length > 0);
    assert.deepEqual(
      targetRun.skipped_details.map(item => ({ title: item.title, reason: item.reason, source_url: item.source_url })),
      [
        {
          title: 'Estevan Civic Heritage Talk',
          reason: 'duplicate_unchanged',
          source_url: 'https://example.org/se-sk/heritage-talk',
        },
        {
          title: 'Old 2020 Pancake Breakfast',
          reason: 'filtered_past',
          source_url: 'https://example.org/se-sk/old-pancake',
        },
        {
          title: 'Unscheduled Mystery Notice',
          reason: 'missing_start_date',
          source_url: 'https://example.org/se-sk/no-date',
        },
        {
          title: 'Reversed Clock Workshop',
          reason: 'validation_error',
          source_url: 'https://example.org/se-sk/reversed-clock',
        },
      ],
    );

    // 3. Verify 200-entry cap keeps skipped_details_json lightweight on large skipped batches
    const bulkPastEvents = Array.from({ length: 215 }, (_, idx) => ({
      title: `Capped Past Item ${idx + 1}`,
      start_time: '2020-01-15T10:00',
      source_name: 'Cap Verification Feed',
      source_url: `https://example.org/se-sk/past-${idx + 1}`,
    }));
    const cappedRes = await fetch(`${isoBase}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ingest-Key': INGEST_KEY },
      body: JSON.stringify({ events: bulkPastEvents }),
    });
    assert.equal(cappedRes.status, 200);
    const importsAfterCap = await (await fetch(`${isoBase}/api/imports`, {
      headers: { Cookie: isoCookie },
    })).json();
    const cappedRun = importsAfterCap.runs.find(run => run.source_name === 'Cap Verification Feed');
    assert.ok(cappedRun);
    assert.equal(cappedRun.skipped, 215);
    assert.equal(cappedRun.skipped_details.length, 200);
    assert.equal(cappedRun.skipped_details[0].title, 'Capped Past Item 1');
    assert.equal(cappedRun.skipped_details[199].title, 'Capped Past Item 200');
  } finally {
    await new Promise(resolve => isolatedServer.close(resolve));
  }
});

test('universal 3-layer HTML extraction: calendar widgets, plain-text lists, noise filtering, and hybrid dedup merge', async () => {
  const pyScript = `
import http.server
import json
import threading
from datetime import datetime

from python_scraper.fetcher import PoliteFetcher
from python_scraper.filters import is_noise_or_non_event, keep_event
from python_scraper.normalizer import normalize_event
from python_scraper.parsers import (
    REGINA_TZ,
    extract_layered_html_events,
    parse_html_calendar_widgets,
    parse_plaintext_events,
)
from python_scraper.sources import FeedSource

ref_now = datetime(2026, 12, 2, 9, 0, tzinfo=REGINA_TZ)

# 1. Noise filter checks
assert is_noise_or_non_event("Advertise your event here")[0] is True
assert is_noise_or_non_event("No upcoming events")[0] is True
assert is_noise_or_non_event("Garbage & Recycling Pickup")[0] is True
assert is_noise_or_non_event("Town Office Closed for Holiday")[0] is True
assert is_noise_or_non_event("Property Tax Payment Deadline")[0] is True
assert is_noise_or_non_event("Town Council Public Hearing")[0] is False
assert is_noise_or_non_event("Community Cleanup Day")[0] is False

# 2. Custom HTML calendar grid + list table fixture (Midale/Carlyle style) with nav/footer noise ignored
widget_html = """
<html><body>
  <nav><ul><li>Dec 18: Nav Bar Quick Link</li><li>Advertise your event here</li></ul></nav>
  <header class="site-header"><a href="/dec25">Dec 25: Site Header Promo</a></header>
  <main>
    <table class="calendar-month">
      <caption>January 2028</caption>
      <tr><th>Sun</th><th>Mon</th><th>Tue</th><th>Wed</th><th>Thu</th><th>Fri</th><th>Sat</th></tr>
      <tr>
        <td class="day"><span>9</span></td>
        <td class="day"><span>10</span><a href="/events/council-jan">Town Council Meeting - 7:00 PM</a></td>
        <td class="day"><span>11</span><a href="/events/trash">Garbage Collection</a></td>
        <td class="day"><span>12</span><a href="/events/skating">Public Skating 6:00 PM - 8:00 PM at Carlyle Arena</a></td>
      </tr>
    </table>
    <table class="upcoming-table">
      <tr><td>2028-01-20</td><td>Midale Curling Bonspiel</td><td>5:00 PM</td><td>Midale Arena</td></tr>
      <tr><td>2028-01-22</td><td>Office Closure - Stat Holiday</td><td>9:00 AM</td><td>Town Office</td></tr>
    </table>
  </main>
  <footer><p>Dec 30: Footer Utility Tax Payment Deadline</p></footer>
</body></html>
"""
widget_events = parse_html_calendar_widgets(widget_html, "https://carlyle.example/calendar", reference_now=ref_now)
widget_titles = {ev["title"] for ev in widget_events}
assert widget_titles == {"Town Council Meeting", "Public Skating", "Midale Curling Bonspiel"}, f"Unexpected widget titles: {widget_titles}"
skating_ev = next(ev for ev in widget_events if ev["title"] == "Public Skating")
assert skating_ev["start_time"] == "2028-01-12T18:00"
assert skating_ev["end_time"] == "2028-01-12T20:00"
assert skating_ev["location"] == "Carlyle Arena"
assert skating_ev["municipality"] == "Carlyle"

# 3. Plain-text upcoming-events block (Lampman/Benson style) with bounded weekly recurring + noise/stale suppression
plaintext_html = """
<html><body>
  <nav class="main-menu"><a href="/home">Dec 15: Sidebar Navigation Item</a></nav>
  <aside id="sidebar"><p>Dec 14: Sidebar Ad</p></aside>
  <main>
    <h1>Upcoming Events</h1>
    <p>Dec 9: Council Meeting</p>
    <p>December 16, 6:30 PM - Next Council Meeting</p>
    <p>Wednesdays, 10:00 AM - Story Time at Lampman Library</p>
    <p>Jan 14, 7:00 PM - Winter Community Supper at Benson Hall</p>
    <p>Dec 10: Garbage &amp; Recycling Pickup</p>
    <p>Dec 24: Town Office Closed</p>
    <p>Dec 31: Property Tax Payment Deadline</p>
    <p>Advertise your event here</p>
    <p>No upcoming events</p>
    <p>Nov 5: Old Harvest Dinner</p>
    <p>Dec 12, 2020: Vintage Fair</p>
  </main>
  <footer><p>Dec 19: Footer Copyright Event</p></footer>
</body></html>
"""
plain_events = parse_plaintext_events(plaintext_html, "https://lampman.example/events", reference_now=ref_now)
plain_titles = [ev["title"] for ev in plain_events]
assert "Council Meeting" in plain_titles
assert "Next Council Meeting" in plain_titles
assert "Winter Community Supper" in plain_titles
for noisy in ("Garbage & Recycling Pickup", "Town Office Closed", "Property Tax Payment Deadline", "Old Harvest Dinner", "Vintage Fair", "Nav Bar Quick Link", "Sidebar Ad", "Footer Copyright Event"):
    assert all(noisy.lower() not in t.lower() for t in plain_titles), f"Noise leaked through: {noisy}"

council_Dec9 = next(ev for ev in plain_events if ev["title"] == "Council Meeting")
assert council_Dec9["start_time"].startswith("2026-12-09T")
council_Dec16 = next(ev for ev in plain_events if ev["title"] == "Next Council Meeting")
assert council_Dec16["start_time"] == "2026-12-16T18:30"
benson_Jan14 = next(ev for ev in plain_events if ev["title"] == "Winter Community Supper")
assert benson_Jan14["start_time"] == "2027-01-14T19:00"
assert benson_Jan14["municipality"] == "Benson"

story_times = [ev for ev in plain_events if ev["title"] == "Story Time"]
assert 1 <= len(story_times) <= 4, f"Expected 1..4 bounded weekly occurrences, got {len(story_times)}"
assert all(ev["location"] == "Lampman Library" for ev in story_times)
assert all(ev["municipality"] == "Lampman" for ev in story_times)
assert all(datetime.strptime(ev["start_time"][:10], "%Y-%m-%d").weekday() == 2 for ev in story_times)
assert all(ev["start_time"].endswith("T10:00") for ev in story_times)

# 4. Hybrid page: JSON-LD event ALSO rendered in HTML/plain-text PLUS an extra HTML-only event
hybrid_html = """
<html><head>
<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "Event",
  "identifier": "carlyle-jsonld-market-2028",
  "name": "Carlyle Winter Market",
  "description": "Structured indoor market listing.",
  "startDate": "2028-02-12T10:00:00-06:00",
  "endDate": "2028-02-12T15:00:00-06:00",
  "location": {"@type": "Place", "name": "Carlyle Memorial Hall", "address": {"addressLocality": "Carlyle", "addressRegion": "SK"}},
  "url": "https://carlyle.example/events/winter-market"
}
</script>
</head><body>
  <main>
    <div class="event-card"><h3>Carlyle Winter Market</h3><p>2028-02-12</p></div>
    <p>Feb 12, 2028 - Carlyle Winter Market</p>
    <p>2028-02-18, 7:00 PM - Extra Town Skating Night at Carlyle Arena</p>
    <p>2028-02-19: Garbage Collection</p>
  </main>
</body></html>
"""

class HybridHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        del format, args
    def do_GET(self):
        if self.path == "/robots.txt":
            body, ctype = b"User-agent: *\\nAllow: /\\n", "text/plain"
        elif self.path == "/hybrid.html":
            body, ctype = hybrid_html.encode("utf-8"), "text/html"
        else:
            self.send_response(404)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), HybridHandler)
port = srv.server_port
thread = threading.Thread(target=srv.serve_forever, daemon=True)
thread.start()
try:
    src = FeedSource(
        name="Town of Carlyle Feed",
        source_id="carlyle-hybrid-test",
        municipality="Carlyle",
        feed_url=f"http://127.0.0.1:{port}/hybrid.html",
        feed_type="auto",
        enabled=True,
    )
    collected = src.collect(PoliteFetcher(min_delay_seconds=0))
    normalized = [normalize_event(ev, source_name=src.NAME, external_source_id=src.SOURCE_ID) for ev in collected]
    kept = [ev for ev in normalized if keep_event(ev)[0]]
    titles = [ev["title"] for ev in kept]
    assert titles.count("Carlyle Winter Market") == 1, f"Structured JSON-LD event duplicated: {titles}"
    assert titles.count("Extra Town Skating Night") == 1, f"Extra HTML/plain-text event missed: {titles}"
    assert len(kept) == 2
    market = next(ev for ev in kept if ev["title"] == "Carlyle Winter Market")
    assert market["external_uid"] == "carlyle-jsonld-market-2028"
    assert market["start_time"] == "2028-02-12T10:00"
    skating = next(ev for ev in kept if ev["title"] == "Extra Town Skating Night")
    assert skating["start_time"] == "2028-02-18T19:00"
    assert skating["location"] == "Carlyle Arena"
    assert skating["municipality"] == "Carlyle"
    print(json.dumps({"events": kept}))
finally:
    srv.shutdown()
    srv.server_close()
`;

  const pyRes = await execFileAsync('python', ['-c', pyScript], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 2 * 1024 * 1024,
  });
  const parsed = JSON.parse(pyRes.stdout.trim());
  assert.equal(parsed.events.length, 2);

  // Verify end-to-end ingest stores layered events cleanly without duplicating
  const ingestRes = await fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Ingest-Key': INGEST_KEY },
    body: JSON.stringify({ events: parsed.events }),
  });
  assert.equal(ingestRes.status, 200);
  const ingestBody = await ingestRes.json();
  assert.equal(ingestBody.created, 2);
  assert.equal(ingestBody.errors.length, 0);
});

test('public deployment hardening: production secret guards, reverse-proxy trust, security headers, and safe example config', async () => {
  const { createApp, assertProductionSecrets, resolveTrustProxy } = await import('../server.js');
  const { readFileSync } = await import('node:fs');

  // 1. Secret guards reject missing, short, or placeholder credentials
  assert.throws(() => assertProductionSecrets({ adminPassword: '', sessionSecret: 'x'.repeat(32) }));
  assert.throws(() => assertProductionSecrets({ adminPassword: 'choose-a-long-private-password', sessionSecret: 'x'.repeat(32) }));
  assert.throws(() => assertProductionSecrets({ adminPassword: 'valid-strong-passphrase-1', sessionSecret: 'short' }));
  assert.throws(() => assertProductionSecrets({
    adminPassword: 'valid-strong-passphrase-1',
    sessionSecret: '0123456789abcdef0123456789abcdef',
    ingestApiKey: 'replace-with-random-ingest-api-key',
  }));
  assert.doesNotThrow(() => assertProductionSecrets({
    adminPassword: 'valid-strong-passphrase-1',
    sessionSecret: '0123456789abcdef0123456789abcdef',
  }));

  // Trust proxy helper defaults cleanly and avoids permissive boolean true
  assert.equal(resolveTrustProxy(undefined, true), 1);
  assert.equal(resolveTrustProxy(true, false), 1);
  assert.equal(resolveTrustProxy('false', true), false);

  // 2. Verify all sources.example.json entries are disabled and avoid blocked domains
  const exampleCfg = JSON.parse(
    readFileSync(join(repoRoot, 'python_scraper', 'sources', 'sources.example.json'), 'utf8'),
  );
  assert.ok(Array.isArray(exampleCfg.sources) && exampleCfg.sources.length >= 10);
  for (const entry of exampleCfg.sources) {
    assert.equal(entry.enabled, false, `Expected enabled=false on ${entry.source_id}`);
    assert.doesNotMatch(String(entry.feed_url || ''), /discoverestevan\.com|gwevents\.ca/i);
  }

  // 3. Spin up isolated production-mode Express app behind simulated HTTPS reverse proxy
  const prodApp = createApp({
    adminPassword: 'production-reviewer-passphrase-99',
    sessionSecret: 'prod-session-secret-0123456789abcdef0123456789',
    ingestApiKey: '',
    production: true,
    trustProxy: 1,
  });
  const prodServer = prodApp.listen(0, '127.0.0.1');
  await new Promise(resolve => prodServer.once('listening', resolve));
  const prodBase = `http://127.0.0.1:${prodServer.address().port}`;
  try {
    // Missing INGEST_API_KEY cleanly returns 503 rather than falling back to a default key
    const ingestDisabledRes = await fetch(`${prodBase}/api/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
        Origin: `https://127.0.0.1:${prodServer.address().port}`,
      },
      body: JSON.stringify({ events: [] }),
    });
    assert.equal(ingestDisabledRes.status, 503);
    assert.equal(ingestDisabledRes.headers.get('x-powered-by'), null);
    assert.equal(ingestDisabledRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(ingestDisabledRes.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.match(ingestDisabledRes.headers.get('content-security-policy') || '', /default-src/);

    // Reverse-proxied X-Forwarded-Proto: https matches Origin https://host cleanly
    const dupRes = await fetch(`${prodBase}/api/events/check-duplicate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-For': '203.0.113.45',
        Origin: `https://127.0.0.1:${prodServer.address().port}`,
      },
      body: JSON.stringify({ title: 'Hardening Probe', start_time: '2028-05-01T18:00' }),
    });
    assert.equal(dupRes.status, 200);

    // 404/error payloads emit JSON without stack traces
    const notFoundRes = await fetch(`${prodBase}/api/nonexistent-endpoint`);
    assert.equal(notFoundRes.status, 404);
    const notFoundBody = await notFoundRes.json();
    assert.deepEqual(Object.keys(notFoundBody), ['error']);
  } finally {
    await new Promise(resolve => prodServer.close(resolve));
  }
});

test('cross-platform ensure-env script and devcontainer config work cleanly', async () => {
  const {
    ensureEnvFile,
    ensureSourcesConfig,
    ensureLocalSetup,
    DEFAULT_LOCAL_ADMIN_PASSWORD,
    DEFAULT_LOCAL_ENABLED_SOURCE_IDS,
  } = await import('../scripts/ensure-env.js');
  const { copyFileSync, existsSync, mkdirSync, readFileSync } = await import('node:fs');

  const tmpLocalDir = join(directory, 'ensure-env-local');
  mkdirSync(tmpLocalDir, { recursive: true });
  writeFileSync(
    join(tmpLocalDir, '.env.example'),
    'PORT=3000\nHOST=127.0.0.1\n# Reviewer password comment\n# ADMIN_PASSWORD=replace-with-strong-16plus-char-passphrase\n',
  );

  // Uncomments ADMIN_PASSWORD with local reviewer default on first local run and sets AUTO_SEED/SEED_SAMPLE_DATA=false
  const logs = [];
  const firstRun = ensureEnvFile({ rootDir: tmpLocalDir, env: {}, log: msg => logs.push(msg) });
  assert.equal(firstRun.created, true);
  assert.equal(firstRun.adminPassword, DEFAULT_LOCAL_ADMIN_PASSWORD);
  assert.equal(firstRun.autoSeed, 'false');
  assert.equal(firstRun.seedSampleData, 'false');
  assert.equal(existsSync(join(tmpLocalDir, '.env')), true);
  const generatedEnv = readFileSync(join(tmpLocalDir, '.env'), 'utf8');
  assert.match(generatedEnv, /^ADMIN_PASSWORD=local-review-pass$/m);
  assert.doesNotMatch(generatedEnv, /^#\s*ADMIN_PASSWORD=/m);
  assert.match(generatedEnv, /^AUTO_SEED=false$/m);
  assert.match(generatedEnv, /^SEED_SAMPLE_DATA=false$/m);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /http:\/\/127\.0\.0\.1:3000\/review\.html/);
  assert.match(logs[0], /local-review-pass/);

  // Preserves existing .env on subsequent runs
  writeFileSync(join(tmpLocalDir, '.env'), 'PORT=4100\nADMIN_PASSWORD=keep-user-pass\n');
  const secondRun = ensureEnvFile({ rootDir: tmpLocalDir, env: {} });
  assert.equal(secondRun.created, false);
  assert.equal(secondRun.skipped, 'already_exists');
  assert.equal(readFileSync(join(tmpLocalDir, '.env'), 'utf8'), 'PORT=4100\nADMIN_PASSWORD=keep-user-pass\n');

  // Honors explicit ADMIN_PASSWORD from environment or appends when missing from template
  const tmpCustomDir = join(directory, 'ensure-env-custom');
  mkdirSync(tmpCustomDir, { recursive: true });
  writeFileSync(join(tmpCustomDir, '.env.example'), 'PORT=4500\nHOST=127.0.0.1\n');
  const customLogs = [];
  const customRun = ensureEnvFile({
    rootDir: tmpCustomDir,
    env: { ADMIN_PASSWORD: 'custom-shell-pass' },
    log: msg => customLogs.push(msg),
  });
  assert.equal(customRun.created, true);
  assert.equal(customRun.adminPassword, 'custom-shell-pass');
  assert.match(readFileSync(join(tmpCustomDir, '.env'), 'utf8'), /^ADMIN_PASSWORD=custom-shell-pass$/m);
  assert.match(customLogs[0], /http:\/\/127\.0\.0\.1:4500\/review\.html/);
  assert.match(customLogs[0], /custom-shell-pass/);

  // Auto-creates python_scraper/sources/sources.json from sources.example.json on first local run without mutating sources.example.json
  const tmpSourcesDir = join(directory, 'ensure-sources-local');
  const tmpSourcesSubdir = join(tmpSourcesDir, 'python_scraper', 'sources');
  mkdirSync(tmpSourcesSubdir, { recursive: true });
  copyFileSync(join(repoRoot, '.env.example'), join(tmpSourcesDir, '.env.example'));
  const realExamplePath = join(repoRoot, 'python_scraper', 'sources', 'sources.example.json');
  const copiedExamplePath = join(tmpSourcesSubdir, 'sources.example.json');
  copyFileSync(realExamplePath, copiedExamplePath);
  const setupLogs = [];
  const setupRes = ensureLocalSetup({ rootDir: tmpSourcesDir, env: {}, log: msg => setupLogs.push(msg) });
  assert.equal(setupRes.env.created, true);
  assert.equal(setupRes.sources.created, true);
  assert.equal(setupRes.sources.enabledCount, DEFAULT_LOCAL_ENABLED_SOURCE_IDS.length);
  const generatedSourcesPath = join(tmpSourcesSubdir, 'sources.json');
  assert.equal(existsSync(generatedSourcesPath), true);
  const generatedSources = JSON.parse(readFileSync(generatedSourcesPath, 'utf8')).sources;
  const enabledEntries = generatedSources.filter(s => s.enabled);
  assert.equal(enabledEntries.length, DEFAULT_LOCAL_ENABLED_SOURCE_IDS.length);
  assert.ok(enabledEntries.every(s => Boolean(String(s.feed_url || '').trim()) && s.license_type !== 'written_partner_agreement'));
  const disabledCheckIds = ['rm-estevan', 'estevan-ex', 'weyburn-city', 'ocean-man-first-nation', 'explore-se-sask-hub'];
  for (const disabledId of disabledCheckIds) {
    assert.equal(generatedSources.find(s => s.source_id === disabledId)?.enabled, false, `Expected ${disabledId} disabled`);
  }
  const copiedExampleSources = JSON.parse(readFileSync(copiedExamplePath, 'utf8')).sources;
  assert.ok(copiedExampleSources.every(s => s.enabled === false));
  assert.equal(setupLogs.length, 2);

  // Does not overwrite an existing customized sources.json
  writeFileSync(generatedSourcesPath, JSON.stringify({ sources: [{ source_id: 'custom-only', enabled: true, feed_url: 'https://example.org/events.ics' }] }));
  const preservedSourcesRun = ensureSourcesConfig({ rootDir: tmpSourcesDir, env: {} });
  assert.equal(preservedSourcesRun.created, false);
  assert.equal(preservedSourcesRun.skipped, 'already_exists');
  assert.equal(JSON.parse(readFileSync(generatedSourcesPath, 'utf8')).sources[0].source_id, 'custom-only');

  // Skips sources.json creation when SCRAPER_SOURCES_CONFIG is set in env or .env
  const tmpExplicitEnvVarDir = join(directory, 'ensure-sources-explicit-envvar');
  mkdirSync(join(tmpExplicitEnvVarDir, 'python_scraper', 'sources'), { recursive: true });
  copyFileSync(realExamplePath, join(tmpExplicitEnvVarDir, 'python_scraper', 'sources', 'sources.example.json'));
  assert.equal(
    ensureSourcesConfig({ rootDir: tmpExplicitEnvVarDir, env: { SCRAPER_SOURCES_CONFIG: '/custom/sources.json' } }).skipped,
    'explicit_config',
  );
  assert.equal(existsSync(join(tmpExplicitEnvVarDir, 'python_scraper', 'sources', 'sources.json')), false);

  const tmpExplicitDotenvDir = join(directory, 'ensure-sources-explicit-dotenv');
  mkdirSync(join(tmpExplicitDotenvDir, 'python_scraper', 'sources'), { recursive: true });
  copyFileSync(realExamplePath, join(tmpExplicitDotenvDir, 'python_scraper', 'sources', 'sources.example.json'));
  writeFileSync(join(tmpExplicitDotenvDir, '.env'), 'SCRAPER_SOURCES_CONFIG=./custom.sources.json\n');
  assert.equal(ensureSourcesConfig({ rootDir: tmpExplicitDotenvDir, env: {} }).skipped, 'explicit_config');
  assert.equal(existsSync(join(tmpExplicitDotenvDir, 'python_scraper', 'sources', 'sources.json')), false);

  // Skips writing .env or sources.json in CI or production environments
  const tmpCiDir = join(directory, 'ensure-env-ci');
  mkdirSync(join(tmpCiDir, 'python_scraper', 'sources'), { recursive: true });
  writeFileSync(join(tmpCiDir, '.env.example'), 'PORT=3000\n');
  copyFileSync(realExamplePath, join(tmpCiDir, 'python_scraper', 'sources', 'sources.example.json'));
  assert.equal(ensureEnvFile({ rootDir: tmpCiDir, env: { CI: 'true' } }).skipped, 'ci_or_production');
  assert.equal(ensureEnvFile({ rootDir: tmpCiDir, env: { NODE_ENV: 'production' } }).skipped, 'ci_or_production');
  assert.equal(ensureSourcesConfig({ rootDir: tmpCiDir, env: { CI: 'true' } }).skipped, 'ci_or_production');
  assert.equal(ensureSourcesConfig({ rootDir: tmpCiDir, env: { NODE_ENV: 'production' } }).skipped, 'ci_or_production');
  assert.equal(existsSync(join(tmpCiDir, '.env')), false);
  assert.equal(existsSync(join(tmpCiDir, 'python_scraper', 'sources', 'sources.json')), false);

  // Devcontainer JSON is valid and forwards port 3000
  const devcontainer = JSON.parse(
    readFileSync(join(repoRoot, '.devcontainer', 'devcontainer.json'), 'utf8'),
  );
  assert.equal(devcontainer.postCreateCommand, 'npm install');
  assert.deepEqual(devcontainer.forwardPorts, [3000]);
  assert.equal(devcontainer.portsAttributes['3000'].onAutoForward, 'openPreview');
});

test('fresh DB starts empty and sample seeding respects SEED_SAMPLE_DATA and production guard', async () => {
  const { isSampleSeedingEnabled, seedSyntheticEvents, SYNTHETIC_SEED_EVENTS } = await import('../scripts/seed.js');
  const { readFileSync } = await import('node:fs');

  // .env.example disables auto/sample seeding by default
  const envExample = readFileSync(join(repoRoot, '.env.example'), 'utf8');
  assert.match(envExample, /^AUTO_SEED=false$/m);
  assert.match(envExample, /^SEED_SAMPLE_DATA=false$/m);

  // Flag helper checks SEED_SAMPLE_DATA / AUTO_SEED and blocks NODE_ENV=production
  assert.equal(isSampleSeedingEnabled({}), false);
  assert.equal(isSampleSeedingEnabled({ AUTO_SEED: 'false', SEED_SAMPLE_DATA: 'false' }), false);
  assert.equal(isSampleSeedingEnabled({ SEED_SAMPLE_DATA: 'true' }), true);
  assert.equal(isSampleSeedingEnabled({ AUTO_SEED: 'true', SEED_SAMPLE_DATA: 'false' }), true);
  assert.equal(isSampleSeedingEnabled({ AUTO_SEED: '1' }), true);
  assert.equal(isSampleSeedingEnabled({ AUTO_SEED: 'true', NODE_ENV: 'production' }), false);
  assert.equal(isSampleSeedingEnabled({ SEED_SAMPLE_DATA: 'true', NODE_ENV: 'production' }), false);

  // In-process guard skips inserting when disabled or in production
  const skippedDefault = seedSyntheticEvents({ env: { SEED_SAMPLE_DATA: 'false' } });
  assert.equal(skippedDefault.disabled, true);
  assert.equal(skippedDefault.inserted, 0);
  const skippedProd = seedSyntheticEvents({ force: true, env: { SEED_SAMPLE_DATA: 'true', NODE_ENV: 'production' } });
  assert.equal(skippedProd.disabled, true);
  assert.equal(skippedProd.reason, 'disabled_in_production');
  assert.equal(skippedProd.inserted, 0);

  // Fresh SQLite DB initialized cleanly with initDb() starts with zero events
  const freshDbPath = join(directory, 'fresh-empty.db');
  await execFileAsync(
    process.execPath,
    ['--input-type=module', '-e', "import { initDb, db } from './db.js'; initDb(); const row = db.prepare('SELECT COUNT(*) AS cnt FROM events').get(); console.log(JSON.stringify(row)); db.close();"],
    { cwd: repoRoot, env: { ...process.env, DATABASE_PATH: freshDbPath } },
  );
  const freshCheck = new DatabaseSync(freshDbPath);
  assert.equal(freshCheck.prepare('SELECT COUNT(*) AS cnt FROM events').get().cnt, 0);
  freshCheck.close();

  // CLI seed script skips when SEED_SAMPLE_DATA=false, inserts only when SEED_SAMPLE_DATA=true outside production
  const disabledSeedRun = await execFileAsync(
    process.execPath,
    ['scripts/seed.js'],
    { cwd: repoRoot, env: { ...process.env, DATABASE_PATH: freshDbPath, SEED_SAMPLE_DATA: 'false', NODE_ENV: 'development' } },
  );
  assert.match(disabledSeedRun.stdout, /Sample seeding skipped/);
  const stillEmpty = new DatabaseSync(freshDbPath);
  assert.equal(stillEmpty.prepare('SELECT COUNT(*) AS cnt FROM events').get().cnt, 0);
  stillEmpty.close();

  const prodSeedRun = await execFileAsync(
    process.execPath,
    ['scripts/seed.js', '--force'],
    { cwd: repoRoot, env: { ...process.env, DATABASE_PATH: freshDbPath, SEED_SAMPLE_DATA: 'true', NODE_ENV: 'production' } },
  );
  assert.match(prodSeedRun.stdout, /NODE_ENV=production/);
  const stillEmptyProd = new DatabaseSync(freshDbPath);
  assert.equal(stillEmptyProd.prepare('SELECT COUNT(*) AS cnt FROM events').get().cnt, 0);
  stillEmptyProd.close();

  const enabledSeedRun = await execFileAsync(
    process.execPath,
    ['scripts/seed.js'],
    { cwd: repoRoot, env: { ...process.env, DATABASE_PATH: freshDbPath, SEED_SAMPLE_DATA: 'true', NODE_ENV: 'development' } },
  );
  assert.match(enabledSeedRun.stdout, new RegExp(`${SYNTHETIC_SEED_EVENTS.length} inserted`));
  const seededCheck = new DatabaseSync(freshDbPath);
  assert.equal(seededCheck.prepare('SELECT COUNT(*) AS cnt FROM events').get().cnt, SYNTHETIC_SEED_EVENTS.length);
  seededCheck.close();
});

test('garbled PDF font-encoding detection falls back to clean titles and preserves PDF URL', async () => {
  const pythonScript = `
import http.server
import json
import threading
import zlib

from python_scraper.filters import is_noise_or_non_event, keep_event
from python_scraper.normalizer import normalize_event
from python_scraper.sources.estevan_library import EstevanLibrarySource, parse_library_pdf_text
from python_scraper.sources.pdf_schedule import PdfScheduleSource, parse_pdf_schedule_text
from python_scraper.text_quality import is_garbled_text

def build_test_pdf(lines, compress=False):
    parts = ["BT", "/F1 12 Tf", "72 720 Td"]
    for idx, line in enumerate(lines):
        escaped = line.replace("\\\\", "\\\\\\\\").replace("(", "\\\\(").replace(")", "\\\\)")
        if idx > 0:
            parts.append("0 -16 Td")
        parts.append(f"({escaped}) Tj")
    parts.append("ET")
    stream_data = "\\n".join(parts).encode("latin-1", errors="replace")
    if compress:
        stream_data = zlib.compress(stream_data)
        dict_str = f"<< /Length {len(stream_data)} /Filter /FlateDecode >>"
    else:
        dict_str = f"<< /Length {len(stream_data)} >>"
    body = (
        b"%PDF-1.4\\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\\n"
        b"2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj\\n"
        b"3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\\n"
        + f"4 0 obj {dict_str}\\nstream\\n".encode("ascii")
        + stream_data
        + b"\\nendstream endobj\\n%%EOF\\n"
    )
    return body

# 1. Garbled-text detection accuracy (catches broken encodings, avoids false positives)
garbled_samples = [
    "!#$%&^*_+=~|<>[]{}",
    "K\\x07L\\x03M\\x02N\\x05P\\x01",
    "Ã©Ã¨ÃªÃ«Ã¯Ã´Ã¹",
    "aB#cD$eF%gH^",
    "xYzAbCdEfGh",
    "qwrtyp bcdfghj xkcdpt",
    "\\ue001\\ue002\\ue003\\ue004\\ue005",
    "e$v%e^n*t p[q]r s<t>u",
]
for sample in garbled_samples:
    assert is_garbled_text(sample), f"Expected garbled detection on: {sample!r}"

clean_samples = [
    "Café & Books: François's Soirée",
    "Weyburn Red Wings VS. Humboldt Broncos",
    "STEM & 3D Printing Lab (Ages 8-12)",
    "Family Swim (All Ages) — $5 Drop-In",
    "ActiveNet Public Skating @ Affinity Place",
    "BBQ Fundraiser @ RCL #60",
]
for sample in clean_samples:
    assert not is_garbled_text(sample), f"Unexpected false positive on clean title: {sample!r}"

# 2. Library PDF with dated garbled titles & fully garbled compressed PDF
garbled_dated_lines = (
    "May 2028 Program Calendar\\n"
    "May 12 2028 10:30 AM - 11:30 AM !#$%^*+=~<>[]{}\\n"
    "May 14 2028 2:00 PM xYzAbCdEfG qwrtyp\\n"
)
lib_dated_url = "https://southeastlibrary.ca/files/Estevan-May-2028-Program-Calendar.pdf"
lib_dated_events = parse_library_pdf_text(garbled_dated_lines, default_source_url=lib_dated_url)
assert len(lib_dated_events) == 1
assert not is_garbled_text(lib_dated_events[0]["title"])
assert "May 2028 Program Calendar" in lib_dated_events[0]["title"]
assert lib_dated_events[0]["source_url"] == lib_dated_url
assert lib_dated_events[0]["start_time"] == "2028-05-12T10:30"
assert lib_dated_events[0]["source_meta"]["garbled_text_detected"] is True

full_garbled_pdf = build_test_pdf([
    "!#$%&^*_+=~|<>[]{}",
    "aB#cD$eF%gH^ xYzAbCdEfG",
    "qwrtyp bcdfghj \\x07\\x03\\x02",
], compress=True)
carlyle_garbled_url = "https://southeastlibrary.ca/files/Carlyle-March-2028-Calendar.pdf"
carlyle_pdf_src_events = parse_pdf_schedule_text(
    "!#$%&^*_+=~|<>[]{}\\naB#cD$eF%gH^ xYzAbCdEfG\\nqwrtyp bcdfghj",
    default_source_url=carlyle_garbled_url,
    pdf_url=carlyle_garbled_url,
    pdf_backend="stdlib_flate",
)
assert len(carlyle_pdf_src_events) == 1
assert carlyle_pdf_src_events[0]["municipality"] == "Carlyle"
assert carlyle_pdf_src_events[0]["source_url"] == carlyle_garbled_url
assert not is_garbled_text(carlyle_pdf_src_events[0]["title"])
assert "March 2028 Calendar" in carlyle_pdf_src_events[0]["title"]
assert carlyle_pdf_src_events[0]["source_meta"]["garbled_text_detected"] is True

# 3. End-to-end EstevanLibrarySource & PdfScheduleSource over local HTTP
class BrokenPdfHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/robots.txt":
            body, ctype = b"User-agent: *\\nAllow: /\\n", "text/plain; charset=utf-8"
        elif self.path == "/files/Estevan-July-2028-Program-Calendar.pdf":
            body, ctype = full_garbled_pdf, "application/pdf"
        elif self.path == "/files/Carlyle-March-2028-Calendar.pdf":
            body, ctype = full_garbled_pdf, "application/pdf"
        else:
            self.send_response(404)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        return

srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), BrokenPdfHandler)
thread = threading.Thread(target=srv.serve_forever, daemon=True)
thread.start()

try:
    port = srv.server_address[1]
    from python_scraper.fetcher import PoliteFetcher
    fetcher = PoliteFetcher(min_delay_seconds=0)

    lib_src = EstevanLibrarySource(
        feed_url=f"http://127.0.0.1:{port}/files/Estevan-July-2028-Program-Calendar.pdf",
        enabled=True,
    )
    lib_collected = lib_src.collect(fetcher)
    assert len(lib_collected) == 1
    lib_norm = normalize_event(lib_collected[0], source_name=lib_src.NAME, external_source_id=lib_src.SOURCE_ID)
    kept_lib, lib_reason = keep_event(lib_norm)
    assert kept_lib, f"Expected library fallback event kept, got {lib_reason}"
    assert "July 2028 Program Calendar" in lib_norm["title"]
    assert lib_norm["source_url"].endswith("/files/Estevan-July-2028-Program-Calendar.pdf")
    assert not is_garbled_text(lib_norm["title"])
    assert not is_garbled_text(lib_norm["description"])

    pdf_sched_src = PdfScheduleSource(
        name="Carlyle Library PDF",
        source_id="carlyle-garbled-pdf",
        feed_url=f"http://127.0.0.1:{port}/files/Carlyle-March-2028-Calendar.pdf",
        enabled=True,
    )
    sched_collected = pdf_sched_src.collect(fetcher)
    assert len(sched_collected) == 1
    sched_norm = normalize_event(sched_collected[0], source_name=pdf_sched_src.NAME, external_source_id=pdf_sched_src.SOURCE_ID)
    kept_sched, sched_reason = keep_event(sched_norm)
    assert kept_sched, f"Expected schedule fallback event kept, got {sched_reason}"
    assert sched_norm["municipality"] == "Carlyle"
    assert sched_norm["source_url"].endswith("/files/Carlyle-March-2028-Calendar.pdf")

    # 4. Normalizer safety net for garbled PDF event & filter noise rejection for non-PDF garbled event
    safety_pdf_norm = normalize_event(
        {
            "title": "!#$%&^*_+=~|<>[]{}",
            "description": "aB#cD$eF%gH^ xYzAbCdEfG",
            "start_time": "2028-06-15T14:00",
            "location": "Estevan Public Library",
            "municipality": "Estevan",
            "source_url": "https://example.org/files/Summer-Reading-2028.pdf",
        },
        source_name="Estevan Public Library",
    )
    assert safety_pdf_norm["title"] == "Estevan Public Library — Summer Reading 2028"
    assert "Open the original PDF link" in safety_pdf_norm["description"]
    assert safety_pdf_norm["source_url"] == "https://example.org/files/Summer-Reading-2028.pdf"
    kept_safety, _ = keep_event(safety_pdf_norm)
    assert kept_safety

    is_noise, noise_reason = is_noise_or_non_event("xYzAbCdEfG qwrtyp !#$%")
    assert is_noise and noise_reason == "noise: garbled text"
    non_pdf_garbled = normalize_event(
        {
            "title": "!#$%&^*_+=~|<>[]{}",
            "description": "Some broken HTML widget",
            "start_time": "2028-06-15T14:00",
            "municipality": "Estevan",
            "source_url": "https://example.org/events",
        },
        source_name="Broken HTML Source",
    )
    kept_non_pdf, non_pdf_reason = keep_event(non_pdf_garbled)
    assert not kept_non_pdf and non_pdf_reason == "noise: garbled text"

    print(json.dumps({"ingest_event": lib_norm}))
finally:
    srv.shutdown()
    srv.server_close()
`;

  const { stdout } = await execFileAsync('python', ['-c', pythonScript], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  const { ingest_event } = JSON.parse(stdout);

  // 5. Verify clean fallback event ingests into SQLite pending queue with preserved PDF URL
  const ingestRes = await fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Ingest-Key': INGEST_KEY },
    body: JSON.stringify({ events: [ingest_event] }),
  });
  assert.equal(ingestRes.status, 200);
  const ingestBody = await ingestRes.json();
  assert.equal(ingestBody.created, 1);
  const stored = getEvent(ingestBody.results[0].id);
  assert.equal(stored.status, 'pending');
  assert.match(stored.title, /July 2028 Program Calendar/);
  assert.ok(stored.source_url.endsWith('/files/Estevan-July-2028-Program-Calendar.pdf'));
});

test('agenda and day-detail event descriptions render clickable links without nesting interactive badges', async () => {
  const { readFileSync } = await import('node:fs');
  const calendarJs = readFileSync(join(repoRoot, 'public', 'js', 'calendar.js'), 'utf8');
  const styleCss = readFileSync(join(repoRoot, 'public', 'style.css'), 'utf8');

  assert.match(calendarJs, /function createEventSummaryElement\s*\(\s*excerpt\s*,\s*detailHref\s*\)/);
  assert.match(calendarJs, /summaryLink\.className = 'event-summary-link'/);
  assert.match(calendarJs, /aside\.appendChild\(createEventSummaryElement\(excerpt,\s*detailHref\)\)/);
  assert.match(calendarJs, /li\.appendChild\(createEventSummaryElement\(excerpt,\s*detailHref\)\)/);
  assert.match(styleCss, /\.event-summary-link\s*\{[^}]*cursor:\s*pointer/);
  assert.match(styleCss, /\.event-summary-link:hover[^{]*\{[^}]*text-decoration:\s*underline/s);
});

test('rate limit failures return the same JSON error shape', async () => {
  let response;
  for (let attempt = 0; attempt < 21; attempt++) {
    response = await request('/api/events', 'POST', {});
    if (response.status === 429) break;
  }
  assert.equal(response.status, 429);
  assert.deepEqual(Object.keys(await response.json()), ['error']);
  for (let attempt = 0; attempt < 11; attempt++) {
    response = await request('/api/session', 'POST', { password: 'wrong' });
    if (response.status === 429) break;
  }
  assert.equal(response.status, 429);
  assert.deepEqual(Object.keys(await response.json()), ['error']);
});
