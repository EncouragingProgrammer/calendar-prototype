import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createCollectorState } from '../services/collectorState.js';

const testDbDir = mkdtempSync(join(tmpdir(), 'collector-maps-db-'));
process.env.DATABASE_PATH = join(testDbDir, 'test.db');
const { db, initDb } = await import('../db.js');
const { createCollectorRunner } = await import('../services/collectorService.js');
const { ingestBatch } = await import('../services/ingestion.js');
const { getEvent } = await import('../repositories/eventRepository.js');

after(() => {
  db.close();
  rmSync(testDbDir, { recursive: true, force: true });
});

const execFileAsync = promisify(execFile);
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function loadCalendarMaps() {
  const source = readFileSync(join(repoRoot, 'public', 'js', 'maps.js'), 'utf8');
  const context = { globalThis: {}, encodeURIComponent };
  vm.runInNewContext(source, context);
  return context.globalThis.CalendarMaps;
}

test('CalendarMaps builds clean Google Maps links and omits online/TBA placeholders', () => {
  const { buildMapQuery, buildMapUrl, formatPlace } = loadCalendarMaps();

  const physicalUrl = buildMapUrl({
    location: 'Affinity Place',
    address: '701 Souris Ave N',
    municipality: 'Estevan',
    province_code: 'SK',
    attendance_mode: 'offline',
  });
  assert.equal(
    physicalUrl,
    'https://www.google.com/maps/search/?api=1&query=Affinity%20Place%2C%20701%20Souris%20Ave%20N%2C%20Estevan%2C%20SK',
  );

  // Deduplicates repeated town/province suffixes cleanly
  assert.equal(
    buildMapQuery({
      location: 'Town Hall, Bienfait, SK',
      municipality: 'Bienfait',
      province_code: 'SK',
    }),
    'Town Hall, Bienfait, SK',
  );

  // Hybrid events with physical venue get a map URL
  assert.match(
    buildMapUrl({
      location: 'Weyburn Public Library',
      municipality: 'Weyburn',
      attendance_mode: 'mixed',
      virtual_url: 'https://example.org/join',
    }),
    /^https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=/,
  );

  // Online-only and TBA/empty events produce empty map URLs while formatting cleanly
  assert.equal(buildMapUrl({ attendance_mode: 'online', location: 'Zoom', municipality: 'Estevan' }), '');
  assert.equal(buildMapUrl({ location: 'Location TBA' }), '');
  assert.equal(buildMapUrl({ location: 'TBD', municipality: 'None' }), '');
  assert.equal(buildMapUrl({}), '');
  assert.equal(formatPlace({ location: '', municipality: '' }), 'Location TBA');
});

test('createCollectorState tracks live progress, caps log lines, and computes elapsed time', () => {
  const state = createCollectorState({ maxLogLines: 3 });
  assert.equal(state.getSnapshot().stage, 'idle');

  state.beginRun();
  state.appendLog('[PROGRESS] 0/4 Fetching City of Estevan...');
  state.appendLog('[PROGRESS] 1/4 Finished City of Estevan (ok: 3 fetched, 2 queued, 1 filtered)');
  state.appendLog('[FILTER] "Policy Notice": noise: municipal utility/admin notice');
  state.appendLog('[PROGRESS] 4/4 Ingesting 2 event(s) into moderation queue...');

  const mid = state.getSnapshot();
  assert.equal(mid.running, true);
  assert.equal(mid.stage, 'ingesting');
  assert.equal(mid.completedSources, 4);
  assert.equal(mid.totalSources, 4);
  assert.equal(mid.percent, 100);
  assert.equal(mid.logs.length, 3);
  assert.equal(mid.logs[1].level, 'warn');
  assert.ok(mid.elapsedMs >= 0);

  state.completeRun({ ok: true, activeFeeds: 4, message: 'Done.' });
  const done = state.getSnapshot();
  assert.equal(done.running, false);
  assert.equal(done.stage, 'completed');
  assert.equal(done.percent, 100);
  assert.ok(done.finishedAt);

  state.beginRun();
  state.failRun('Simulated failure');
  const errored = state.getSnapshot();
  assert.equal(errored.running, false);
  assert.equal(errored.stage, 'error');
  assert.equal(errored.lastError, 'Simulated failure');
  assert.equal(errored.logs[errored.logs.length - 1].level, 'error');
});

