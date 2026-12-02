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
  assert.equal(getEvent(1).title, 'Existing event');
  initDb();
  assert.equal(getEvent(1).status, 'approved');
  assert.equal(getEvent(1).province_code, 'SK');
  assert.equal(getEvent(1).attendance_mode, 'offline');
  assert.equal(getEvent(1).event_status, 'scheduled');
  assert.equal(getEvent(1).timezone, 'America/Regina');
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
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
  const first = seedSyntheticEvents();
  assert.equal(first.inserted, SYNTHETIC_SEED_EVENTS.length);
  assert.equal(first.skipped, 0);
  const second = seedSyntheticEvents();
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

  // validateEvent infers Community when omitted, normalizes Municipal alias, keeps explicit Other, and rejects invalid labels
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
    'Other',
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
