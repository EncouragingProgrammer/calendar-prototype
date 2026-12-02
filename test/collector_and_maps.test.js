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