test('createCollectorRunner streams live stderr progress from python_scraper.run and python_scraper.pdf_extract stays compatible', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'collector-stream-'));
  const feedServer = createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('User-agent: *\nAllow: /\n');
      return;
    }
    if (req.url === '/test.ics') {
      res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8' });
      res.end([
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Stream Test//EN',
        'BEGIN:VEVENT',
        'UID:stream-progress-2028',
        'DTSTART:20280510T180000',
        'DTEND:20280510T200000',
        'SUMMARY:Estevan Stream Test Event',
        'LOCATION:Affinity Place, Estevan, SK',
        'END:VEVENT',
        'END:VCALENDAR',
      ].join('\r\n'));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise(resolve => feedServer.listen(0, '127.0.0.1', resolve));
  const port = feedServer.address().port;
  const cfgPath = join(tmpDir, 'sources.json');
  writeFileSync(
    cfgPath,
    JSON.stringify({
      sources: [
        {
          source_id: 'stream-test-ics',
          name: 'Stream Test Feed',
          municipality: 'Estevan',
          format: 'ics',
          feed_url: `http://127.0.0.1:${port}/test.ics`,
          enabled: true,
        },
      ],
    }),
  );

  const prevConfig = process.env.SCRAPER_SOURCES_CONFIG;
  process.env.SCRAPER_SOURCES_CONFIG = cfgPath;
  try {
    // Also verify python_scraper.pdf_extract re-exports match estevan_library cleanly
    const { stdout: pyCompat } = await execFileAsync(
      'python',
      [
        '-c',
        'from python_scraper import pdf_extract; from python_scraper.sources import estevan_library; assert pdf_extract.extract_pdf_text is estevan_library.extract_pdf_text; assert pdf_extract._extract_pdf_text_stdlib is estevan_library._extract_pdf_text_stdlib; print("ok")',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    assert.equal(pyCompat.trim(), 'ok');

    // Run runner with real python subprocess (fails ingest cleanly or succeeds via mock ingest endpoint)
    const ingestServer = createServer((req, res) => {
      if (req.url === '/api/ingest' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
          const count = Array.isArray(parsed.events) ? parsed.events.length : 0;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ created: count, updated: 0, unchanged: 0, duplicate: 0, filtered: 0, skipped_details: [], errors: [] }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise(resolve => ingestServer.listen(0, '127.0.0.1', resolve));

    try {
      const ingestPort = ingestServer.address().port;
      initDb();
      const runner = createCollectorRunner({ ingestApiKey: 'stream-test-key' });
      const result = await runner({ socket: { localPort: ingestPort } });
      assert.equal(result.ok, true);
      assert.equal(result.activeFeeds, 1);
      assert.equal(result.created, 1);
      const snap = runner.getStatus();
      assert.equal(snap.running, false);
      assert.equal(snap.stage, 'completed');
      assert.equal(snap.percent, 100);
      assert.equal(snap.completedSources, 1);
      assert.equal(snap.totalSources, 1);
      assert.ok(snap.logs.some(entry => entry.text.includes('Fetching Stream Test Feed')));
      assert.ok(snap.logs.some(entry => entry.text.includes('Finished Stream Test Feed')));
    } finally {
      await new Promise(resolve => ingestServer.close(resolve));
    }
  } finally {
    if (prevConfig === undefined) delete process.env.SCRAPER_SOURCES_CONFIG;
    else process.env.SCRAPER_SOURCES_CONFIG = prevConfig;
    await new Promise(resolve => feedServer.close(resolve));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CollectorPanel defaults terminal log to hidden and resets to hidden on each new run', async () => {
  const reviewHtml = readFileSync(join(repoRoot, 'public', 'review.html'), 'utf8');
  assert.match(reviewHtml, /id="collector-terminal-toggle"[^>]*aria-expanded="false"[^>]*>Show log</);
  assert.match(reviewHtml, /id="collector-terminal-log"[^>]*\bhidden\b/);

  function makeEl(initial = {}) {
    const listeners = new Map();
    const attrs = new Map(Object.entries(initial.attrs || {}));
    const classes = new Set();
    return {
      hidden: Boolean(initial.hidden),
      disabled: false,
      textContent: initial.textContent || '',
      value: 0,
      scrollTop: 0,
      scrollHeight: 120,
      classList: {
        toggle: (name, force) => {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
          } else if (force) classes.add(name);
          else classes.delete(name);
        },
        remove: (...names) => names.forEach(n => classes.delete(n)),
        contains: name => classes.has(name),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => attrs.get(k) ?? null,
      removeAttribute: k => attrs.delete(k),
      replaceChildren: () => {},
      addEventListener: (type, fn) => listeners.set(type, fn),
      click: () => listeners.get('click')?.({}),
    };
  }

  const stageEl = makeEl();
  const countsEl = makeEl();
  const elapsedEl = makeEl();
  const toggleBtn = makeEl({ textContent: 'Show log', attrs: { 'aria-expanded': 'false' } });
  const dismissBtn = makeEl({ hidden: true });
  const progressBarEl = makeEl();
  const detailEl = makeEl();
  const terminalEl = makeEl({ hidden: true });

  const childMap = {
    '#collector-live-stage': stageEl,
    '#collector-live-counts': countsEl,
    '#collector-live-elapsed': elapsedEl,
    '#collector-terminal-toggle': toggleBtn,
    '#collector-panel-dismiss': dismissBtn,
    '#collector-progress-bar': progressBarEl,
    '#collector-live-detail': detailEl,
    '#collector-terminal-log': terminalEl,
  };
  const livePanelEl = { ...makeEl({ hidden: true }), querySelector: sel => childMap[sel] || null };
  const statusEl = makeEl();
  const runCollectorLabelEl = makeEl({ textContent: 'Run Collector Now' });
  const runCollectorBtn = makeEl();
  const sourcesEl = makeEl({ hidden: true });

  const source = readFileSync(join(repoRoot, 'public', 'js', 'collectorPanel.js'), 'utf8');
  const ctx = {
    globalThis: {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  vm.runInNewContext(source, ctx);

  const panel = ctx.globalThis.CollectorPanel.create({
    api: async (path, method) => {
      if (method === 'POST') return { ok: true, activeFeeds: 1, sources: [], message: 'Done.' };
      return {
        running: false,
        stage: 'completed',
        elapsedMs: 100,
        completedSources: 1,
        totalSources: 1,
        percent: 100,
        logs: [{ ts: '2028-01-01T00:00:00Z', level: 'info', text: 'Done.' }],
        lastResult: { ok: true, activeFeeds: 1, sources: [], message: 'Done.' },
        lastError: null,
      };
    },
    esc: s => String(s ?? ''),
    statusEl,
    runCollectorBtn,
    runCollectorLabelEl,
    sourcesEl,
    livePanelEl,
  });

  // Initial state is hidden with Show log
  assert.equal(terminalEl.hidden, true);
  assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(toggleBtn.textContent, 'Show log');

  // Expanding toggles visible; starting a new collector run collapses it back to hidden
  toggleBtn.click();
  assert.equal(terminalEl.hidden, false);
  assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(toggleBtn.textContent, 'Hide log');

  await panel.startRun();
  assert.equal(terminalEl.hidden, true);
  assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(toggleBtn.textContent, 'Show log');

  panel.reset();
});

test('CalendarLinks renders clickable HTTP(S) links cleanly while escaping non-HTTP text', () => {
  const source = readFileSync(join(repoRoot, 'public', 'js', 'linkify.js'), 'utf8');
  const ctx = { globalThis: {}, URL };
  vm.runInNewContext(source, ctx);
  const { renderLinkedText } = ctx.globalThis.CalendarLinks;

  assert.equal(renderLinkedText(null), '');
  assert.equal(renderLinkedText(''), '');

  assert.equal(
    renderLinkedText('https://example.org/photos/gala.jpg'),
    '<a class="diff-cell-link" href="https://example.org/photos/gala.jpg" target="_blank" rel="noopener noreferrer">https://example.org/photos/gala.jpg</a>',
  );

  assert.equal(
    renderLinkedText('Register at https://tickets.example.org/event?id=42.'),
    'Register at <a class="diff-cell-link" href="https://tickets.example.org/event?id=42" target="_blank" rel="noopener noreferrer">https://tickets.example.org/event?id=42</a>.',
  );

  assert.equal(
    renderLinkedText('http://example.org/wiki/Town_(SK) more'),
    '<a class="diff-cell-link" href="http://example.org/wiki/Town_(SK)" target="_blank" rel="noopener noreferrer">http://example.org/wiki/Town_(SK)</a> more',
  );

  const xssAttempt = renderLinkedText('<script>alert(1)</script> javascript:alert(1)');
  assert.doesNotMatch(xssAttempt, /<a\b/);
  assert.doesNotMatch(xssAttempt, /<script>/);
  assert.match(xssAttempt, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('scraped event images are extracted, preserved through normalization/ingest, and resolved safely for review thumbnails', async () => {
  const source = readFileSync(join(repoRoot, 'public', 'js', 'linkify.js'), 'utf8');
  const ctx = { globalThis: {}, URL };
  vm.runInNewContext(source, ctx);
  const { resolveSafeImageUrl } = ctx.globalThis.CalendarLinks;

  // 1. UI helper checks all image fields and rejects unsafe URLs
  assert.equal(resolveSafeImageUrl({ photo_url: 'https://example.org/a.jpg' }), 'https://example.org/a.jpg');
  assert.equal(resolveSafeImageUrl({ image_url: '/uploads/0123456789abcdef.jpg' }), '/uploads/0123456789abcdef.jpg');
  assert.equal(resolveSafeImageUrl({ image: [{ url: 'http://example.org/b.png' }] }), 'http://example.org/b.png');
  assert.equal(resolveSafeImageUrl({ thumbnail_url: 'https://example.org/c.webp' }), 'https://example.org/c.webp');
  assert.equal(resolveSafeImageUrl({ photo_url: 'javascript:alert(1)' }), '');
  assert.equal(resolveSafeImageUrl({ image_url: 'data:image/png;base64,AAAA' }), '');
  assert.equal(resolveSafeImageUrl({ image: '//evil.example/x.jpg' }), '');
  assert.equal(resolveSafeImageUrl({}), '');

  // 2. Python parsers (JSON-LD relative image, HTML card lazy img, .ics IMAGE) & normalizer preserve valid images
  const pyCheck = `
import json
from python_scraper.normalizer import normalize_event
from python_scraper.parsers import parse_html_calendar_widgets, parse_ics_events, parse_jsonld_events

jsonld_html = '''
<script type="application/ld+json">
{"@context":"https://schema.org","@type":"Event","name":"Estevan Poster Show",
 "startDate":"2028-07-10T18:00","url":"https://estevan.ca/events/poster-show",
 "image":["/media/spacer.gif","/media/poster-hero.jpg"],
 "location":{"@type":"Place","name":"Affinity Place"}}
</script>
'''
jsonld_evs = parse_jsonld_events(jsonld_html, "https://estevan.ca/events/")
assert len(jsonld_evs) == 1
assert jsonld_evs[0]["photo_url"] == "https://estevan.ca/media/poster-hero.jpg", jsonld_evs[0]

widget_html = '''
<article class="event-card">
  <img data-src="/uploads/2028/card-flyer.png" alt="" />
  <h3><a href="/events/card-flyer">Library Maker Night</a></h3>
  <time datetime="2028-07-15T19:00">July 15, 2028 7:00 PM</time>
  <span class="venue">Estevan Public Library</span>
</article>
'''
widget_evs = parse_html_calendar_widgets(widget_html, "https://estevan.ca/events/", drop_past=False)
assert len(widget_evs) == 1
assert widget_evs[0]["photo_url"] == "https://estevan.ca/uploads/2028/card-flyer.png", widget_evs[0]

ics_text = """BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:ics-img-2028
DTSTART:20280720T180000
SUMMARY:Carlyle Summer Concert
IMAGE:/assets/concert.webp
URL:https://carlyle.example.org/events/concert
END:VEVENT
END:VCALENDAR"""
ics_evs = parse_ics_events(ics_text, "https://carlyle.example.org/events.ics")
assert len(ics_evs) == 1
assert ics_evs[0]["photo_url"] == "https://carlyle.example.org/assets/concert.webp", ics_evs[0]

norm_alias = normalize_event({
    "title": "Alias Image Event",
    "start_time": "2028-08-01T18:00",
    "municipality": "Estevan",
    "image": {"url": "/images/alias.jpg"},
    "source_url": "https://tourismestevan.ca/events/alias",
}, source_name="Tourism Estevan")
assert norm_alias["photo_url"] == "https://tourismestevan.ca/images/alias.jpg", norm_alias

norm_uploads = normalize_event({
    "title": "Upload Image Event",
    "start_time": "2028-08-02T18:00",
    "municipality": "Estevan",
    "image_url": "/uploads/abc123.jpg",
    "source_url": "https://tourismestevan.ca/events/upload",
}, source_name="Tourism Estevan")
assert norm_uploads["photo_url"] == "/uploads/abc123.jpg", norm_uploads
print("ok")
`;
  const { stdout } = await execFileAsync('python', ['-c', pyCheck], { cwd: repoRoot, encoding: 'utf8' });
  assert.equal(stdout.trim(), 'ok');

  // 3. Node ingestBatch preserves image_url, object image, relative image URLs, and /uploads paths
  initDb();
  const batchRes = ingestBatch({
    source_name: 'Image Preservation Collector',
    events: [
      {
        title: 'Ingested image_url Event',
        start_time: '2028-09-01T18:00',
        municipality: 'Estevan',
        image_url: 'https://example.org/flyers/estevan.jpg',
        source_url: 'https://example.org/events/estevan',
      },
      {
        title: 'Ingested Relative Object Image Event',
        start_time: '2028-09-02T18:00',
        municipality: 'Weyburn',
        image: { url: '/media/weyburn-gala.png' },
        source_url: 'https://weyburntourism.com/events/gala',
      },
      {
        title: 'Ingested Upload Path Image Event',
        start_time: '2028-09-03T18:00',
        municipality: 'Bienfait',
        photo_url: '/uploads/localposter01.jpg',
        source_url: 'https://bienfait.prairie.town/events/poster',
      },
    ],
  });
  assert.equal(batchRes.created, 3);
  assert.equal(getEvent(batchRes.results[0].id, true).photo_url, 'https://example.org/flyers/estevan.jpg');
  assert.equal(getEvent(batchRes.results[1].id, true).photo_url, 'https://weyburntourism.com/media/weyburn-gala.png');
  assert.equal(getEvent(batchRes.results[2].id, true).photo_url, '/uploads/localposter01.jpg');
});
