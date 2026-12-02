import { chromium } from '@playwright/test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import sharp from 'sharp';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const directory = mkdtempSync(join(tmpdir(), 'calendar-browser-'));
process.env.DATABASE_PATH = join(directory, 'browser.db');
process.env.UPLOAD_DIR = join(directory, 'uploads');
process.env.SCRAPER_SOURCES_CONFIG = join(repoRoot, 'python_scraper', 'sources', 'sources.example.json');
const { createApp } = await import('../app.js');
const { db } = await import('../db.js');
const { createCollectorRunner } = await import('../services/collectorService.js');

const baseCollectorRunner = createCollectorRunner({ ingestApiKey: 'browser-test-ingest-key' });
let pendingGateResolve = null;
let pendingGatePromise = null;
let holdingCollectorRun = false;

function holdNextCollectorRun() {
  pendingGatePromise = new Promise(resolve => {
    pendingGateResolve = resolve;
  });
}

function releaseCollectorRun() {
  holdingCollectorRun = false;
  if (pendingGateResolve) {
    const resolveFn = pendingGateResolve;
    pendingGateResolve = null;
    pendingGatePromise = null;
    resolveFn();
  }
}

async function controlledCollectorRunner(req) {
  const gateToAwait = pendingGatePromise;
  if (gateToAwait) holdingCollectorRun = true;
  try {
    const result = await baseCollectorRunner(req);
    if (gateToAwait) await gateToAwait;
    return result;
  } finally {
    holdingCollectorRun = false;
  }
}
controlledCollectorRunner.getStatus = () => {
  const inner = baseCollectorRunner.getStatus();
  return {
    ...inner,
    running: Boolean(inner.running || holdingCollectorRun),
  };
};

const server = createApp({
  adminPassword: 'browser-test-password',
  sessionSecret: 'browser-test-session-secret',
  ingestApiKey: 'browser-test-ingest-key',
  collectorRunner: controlledCollectorRunner,
}).listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL || 'chrome',
  headless: process.env.HEADLESS !== 'false',
  slowMo: Number(process.env.SLOW_MO || 0),
});

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(`pageerror: ${error.message}`));
  page.on('console', msg => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()} (${msg.location()?.url || 'unknown'})`);
  });

  const todayDate = new Date().toISOString().slice(0, 10);
  const startTime = `${todayDate}T18:00`;

  // 0. Clean welcoming empty state before any approved events exist & Admin Queue hidden anonymously
  await page.goto(base);
  await page.getByRole('heading', { name: 'No upcoming events published yet' }).waitFor();
  assert.equal(await page.locator('#agenda-view a[href="/submit.html"]').isVisible(), true);
  assert.equal(await page.locator('#nav-admin-link').isVisible(), false);
  const themeColors = await page.evaluate(() => ({
    headerBg: getComputedStyle(document.querySelector('header')).backgroundColor,
    bodyBg: getComputedStyle(document.body).backgroundColor,
  }));
  assert.equal(themeColors.headerBg, 'rgb(15, 41, 74)');
  assert.equal(themeColors.bodyBg, 'rgb(244, 246, 249)');
  const fullDatePattern = /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4}/;
  const hasUniqueIdsEmpty = await page.evaluate(() => {
    const ids = [...document.querySelectorAll('[id]')].map(el => el.id);
    return new Set(ids).size === ids.length;
  });
  assert.equal(hasUniqueIdsEmpty, true, 'Duplicate DOM IDs found in empty state');

  // 1. Submit event and verify duplicate warning UX on submit.html (Admin Queue still hidden anonymously)
  await page.goto(`${base}/submit.html`);
  assert.equal(await page.locator('#nav-admin-link').isVisible(), false);
  await page.locator('[name=title]').fill('Browser test community event');
  await page.locator('[name=start_time]').fill(startTime);
  await page.locator('[name=municipality]').selectOption('Estevan');
  await page.locator('[name=attendance_mode]').selectOption('offline');
  await page.locator('[name=location]').fill('Affinity Place');
  await page.locator('[type=submit]').click();
  await page.getByText('Event submitted! It is now waiting in the review queue.').waitFor();

  await page.locator('[name=title]').fill('Browser test community event');
  await page.locator('[name=start_time]').fill(startTime);
  await page.locator('[name=municipality]').selectOption('Estevan');
  await page.locator('[name=title]').blur();
  await page.locator('#duplicate-warning').waitFor({ state: 'visible' });
  assert.match(await page.locator('#duplicate-warning').textContent(), /Browser test community event/);

  // Submit a second event in Weyburn to exercise tab counts, queue filter, and bulk triage
  await page.goto(`${base}/submit.html`);
  await page.locator('[name=title]').fill('Second browser community event');
  await page.locator('[name=start_time]').fill(`${todayDate}T19:00`);
  await page.locator('[name=municipality]').selectOption('Weyburn');
  await page.locator('[name=location]').fill('Cugnet Centre');
  await page.locator('[type=submit]').click();
  await page.getByText('Event submitted! It is now waiting in the review queue.').waitFor();

  // 2. Review, auto-sync on login, tab counts, queue filter, undo toast, bulk approve, edit, and backup link
  await page.goto(`${base}/review.html`);
  assert.equal(await page.title(), 'Admin Dashboard — Community Calendar');
  await page.locator('[name=password]').fill('browser-test-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'Browser test community event' }).waitFor();
  await page.getByRole('heading', { name: 'Second browser community event' }).waitFor();
  assert.equal(await page.locator('button[data-filter="filtered"]').isVisible(), true);
  await page.waitForFunction(() => document.querySelector('[data-count-for="pending"]')?.textContent === '2');

  await page.waitForFunction(() => {
    const text = document.getElementById('admin-status')?.textContent || '';
    return text.includes('Collector ran: 0 active feeds configured');
  });
  await page.locator('#run-collector-btn').click();
  await page.waitForFunction(() => !document.getElementById('run-collector-btn')?.disabled);
  await page.waitForFunction(() => {
    const text = document.getElementById('scrape-runs')?.textContent || '';
    return text.includes('Python Collector');
  });

  // Queue search/municipality filter narrows without reloading
  await page.locator('#admin-town').selectOption('Estevan');
  assert.equal(await page.getByRole('heading', { name: 'Second browser community event' }).isVisible(), false);
  assert.equal(await page.getByRole('heading', { name: 'Browser test community event' }).isVisible(), true);
  await page.locator('#admin-town').selectOption('');
  await page.getByRole('heading', { name: 'Second browser community event' }).waitFor();

  // Edit first event and confirm provenance badge and spelled-out date formatting
  await page.locator('.provenance-badge').filter({ hasText: 'Community Form' }).first().waitFor();
  const adminDateText = (await page.locator('.review-card-datetime').first().textContent()).trim();
  assert.match(adminDateText, fullDatePattern);
  assert.match(adminDateText, /\b\d{1,2}:\d{2}\s(?:AM|PM)\b/);
  await page.getByRole('button', { name: 'Edit', exact: true }).first().click();
  await page.locator('#edit-form [name=title]').fill('Edited browser event');
  await page.getByRole('button', { name: 'Save Changes' }).click();
  await page.getByRole('heading', { name: 'Edited browser event' }).waitFor();

  // Single approve triggers Undo toast, and Undo restores pending count to 2
  await page.getByRole('button', { name: 'Approve', exact: true }).first().click();
  await page.locator('#undo-toast').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('[data-count-for="pending"]')?.textContent === '1');
  await page.locator('#undo-action-btn').click();
  await page.waitForFunction(() => document.querySelector('[data-count-for="pending"]')?.textContent === '2');

  // Bulk Select All + Approve Selected moves both to Live Approved
  await page.locator('#select-all-events').check();
  await page.locator('#bulk-approve-btn').click();
  await page.getByText('No events in this view.').waitFor();
  await page.waitForFunction(() =>
    document.querySelector('[data-count-for="pending"]')?.textContent === '0'
    && document.querySelector('[data-count-for="approved"]')?.textContent === '2');

  // Ingest an external Sports event with generic category "Events" and approve it via the admin queue UI
  const ingestRes = await fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Ingest-Key': 'browser-test-ingest-key',
    },
    body: JSON.stringify({
      events: [{
        title: 'Weyburn Red Wings VS. Humboldt Broncos',
        description: 'SJHL regular season game at Crescent Point Place.',
        start_time: `${todayDate}T19:30`,
        municipality: 'Weyburn',
        location: 'Crescent Point Place',
        category: 'Events',
        source_name: 'Weyburn Tourism Events',
        source_url: 'https://weyburntourism.com/event/red-wings-vs-broncos',
      }],
    }),
  });
  assert.equal(ingestRes.status, 200);
  await page.locator('button[data-filter="pending"]').click();
  await page.getByRole('heading', { name: 'Weyburn Red Wings VS. Humboldt Broncos' }).waitFor();
  await page.getByRole('button', { name: 'Approve', exact: true }).first().click();
  await page.waitForFunction(() =>
    document.querySelector('[data-count-for="pending"]')?.textContent === '0'
    && document.querySelector('[data-count-for="approved"]')?.textContent === '3');

  await page.getByRole('button', { name: 'Live Approved' }).click();
  await page.getByRole('heading', { name: 'Edited browser event' }).waitFor();
  await page.getByRole('link', { name: 'View Live Page' }).first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('#download-backup-btn').getAttribute('href'), '/api/admin/backup');

  // Edit Second browser community event's category to Family to exercise manual_override lock + Re-classify Unlocked button
  const secondCardEditBtn = page.locator('#queue article.card')
    .filter({ has: page.getByRole('heading', { name: 'Second browser community event' }) })
    .getByRole('button', { name: 'Edit', exact: true });
  await secondCardEditBtn.click();
  await page.locator('#edit-form [name=category]').selectOption('Family');
  await page.getByRole('button', { name: 'Save Changes' }).click();
  await page.locator('#queue article.card')
    .filter({ has: page.getByRole('heading', { name: 'Second browser community event' }) })
    .locator('.provenance-locked')
    .waitFor({ state: 'visible' });

  await page.locator('#reclassify-unlocked-btn').click();
  await page.waitForFunction(() => {
    const text = document.getElementById('admin-status')?.textContent || '';
    return text.includes('manual lock(s) preserved');
  });
  await page.locator('#queue article.card')
    .filter({ has: page.getByRole('heading', { name: 'Second browser community event' }) })
    .locator('.provenance-locked')
    .waitFor({ state: 'visible' });

  // Metadata-only re-scrape and metadata-only proposed snapshots produce zero empty "Source update" cards
  const metaReingestRes = await fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Ingest-Key': 'browser-test-ingest-key',
    },
    body: JSON.stringify({
      events: [{
        title: 'Weyburn Red Wings VS. Humboldt Broncos',
        description: 'SJHL regular season game at Crescent Point Place.',
        start_time: `${todayDate}T19:30`,
        municipality: 'Weyburn',
        location: 'Crescent Point Place',
        category: 'Sports',
        source_name: 'Weyburn Tourism Events',
        source_url: 'https://weyburntourism.com/event/red-wings-vs-broncos',
        classification_source: 'keyword_rule',
        classifier_version: 'rule-v99',
        raw_payload_json: JSON.stringify({ title: 'Weyburn Red Wings VS. Humboldt Broncos', rescrape: 2 }),
      }],
    }),
  });
  assert.equal(metaReingestRes.status, 200);
  const metaReingestBody = await metaReingestRes.json();
  assert.equal(metaReingestBody.unchanged, 1);

  const wingsSourceRow = db.prepare("SELECT * FROM source_events WHERE source_id = 'https://weyburntourism.com/event/red-wings-vs-broncos'").get();
  assert.ok(wingsSourceRow);
  const wingsEventRow = db.prepare('SELECT * FROM events WHERE id = ?').get(wingsSourceRow.event_id);
  const metadataOnlyProposed = JSON.stringify({
    ...JSON.parse(wingsSourceRow.snapshot),
    raw_payload_json: '{"stale":true}',
    content_hash: 'f'.repeat(64),
    classification_source: 'manual_override',
    classifier_version: 'rule-v0',
    category_locked: Number(wingsEventRow.category_locked || 0),
    updated_at: '2025-01-01T00:00:00Z',
  });
  db.prepare('UPDATE source_events SET proposed = ? WHERE source_name = ? AND source_id = ?')
    .run(metadataOnlyProposed, wingsSourceRow.source_name, wingsSourceRow.source_id);

  await page.reload();
  await page.waitForFunction(() => {
    const runsEl = document.getElementById('scrape-runs');
    return Boolean(runsEl && runsEl.textContent && runsEl.textContent.includes('Python Collector'));
  });
  assert.equal(await page.locator('#imports article.card').count(), 0, 'Expected zero empty Source update cards for metadata-only diffs');

  // Open Import history and expand skipped details from the unchanged duplicate ingest above
  await page.locator('#import-history-details summary').click();
  const initialSkippedBtn = page.locator('#scrape-runs button.scrape-skipped-toggle', { hasText: 'Show skipped (1)' }).first();
  await initialSkippedBtn.waitFor({ state: 'visible' });
  const skippedRunId = await initialSkippedBtn.getAttribute('data-toggle-skipped');
  const skippedToggleBtn = page.locator(`#scrape-runs button[data-toggle-skipped="${skippedRunId}"]`);
  assert.equal(await skippedToggleBtn.getAttribute('aria-expanded'), 'false');
  await skippedToggleBtn.click();
  assert.equal(await skippedToggleBtn.getAttribute('aria-expanded'), 'true');
  assert.equal((await skippedToggleBtn.textContent()).trim(), 'Hide skipped (1)');
  const skippedPanel = page.locator(`#${await skippedToggleBtn.getAttribute('aria-controls')}`);
  await skippedPanel.waitFor({ state: 'visible' });
  assert.match(await skippedPanel.textContent(), /Weyburn Red Wings VS\. Humboldt Broncos/);
  assert.match(await skippedPanel.locator('.skip-reason-badge').first().textContent(), /Unchanged duplicate/);
  assert.equal(await page.locator('#scrape-runs [style]').count(), 0, 'Expected zero inline styles inside Import history');
  await skippedToggleBtn.click();
  await skippedPanel.waitFor({ state: 'hidden' });
  assert.equal(await skippedToggleBtn.getAttribute('aria-expanded'), 'false');
  await page.locator('#import-history-details summary').click();

  db.prepare('UPDATE source_events SET proposed = NULL WHERE source_name = ? AND source_id = ?')
    .run(wingsSourceRow.source_name, wingsSourceRow.source_id);

  // URL diff cells in "Source changes" render real clickable links opening in new tab, and Resolve clears cleanly
  const urlDiffProposed = JSON.stringify({
    ...JSON.parse(wingsSourceRow.snapshot),
    photo_url: 'https://weyburntourism.com/images/red-wings-poster.jpg',
    virtual_url: 'https://tickets.weyburntourism.com/game/101',
    description: 'Updated details at https://weyburntourism.com/game-day-info.',
  });
  db.prepare('UPDATE source_events SET proposed = ? WHERE source_name = ? AND source_id = ?')
    .run(urlDiffProposed, wingsSourceRow.source_name, wingsSourceRow.source_id);

  await page.reload();
  const sourceUpdateCard = page.locator('#imports article.card').first();
  await sourceUpdateCard.waitFor({ state: 'visible' });
  const photoDiffLink = sourceUpdateCard.locator('td a.diff-cell-link', { hasText: 'https://weyburntourism.com/images/red-wings-poster.jpg' });
  await photoDiffLink.waitFor({ state: 'visible' });
  assert.equal(await photoDiffLink.getAttribute('href'), 'https://weyburntourism.com/images/red-wings-poster.jpg');
  assert.equal(await photoDiffLink.getAttribute('target'), '_blank');
  assert.equal(await photoDiffLink.getAttribute('rel'), 'noopener noreferrer');

  const virtualDiffLink = sourceUpdateCard.locator('td a.diff-cell-link', { hasText: 'https://tickets.weyburntourism.com/game/101' });
  assert.equal(await virtualDiffLink.getAttribute('href'), 'https://tickets.weyburntourism.com/game/101');
  assert.equal(await virtualDiffLink.getAttribute('target'), '_blank');
  assert.equal(await virtualDiffLink.getAttribute('rel'), 'noopener noreferrer');

  const inlineDescLink = sourceUpdateCard.locator('td a.diff-cell-link', { hasText: 'https://weyburntourism.com/game-day-info' });
  assert.equal(await inlineDescLink.getAttribute('href'), 'https://weyburntourism.com/game-day-info');
  assert.equal(await page.locator('#imports [style]').count(), 0, 'Expected zero inline styles inside Source changes table');

  await sourceUpdateCard.getByRole('button', { name: 'Keep current details' }).click();
  await page.waitForFunction(() => document.querySelectorAll('#imports article.card').length === 0);

  // Verify improved review card typography, 65ch measure, and long-description expand/collapse toggle
  const longDescriptionText = 'Join certified aquatic instructors for an extended winter safety and lifeguarding preparation session at the Access Communications Aquatic Centre. Bring swimwear, towel, water bottle, and sneakers for deck drills. Youth aged 12 to 17 welcome with parental consent form completed at the front desk; registration closes 48 hours prior.';
  const longIngestRes = await fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Ingest-Key': 'browser-test-ingest-key',
    },
    body: JSON.stringify({
      events: [{
        title: 'Long Description Policy Class',
        description: longDescriptionText,
        start_time: `${todayDate}T16:00`,
        municipality: 'Estevan',
        location: 'Access Communications Aquatic Centre',
        category: 'Sports',
        source_name: 'Estevan Pool & Rinks',
        source_url: 'https://estevan.ca/recreation/lifeguard-prep-long',
      }],
    }),
  });
  assert.equal(longIngestRes.status, 200);
  await page.locator('button[data-filter="pending"]').click();
  const longCard = page.locator('#queue article.review-card')
    .filter({ has: page.getByRole('heading', { name: 'Long Description Policy Class' }) });
  await longCard.waitFor({ state: 'visible' });

  const cardTypeMetrics = await longCard.evaluate(card => {
    const desc = card.querySelector('.review-card-description');
    const meta = card.querySelector('.review-card-meta');
    const badge = card.querySelector('.provenance-badge');
    return {
      descFontPx: desc ? parseFloat(getComputedStyle(desc).fontSize) : 0,
      metaFontPx: meta ? parseFloat(getComputedStyle(meta).fontSize) : 0,
      badgeFontPx: badge ? parseFloat(getComputedStyle(badge).fontSize) : 0,
    };
  });
  assert.ok(cardTypeMetrics.descFontPx >= 16, `Expected description >= 16px, got ${cardTypeMetrics.descFontPx}`);
  assert.ok(cardTypeMetrics.metaFontPx >= 15, `Expected meta >= 15px, got ${cardTypeMetrics.metaFontPx}`);
  assert.ok(cardTypeMetrics.badgeFontPx >= 14, `Expected provenance badge >= 14px, got ${cardTypeMetrics.badgeFontPx}`);

  const toggleBtn = longCard.locator('button.review-desc-toggle');
  await toggleBtn.waitFor({ state: 'visible' });
  assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'false');
  assert.equal((await toggleBtn.textContent()).trim(), 'Show full description');
  assert.match(await longCard.locator('.review-card-description').textContent(), /…$/);
  await toggleBtn.click();
  assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'true');
  assert.equal((await toggleBtn.textContent()).trim(), 'Show less');
  assert.match(await longCard.locator('.review-card-description').textContent(), /registration closes 48 hours prior\./);
  await toggleBtn.click();
  assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'false');
  assert.equal((await toggleBtn.textContent()).trim(), 'Show full description');

  db.prepare("DELETE FROM source_events WHERE source_id = 'https://estevan.ca/recreation/lifeguard-prep-long'").run();
  db.prepare("DELETE FROM events WHERE title = 'Long Description Policy Class'").run();

  // Verify scraped event images render as thumbnails on /review.html and broken images hide cleanly
  mkdirSync(process.env.UPLOAD_DIR, { recursive: true });
  const reviewThumbBuf = await sharp({ create: { width: 224, height: 156, channels: 3, background: '#183d6b' } }).jpeg().toBuffer();
  writeFileSync(join(process.env.UPLOAD_DIR, 'review-card-thumb.jpg'), reviewThumbBuf);
  writeFileSync(join(process.env.UPLOAD_DIR, 'corrupt-broken-thumb.jpg'), Buffer.from('not-a-valid-jpeg-image'));
  const reviewImgIngestRes = await fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Ingest-Key': 'browser-test-ingest-key',
    },
    body: JSON.stringify({
      events: [
        {
          title: 'Scraped Event With Valid Thumbnail',
          description: 'Scraped listing with local thumbnail.',
          start_time: `${todayDate}T18:00`,
          municipality: 'Estevan',
          location: 'Affinity Place',
          image_url: '/uploads/review-card-thumb.jpg',
          source_name: 'Estevan Arts Council',
          source_url: 'https://estevanartscouncil.org/events/valid-thumb',
        },
        {
          title: 'Scraped Event With Broken Thumbnail',
          description: 'Scraped listing whose remote image fails to decode.',
          start_time: `${todayDate}T18:30`,
          municipality: 'Estevan',
          location: 'Affinity Place',
          photo_url: '/uploads/corrupt-broken-thumb.jpg',
          source_name: 'Estevan Arts Council',
          source_url: 'https://estevanartscouncil.org/events/broken-thumb',
        },
      ],
    }),
  });
  assert.equal(reviewImgIngestRes.status, 200);
  await page.reload();

  const validThumbCard = page.locator('#queue article.review-card')
    .filter({ has: page.getByRole('heading', { name: 'Scraped Event With Valid Thumbnail' }) });
  await validThumbCard.waitFor({ state: 'visible' });
  const validThumbImg = validThumbCard.locator('a.review-card-thumb-link img.review-card-thumb');
  await validThumbImg.waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const img = document.querySelector('#queue img.review-card-thumb[src="/uploads/review-card-thumb.jpg"]');
    return Boolean(img && img.complete && img.naturalWidth > 0);
  });
  assert.equal(await validThumbCard.locator('a.review-card-thumb-link').getAttribute('target'), '_blank');
  assert.equal(await validThumbCard.locator('a.review-card-thumb-link').getAttribute('rel'), 'noopener noreferrer');

  const brokenThumbCard = page.locator('#queue article.review-card')
    .filter({ has: page.getByRole('heading', { name: 'Scraped Event With Broken Thumbnail' }) });
  await brokenThumbCard.waitFor({ state: 'visible' });
  await page.waitForFunction(() => !document.querySelector('#queue img.review-card-thumb[src="/uploads/corrupt-broken-thumb.jpg"]'));
  assert.equal(await brokenThumbCard.locator('.review-card-thumb-link').count(), 0);
  assert.equal(await page.locator('#queue [style]').count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  db.prepare("DELETE FROM source_events WHERE source_id IN ('https://estevanartscouncil.org/events/valid-thumb', 'https://estevanartscouncil.org/events/broken-thumb')").run();
  db.prepare("DELETE FROM events WHERE title IN ('Scraped Event With Valid Thumbnail', 'Scraped Event With Broken Thumbnail')").run();
  await page.reload();

  // Verify collector running state & pixelated matrix animation inside #run-collector-btn across navigation/reload
  assert.equal(await page.locator('#collector-vortex').count(), 0, 'Standalone swirl indicator should be removed');
  const idleBtnBox = await page.locator('#run-collector-btn').boundingBox();
  assert.ok(idleBtnBox && idleBtnBox.width >= 180 && idleBtnBox.height >= 44);

  holdNextCollectorRun();
  await page.locator('#run-collector-btn').click();
  await page.waitForFunction(() => document.getElementById('run-collector-btn')?.classList.contains('is-running'));
  await page.locator('#collector-live-panel').waitFor({ state: 'visible' });
  await page.locator('#collector-progress-bar').waitFor({ state: 'visible' });
  await page.locator('#collector-terminal-log').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#collector-terminal-toggle').getAttribute('aria-expanded'), 'false');
  assert.equal((await page.locator('#collector-terminal-toggle').textContent()).trim(), 'Show log');
  await page.locator('#collector-terminal-toggle').click();
  await page.locator('#collector-terminal-log').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#collector-terminal-toggle').getAttribute('aria-expanded'), 'true');
  assert.equal((await page.locator('#collector-terminal-toggle').textContent()).trim(), 'Hide log');
  await page.locator('#collector-terminal-toggle').click();
  await page.locator('#collector-terminal-log').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#collector-terminal-toggle').getAttribute('aria-expanded'), 'false');
  assert.equal((await page.locator('#collector-terminal-toggle').textContent()).trim(), 'Show log');
  assert.equal(await page.locator('#run-collector-btn').isDisabled(), true);
  assert.equal(await page.locator('#run-collector-btn').getAttribute('aria-busy'), 'true');
  assert.equal((await page.locator('#run-collector-btn .collector-btn-label').textContent()).trim(), 'Running collector...');
  assert.equal(
    await page.locator('#run-collector-btn .collector-matrix-bg').evaluate(el => getComputedStyle(el).opacity),
    '1',
  );
  const runningBtnBox = await page.locator('#run-collector-btn').boundingBox();
  assert.ok(
    runningBtnBox
    && Math.abs(runningBtnBox.width - idleBtnBox.width) <= 1
    && Math.abs(runningBtnBox.height - idleBtnBox.height) <= 1,
    `Expected stable button size across idle/running (${idleBtnBox.width}x${idleBtnBox.height} vs ${runningBtnBox?.width}x${runningBtnBox?.height})`,
  );

  await page.goto(base);
  await page.goto(`${base}/review.html`);
  await page.waitForFunction(() => document.getElementById('run-collector-btn')?.classList.contains('is-running'));
  await page.locator('#collector-live-panel').waitFor({ state: 'visible' });
  await page.locator('#collector-progress-bar').waitFor({ state: 'visible' });
  await page.locator('#collector-terminal-log').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#collector-terminal-toggle').getAttribute('aria-expanded'), 'false');
  assert.equal((await page.locator('#collector-terminal-toggle').textContent()).trim(), 'Show log');
  assert.equal(await page.locator('#run-collector-btn').isDisabled(), true);
  assert.equal(await page.locator('#run-collector-btn').getAttribute('aria-busy'), 'true');
  assert.equal((await page.locator('#run-collector-btn .collector-btn-label').textContent()).trim(), 'Running collector...');
  assert.equal(
    await page.locator('#run-collector-btn .collector-matrix-bg').evaluate(el => getComputedStyle(el).opacity),
    '1',
  );
  assert.match(await page.locator('#admin-status').textContent(), /Collector run in progress/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  releaseCollectorRun();
  await page.waitForFunction(() => {
    const btn = document.getElementById('run-collector-btn');
    return Boolean(btn && !btn.disabled && !btn.classList.contains('is-running'));
  });
  await page.locator('#collector-panel-dismiss').waitFor({ state: 'visible' });

  // Expanding log before starting a new collector run resets the log back to hidden
  await page.locator('#collector-terminal-toggle').click();
  await page.locator('#collector-terminal-log').waitFor({ state: 'visible' });
  holdNextCollectorRun();
  await page.locator('#run-collector-btn').click();
  await page.waitForFunction(() => document.getElementById('run-collector-btn')?.classList.contains('is-running'));
  await page.locator('#collector-terminal-log').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#collector-terminal-toggle').getAttribute('aria-expanded'), 'false');
  assert.equal((await page.locator('#collector-terminal-toggle').textContent()).trim(), 'Show log');
  releaseCollectorRun();
  await page.waitForFunction(() => {
    const btn = document.getElementById('run-collector-btn');
    return Boolean(btn && !btn.disabled && !btn.classList.contains('is-running'));
  });
  await page.locator('#collector-panel-dismiss').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#collector-live-panel [style]').count(), 0);
  assert.equal(await page.locator('#run-collector-btn').getAttribute('aria-busy'), 'false');
  assert.equal((await page.locator('#run-collector-btn .collector-btn-label').textContent()).trim(), 'Run Collector Now');

  const hasUniqueIdsAdmin = await page.evaluate(() => {
    const ids = [...document.querySelectorAll('[id]')].map(el => el.id);
    return new Set(ids).size === ids.length;
  });
  assert.equal(hasUniqueIdsAdmin, true, 'Duplicate DOM IDs found on review.html');

  // Attach a valid local JPEG thumbnail to an approved card to test Agenda right-side layout & mobile stacking
  mkdirSync(process.env.UPLOAD_DIR, { recursive: true });
  const thumbBuffer = await sharp({ create: { width: 320, height: 220, channels: 3, background: '#0f294a' } }).jpeg().toBuffer();
  writeFileSync(join(process.env.UPLOAD_DIR, 'browser-card-thumb.jpg'), thumbBuffer);
  db.prepare("UPDATE events SET photo_url = '/uploads/browser-card-thumb.jpg' WHERE title = ?")
    .run('Weyburn Red Wings VS. Humboldt Broncos');

  // 3. Desktop public calendar: Agenda default, right-side card excerpt/thumbnail, live facet counts & switcher
  await page.goto(base);
  await page.locator('#nav-admin-link').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#view-agenda').getAttribute('aria-pressed'), 'true');
  const agendaLink = page.locator('#agenda-view a').filter({ hasText: 'Edited browser event' }).first();
  await agendaLink.waitFor({ state: 'visible' });
  await page.locator('#agenda-view a').filter({ hasText: 'Weyburn Red Wings VS. Humboldt Broncos' }).first().waitFor({ state: 'visible' });

  const wingsCard = page.locator('#agenda-view article.event-card')
    .filter({ has: page.getByRole('heading', { name: 'Weyburn Red Wings VS. Humboldt Broncos' }) })
    .first();
  const wingsThumb = wingsCard.locator('.event-card-thumb');
  await wingsThumb.waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const img = document.querySelector('#agenda-view .event-card-thumb');
    return Boolean(img && img.complete && img.naturalWidth > 0);
  });
  const desktopCardMetrics = await wingsCard.evaluate(card => {
    const mainBox = card.querySelector('.event-card-main')?.getBoundingClientRect();
    const asideBox = card.querySelector('.event-card-aside')?.getBoundingClientRect();
    const img = card.querySelector('.event-card-thumb');
    return {
      mainRight: mainBox ? Math.round(mainBox.right) : 0,
      asideLeft: asideBox ? Math.round(asideBox.left) : 0,
      objectFit: img ? getComputedStyle(img).objectFit : '',
    };
  });
  assert.equal(desktopCardMetrics.objectFit, 'cover');
  assert.ok(desktopCardMetrics.asideLeft >= desktopCardMetrics.mainRight - 4, `Expected aside on right side on desktop (${desktopCardMetrics.asideLeft} vs ${desktopCardMetrics.mainRight})`);

  // Clickable description opens /event.html cleanly while keeping a.map-pill-link independent
  const wingsSummaryLink = wingsCard.locator('.event-summary a.event-summary-link');
  await wingsSummaryLink.waitFor({ state: 'visible' });
  assert.match(await wingsSummaryLink.getAttribute('href') || '', /^\/event\.html\?id=\d+/);
  assert.equal(await wingsSummaryLink.evaluate(el => getComputedStyle(el).cursor), 'pointer');
  assert.equal(await wingsCard.locator('.event-summary a.map-pill-link').count(), 0);
  const wingsMapPill = wingsCard.locator('a.map-pill-link');
  assert.equal(await wingsMapPill.getAttribute('target'), '_blank');
  assert.equal(await wingsMapPill.getAttribute('rel'), 'noopener noreferrer');
  await wingsSummaryLink.click();
  await page.getByRole('heading', { name: 'Weyburn Red Wings VS. Humboldt Broncos' }).waitFor();
  assert.equal(new URL(page.url()).pathname, '/event.html');
  await page.locator('#back-to-calendar-link').click();
  await page.locator('#agenda-view a').filter({ hasText: 'Weyburn Red Wings VS. Humboldt Broncos' }).first().waitFor({ state: 'visible' });

  // Verify live town counts, highest-count-first sorting, All Towns pinned at top, and new First Nations options
  const townOptions = await page.locator('#town option').allTextContents();
  assert.equal(townOptions[0], 'All Towns (3)');
  assert.equal(townOptions[1], 'Weyburn (2)');
  assert.equal(townOptions[2], 'Estevan (1)');
  assert.ok(townOptions.includes('Macoun (0)'), 'Expected Macoun (0) in town dropdown');
  assert.ok(townOptions.includes('Pheasant Rump Nakota First Nation (0)'), 'Expected Pheasant Rump Nakota First Nation (0) in town dropdown');
  assert.ok(townOptions.includes('White Bear First Nations (0)'), 'Expected White Bear First Nations (0) in town dropdown');
  const zeroTownLabels = townOptions.slice(3);
  assert.ok(zeroTownLabels.every(label => label.endsWith(' (0)')));
  const zeroTownNames = zeroTownLabels.map(label => label.replace(/ \(0\)$/, ''));
  assert.deepEqual(
    zeroTownNames,
    [...zeroTownNames].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' })),
    'Expected alphabetical tie-breaker sorting for zero-count towns',
  );

  // Verify live category chip counts & highest-count-first sorting with All Categories pinned first (and zero "Other" chip)
  assert.equal(await page.locator('#category-chips .cat-chip[data-category="Other"]').count(), 0);
  const chipOrder = await page.locator('#category-chips .cat-chip').evaluateAll(chips =>
    chips.map(chip => ({
      category: chip.dataset.category || '',
      count: Number(chip.querySelector('[data-cat-count]')?.textContent || '-1'),
    })),
  );
  assert.deepEqual(chipOrder, [
    { category: '', count: 3 },
    { category: 'Community', count: 1 },
    { category: 'Family', count: 1 },
    { category: 'Sports', count: 1 },
    { category: 'Arts', count: 0 },
  ]);

  const hasUniqueIdsDesktop = await page.evaluate(() => {
    const ids = [...document.querySelectorAll('[id]')].map(el => el.id);
    return new Set(ids).size === ids.length;
  });
  assert.equal(hasUniqueIdsDesktop, true, 'Duplicate DOM IDs found in desktop view');

  const badgeIconCount = await page.locator('#agenda-view .cat-badge svg[aria-hidden="true"]').count();
  assert.ok(badgeIconCount >= 1, 'Expected accessible category badge with aria-hidden SVG icon');

  const agendaDayText = (await page.locator('#agenda-view .agenda-day-heading').first().textContent()).trim();
  assert.match(agendaDayText, fullDatePattern);
  const agendaCardDateText = (await page.locator('#agenda-view .event-datetime').first().textContent()).trim();
  assert.match(agendaCardDateText, fullDatePattern);
  assert.match(agendaCardDateText, /\b\d{1,2}:\d{2}\s(?:AM|PM)\b/);
  const tileMonth = (await page.locator('#agenda-view .date-tile-month').first().textContent()).trim();
  const tileDay = (await page.locator('#agenda-view .date-tile-day').first().textContent()).trim();
  const tileWeekday = (await page.locator('#agenda-view .date-tile-weekday').first().textContent()).trim();
  assert.match(tileMonth, /^[A-Z]{3}$/);
  assert.match(tileDay, /^\d{1,2}$/);
  assert.match(tileWeekday, /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)$/);

  await page.locator('#view-month').click();
  await page.waitForFunction(() => window.location.search.includes('view=month'));
  await page.locator('#calendar .fc-event-title').filter({ hasText: 'Edited browser event' }).waitFor();

  await page.locator('#view-week').click();
  await page.waitForFunction(() => window.location.search.includes('view=week'));

  await page.locator('#view-agenda').click();
  await page.locator('#town').selectOption('Estevan');
  await page.waitForFunction(() => window.location.search.includes('town=Estevan'));
  await page.locator('button.cat-chip[data-category="Arts"]').click();
  await page.waitForFunction(() => window.location.search.includes('category=Arts'));
  await page.getByRole('heading', { name: 'No Arts events found' }).waitFor();
  await page.locator('#reset-category-btn').waitFor({ state: 'visible' });
  await page.locator('#reset-category-btn').click();
  await page.locator('#agenda-view a').filter({ hasText: 'Edited browser event' }).first().waitFor({ state: 'visible' });

  await page.locator('#view-month').click();
  await page.locator('button.cat-chip[data-category="Sports"]').click();
  await page.locator('#calendar-empty-banner').waitFor({ state: 'visible' });
  assert.match(await page.locator('#calendar-empty-banner').textContent(), /Sports/);
  await page.locator('#banner-reset-category-btn').click();
  await page.locator('#calendar-empty-banner').waitFor({ state: 'hidden' });
  await page.locator('#calendar .fc-event-title').filter({ hasText: 'Edited browser event' }).waitFor();

  await page.locator('#view-agenda').click();
  await page.locator('button.cat-chip[data-category="Community"]').click();
  await page.waitForFunction(() => window.location.search.includes('category=Community'));
  const icsSubscribeHref = await page.locator('#ics-subscribe-link').getAttribute('href');
  assert.match(icsSubscribeHref, /town=Estevan/);
  assert.match(icsSubscribeHref, /category=Community/);

  // 4. Event detail navigation, authenticated Admin Queue link, Add to Calendar (Google/Apple/Outlook without localhost), and Schema.org JSON-LD
  await page.locator('#agenda-view a').filter({ hasText: 'Edited browser event' }).first().click();
  await page.getByRole('heading', { name: 'Edited browser event' }).waitFor();
  await page.locator('#nav-admin-link').waitFor({ state: 'visible' });
  const detailScheduleText = (await page.locator('.event-detail-schedule').textContent()).replace(/\s+/g, ' ').trim();
  const detailDateText = (await page.locator('.event-detail-date').textContent()).trim();
  const detailTimeText = (await page.locator('.event-detail-time').textContent()).trim();
  assert.match(detailDateText, fullDatePattern);
  assert.match(detailTimeText, /\b\d{1,2}:\d{2}\s(?:AM|PM)\b/);
  assert.match(detailScheduleText, /(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4}.*\b\d{1,2}:\d{2}\s(?:AM|PM)\b/);
  assert.match(await page.getByRole('link', { name: 'Share on Facebook' }).getAttribute('href'), /sharer.php\?u=/);

  // Verify Google Calendar, Apple Calendar (.ics), and Outlook links + >=44px tap targets + zero inline styles + zero localhost leakage
  const googleLink = page.locator('#event-google-cal-link');
  const icsLink = page.locator('#event-ics-link');
  const outlookLink = page.locator('#event-outlook-cal-link');
  await googleLink.waitFor({ state: 'visible' });
  await icsLink.waitFor({ state: 'visible' });
  await outlookLink.waitFor({ state: 'visible' });

  for (const link of [googleLink, icsLink, outlookLink]) {
    const box = await link.boundingBox();
    assert.ok(box && box.height >= 44 && box.width >= 44, 'Expected >= 44x44px tap target on Add to Calendar button');
  }
  assert.equal(await page.locator('[style]').count(), 0, 'Expected zero inline style attributes on event detail page');

  const googleUrl = new URL(await googleLink.getAttribute('href'));
  assert.equal(`${googleUrl.origin}${googleUrl.pathname}`, 'https://calendar.google.com/calendar/render');
  assert.equal(googleUrl.searchParams.get('action'), 'TEMPLATE');
  assert.equal(googleUrl.searchParams.get('text'), 'Edited browser event');
  assert.equal(googleUrl.searchParams.get('ctz'), 'America/Regina');
  assert.match(googleUrl.searchParams.get('dates') || '', /^\d{8}T\d{6}\/\d{8}T\d{6}$/);
  assert.match(googleUrl.searchParams.get('location') || '', /Affinity Place/);
  assert.doesNotMatch(googleUrl.searchParams.get('details') || '', /localhost|127\.0\.0\.1/);
  assert.equal(await googleLink.getAttribute('target'), '_blank');
  assert.equal(await googleLink.getAttribute('rel'), 'noopener noreferrer');

  const icsHref = await icsLink.getAttribute('href');
  assert.match(icsHref, /^\/events\/\d+\.ics$/);
  assert.match(await icsLink.getAttribute('download') || '', /^event-\d+\.ics$/);
  assert.match(await icsLink.textContent(), /Apple Calendar \(\.ics\)/);

  const outlookUrl = new URL(await outlookLink.getAttribute('href'));
  assert.equal(`${outlookUrl.origin}${outlookUrl.pathname}`, 'https://outlook.live.com/calendar/0/deeplink/compose');
  assert.equal(outlookUrl.searchParams.get('rru'), 'addevent');
  assert.equal(outlookUrl.searchParams.get('subject'), 'Edited browser event');
  assert.match(outlookUrl.searchParams.get('startdt') || '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.match(outlookUrl.searchParams.get('enddt') || '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.match(outlookUrl.searchParams.get('location') || '', /Affinity Place/);
  assert.doesNotMatch(outlookUrl.searchParams.get('body') || '', /localhost|127\.0\.0\.1/);
  assert.equal(await outlookLink.getAttribute('target'), '_blank');
  assert.equal(await outlookLink.getAttribute('rel'), 'noopener noreferrer');
  const detailJsonLd = await page.evaluate(() => {
    const script = document.querySelector('script[type="application/ld+json"]');
    return script ? JSON.parse(script.textContent) : null;
  });
  assert.ok(detailJsonLd, 'Expected JSON-LD script on event detail page');
  assert.equal(detailJsonLd['@context'], 'https://schema.org');
  assert.equal(detailJsonLd['@type'], 'Event');
  assert.equal(detailJsonLd.name, 'Edited browser event');
  assert.equal(detailJsonLd.eventAttendanceMode, 'https://schema.org/OfflineEventAttendanceMode');
  assert.equal(detailJsonLd.location?.address?.addressRegion, 'SK');
  const hasUniqueIdsDetail = await page.evaluate(() => {
    const ids = [...document.querySelectorAll('[id]')].map(el => el.id);
    return new Set(ids).size === ids.length;
  });
  assert.equal(hasUniqueIdsDetail, true, 'Duplicate DOM IDs found on event detail page');

  // Verify external source event uses real source_url in Google Calendar & Outlook export links (and never localhost)
  await page.goto(base);
  await page.locator('#agenda-view a').filter({ hasText: 'Weyburn Red Wings VS. Humboldt Broncos' }).first().click();
  await page.getByRole('heading', { name: 'Weyburn Red Wings VS. Humboldt Broncos' }).waitFor();
  const sportsGoogleUrl = new URL(await page.locator('#event-google-cal-link').getAttribute('href'));
  const sportsOutlookUrl = new URL(await page.locator('#event-outlook-cal-link').getAttribute('href'));
  assert.match(sportsGoogleUrl.searchParams.get('details') || '', /https:\/\/weyburntourism\.com\/event\/red-wings-vs-broncos/);
  assert.doesNotMatch(sportsGoogleUrl.searchParams.get('details') || '', /localhost|127\.0\.0\.1/);
  assert.match(sportsOutlookUrl.searchParams.get('body') || '', /https:\/\/weyburntourism\.com\/event\/red-wings-vs-broncos/);
  assert.doesNotMatch(sportsOutlookUrl.searchParams.get('body') || '', /localhost|127\.0\.0\.1/);

  // Verify Admin Queue link also un-hides on submit.html when authenticated
  await page.goto(`${base}/submit.html`);
  await page.locator('#nav-admin-link').waitFor({ state: 'visible' });

  // 4b. Interactive Category, Venue/Location, and Status pills on Agenda, Day Detail, and /event.html
  const cancelledIngestRes = await fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Ingest-Key': 'browser-test-ingest-key',
    },
    body: JSON.stringify({
      events: [{
        title: 'Spring Watercolour Workshop',
        description: 'Cancelled watercolour painting class.',
        start_time: `${todayDate}T17:00`,
        municipality: 'Estevan',
        location: 'Estevan Arts Council Art Room',
        category: 'Arts',
        event_status: 'cancelled',
        source_name: 'Estevan Arts Council',
        source_url: 'https://estevanartscouncil.org/events/spring-watercolour',
      }],
    }),
  });
  assert.equal(cancelledIngestRes.status, 200);
  db.prepare("UPDATE events SET status = 'approved' WHERE title = ?").run('Spring Watercolour Workshop');

  await page.goto(base);
  await page.locator('#agenda-view a').filter({ hasText: 'Spring Watercolour Workshop' }).first().waitFor({ state: 'visible' });

  // Clicking Category pill filters in-place with explicit ?category= and one-click Clear filters bar
  await page.locator('#agenda-view button.cat-badge[data-filter-category="Arts"]').first().click();
  await page.waitForFunction(() => window.location.search.includes('category=Arts'));
  await page.locator('#agenda-view a').filter({ hasText: 'Weyburn Red Wings VS. Humboldt Broncos' }).waitFor({ state: 'detached' });
  assert.equal(new URL(page.url()).pathname, '/');
  assert.equal(new URL(page.url()).searchParams.get('category'), 'Arts');
  assert.equal(await page.locator('#category-chips .cat-chip[data-category="Arts"]').getAttribute('aria-pressed'), 'true');
  await page.locator('#active-filter-bar').waitFor({ state: 'visible' });
  await page.locator('#clear-category-filter-btn').waitFor({ state: 'visible' });
  await page.locator('#active-filter-clear-all-btn').waitFor({ state: 'visible' });
  assert.equal((await page.locator('#active-filter-clear-all-btn').textContent()).trim(), 'Clear filters');
  assert.equal(await page.locator('#agenda-view a').filter({ hasText: 'Spring Watercolour Workshop' }).count(), 1);
  assert.equal(await page.locator('#agenda-view a').filter({ hasText: 'Weyburn Red Wings VS. Humboldt Broncos' }).count(), 0);
  await page.locator('#active-filter-clear-all-btn').click();
  await page.locator('#active-filter-bar').waitFor({ state: 'hidden' });
  await page.locator('#agenda-view a').filter({ hasText: 'Weyburn Red Wings VS. Humboldt Broncos' }).first().waitFor({ state: 'visible' });
  assert.equal(new URL(page.url()).searchParams.get('category'), null);

  // Clicking Venue pill populates #search / explicit ?q= and resets cleanly via Clear filters
  await page.locator('#agenda-view button.place-pill[data-filter-venue="Crescent Point Place"]').first().click();
  await page.waitForFunction(() => new URLSearchParams(window.location.search).get('q') === 'Crescent Point Place');
  await page.locator('#agenda-view a').filter({ hasText: 'Spring Watercolour Workshop' }).waitFor({ state: 'detached' });
  assert.equal(new URL(page.url()).pathname, '/');
  assert.equal(new URL(page.url()).searchParams.get('q'), 'Crescent Point Place');
  assert.equal(await page.locator('#search').inputValue(), 'Crescent Point Place');
  await page.locator('#clear-search-filter-btn').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#agenda-view a').filter({ hasText: 'Weyburn Red Wings VS. Humboldt Broncos' }).count(), 1);
  assert.equal(await page.locator('#agenda-view a').filter({ hasText: 'Spring Watercolour Workshop' }).count(), 0);
  await page.locator('#active-filter-clear-all-btn').click();
  await page.locator('#active-filter-bar').waitFor({ state: 'hidden' });
  await page.locator('#agenda-view a').filter({ hasText: 'Spring Watercolour Workshop' }).first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('#search').inputValue(), '');
  assert.equal(new URL(page.url()).searchParams.get('q'), null);

  // Keyless query strings (e.g. ?Crescent+Point+Place&category=Sports) normalize immediately to explicit ?q=...
  await page.goto(`${base}/?Crescent+Point+Place&category=Sports`);
  await page.waitForFunction(() => {
    const p = new URLSearchParams(window.location.search);
    return p.get('q') === 'Crescent Point Place' && p.get('category') === 'Sports' && !p.has('Crescent Point Place');
  });
  assert.equal(await page.locator('#search').inputValue(), 'Crescent Point Place');
  assert.equal(await page.locator('#category-chips .cat-chip[data-category="Sports"]').getAttribute('aria-pressed'), 'true');
  await page.locator('#agenda-view a').filter({ hasText: 'Weyburn Red Wings VS. Humboldt Broncos' }).first().waitFor({ state: 'visible' });
  await page.locator('#active-filter-clear-all-btn').click();
  await page.locator('#active-filter-bar').waitFor({ state: 'hidden' });
  await page.locator('#agenda-view a').filter({ hasText: 'Spring Watercolour Workshop' }).first().waitFor({ state: 'visible' });
  assert.equal(new URL(page.url()).search, '');

  // Clicking Status pill filters to ?status=Cancelled with visible clear button and no /event.html navigation
  await page.locator('#agenda-view button.status-badge[data-filter-status="Cancelled"]').first().click();
  await page.waitForFunction(() => window.location.search.includes('status=Cancelled'));
  await page.locator('#agenda-view a').filter({ hasText: 'Weyburn Red Wings VS. Humboldt Broncos' }).waitFor({ state: 'detached' });
  assert.equal(new URL(page.url()).pathname, '/');
  await page.locator('#active-filter-bar').waitFor({ state: 'visible' });
  assert.match(await page.locator('#active-filter-bar').textContent(), /Cancelled/);
  assert.equal(await page.locator('#agenda-view a').filter({ hasText: 'Spring Watercolour Workshop' }).count(), 1);
  assert.equal(await page.locator('#agenda-view a').filter({ hasText: 'Weyburn Red Wings VS. Humboldt Broncos' }).count(), 0);
  await page.locator('#clear-status-filter-btn').click();
  await page.locator('#active-filter-bar').waitFor({ state: 'hidden' });
  await page.locator('#agenda-view a').filter({ hasText: 'Weyburn Red Wings VS. Humboldt Broncos' }).first().waitFor({ state: 'visible' });

  // Event detail page (/event.html) renders interactive filter links without inline styles
  await page.locator('#agenda-view a').filter({ hasText: 'Spring Watercolour Workshop' }).first().click();
  await page.getByRole('heading', { name: 'Spring Watercolour Workshop' }).waitFor();
  assert.equal(await page.locator('[style]').count(), 0, 'Expected zero inline style attributes with interactive pills on event.html');
  assert.equal(await page.locator('.event-detail-badges a.cat-badge').getAttribute('href'), '/?category=Arts');
  assert.equal(await page.locator('.event-detail-badges a.place-pill').getAttribute('href'), '/?q=Estevan%20Arts%20Council%20Art%20Room');
  assert.equal(await page.locator('.event-detail-badges a.status-badge').getAttribute('href'), '/?status=Cancelled');
  const eventMapHref = await page.locator('#event-map-link').getAttribute('href');
  assert.ok(eventMapHref && eventMapHref.startsWith('https://www.google.com/maps/search/?api=1&query='));
  assert.equal(await page.locator('#event-map-link').getAttribute('target'), '_blank');
  assert.equal(await page.locator('#event-map-link').getAttribute('rel'), 'noopener noreferrer');
  await page.locator('.event-detail-badges a.status-badge').click();
  await page.waitForFunction(() => new URL(window.location.href).pathname === '/' && window.location.search.includes('status=Cancelled'));
  await page.locator('#active-filter-bar').waitFor({ state: 'visible' });
  await page.locator('#agenda-view a').filter({ hasText: 'Spring Watercolour Workshop' }).first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('#agenda-view a').filter({ hasText: 'Spring Watercolour Workshop' }).count(), 1);
  assert.equal(await page.locator('#agenda-view a').filter({ hasText: 'Weyburn Red Wings VS. Humboldt Broncos' }).count(), 0);
  await page.locator('#clear-status-filter-btn').click();
  await page.locator('#active-filter-bar').waitFor({ state: 'hidden' });
  await page.locator('#agenda-view a').filter({ hasText: 'Weyburn Red Wings VS. Humboldt Broncos' }).first().waitFor({ state: 'visible' });

  // Day Detail panel pills in Month view also filter cleanly in-place
  await page.locator('#view-month').click();
  await page.locator('#calendar .fc-daygrid-day:has(.fc-daygrid-event) .fc-daygrid-day-top').first().click();
  await page.locator('#calendar-day-detail').waitFor({ state: 'visible' });
  const dayDetailSummaryLink = page.locator('#calendar-day-detail .event-summary a.event-summary-link').first();
  await dayDetailSummaryLink.waitFor({ state: 'visible' });
  assert.match(await dayDetailSummaryLink.getAttribute('href') || '', /^\/event\.html\?id=\d+/);
  await page.locator('#calendar-day-detail button.cat-badge[data-filter-category="Arts"]').first().click();
  await page.waitForFunction(() => window.location.search.includes('category=Arts'));
  assert.equal(new URL(page.url()).pathname, '/');
  await page.locator('#calendar .fc-daygrid-event').filter({ hasText: 'Spring Watercolour Workshop' }).first().waitFor({ state: 'visible' });
  await page.locator('#category-chips .cat-chip[data-category=""]').click();

  // 4c. Preserve view, date, and filters across /event.html navigation, Prev/Next stepping, Quick Presets & Month/Year jump
  const futureIngestRes = await fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Ingest-Key': 'browser-test-ingest-key',
    },
    body: JSON.stringify({
      events: [
        {
          title: 'March 2027 Estevan Expo',
          description: 'Annual spring tradeshow at Affinity Place.',
          start_time: '2027-03-14T10:00',
          end_time: '2027-03-14T17:00',
          municipality: 'Estevan',
          location: 'Affinity Place',
          category: 'Community',
          source_name: 'City of Estevan',
          source_url: 'https://estevan.ca/events/march-2027-expo',
        },
        {
          title: 'March 2027 Estevan Gala',
          description: 'Community fundraising banquet and gala dinner.',
          start_time: '2027-03-20T18:00',
          end_time: '2027-03-20T22:00',
          municipality: 'Estevan',
          location: 'Royal Canadian Legion Br. 60',
          category: 'Community',
          source_name: 'City of Estevan',
          source_url: 'https://estevan.ca/events/march-2027-gala',
        },
      ],
    }),
  });
  assert.equal(futureIngestRes.status, 200);
  db.prepare("UPDATE events SET status = 'approved' WHERE title IN ('March 2027 Estevan Expo', 'March 2027 Estevan Gala')").run();

  await page.goto(base);
  await page.locator('#view-month').click();
  await page.waitForFunction(() => window.location.search.includes('view=month'));
  await page.locator('#town').selectOption('Estevan');
  await page.locator('#category-chips .cat-chip[data-category="Community"]').click();
  await page.locator('#jump-month').selectOption('03');
  await page.locator('#jump-year').selectOption('2027');

  await page.waitForFunction(() =>
    window.location.search.includes('view=month')
    && window.location.search.includes('date=2027-03-01')
    && window.location.search.includes('town=Estevan')
    && window.location.search.includes('category=Community'),
  );
  await page.waitForFunction(() => document.querySelector('#calendar .fc-toolbar-title')?.textContent?.trim() === 'March 2027');
  await page.locator('#calendar .fc-daygrid-event').filter({ hasText: 'March 2027 Estevan Expo' }).first().waitFor({ state: 'visible' });

  // Open event detail, check contextual Back link & header Calendar link, step Next -> Prev, and click Back
  await page.locator('#calendar .fc-daygrid-event').filter({ hasText: 'March 2027 Estevan Expo' }).first().click();
  await page.getByRole('heading', { name: 'March 2027 Estevan Expo' }).waitFor();
  assert.equal(await page.locator('[style]').count(), 0, 'Expected zero inline style attributes with navigation controls on event.html');
  assert.match(await page.locator('#back-to-calendar-label').textContent(), /Back to Month View/);
  const backHref = await page.locator('#back-to-calendar-link').getAttribute('href');
  const headerCalHref = await page.locator('#nav-calendar-link').getAttribute('href');
  for (const href of [backHref, headerCalHref]) {
    const parsedBack = new URL(href, base);
    assert.equal(parsedBack.searchParams.get('view'), 'month');
    assert.equal(parsedBack.searchParams.get('date'), '2027-03-01');
    assert.equal(parsedBack.searchParams.get('town'), 'Estevan');
    assert.equal(parsedBack.searchParams.get('category'), 'Community');
  }

  await page.locator('#next-event-link').waitFor({ state: 'visible' });
  await page.locator('#next-event-link').click();
  await page.getByRole('heading', { name: 'March 2027 Estevan Gala' }).waitFor();
  await page.locator('#prev-event-link').waitFor({ state: 'visible' });
  await page.locator('#prev-event-link').click();
  await page.getByRole('heading', { name: 'March 2027 Estevan Expo' }).waitFor();

  await page.locator('#back-to-calendar-link').click();
  await page.waitForFunction(() =>
    new URL(window.location.href).pathname === '/'
    && window.location.search.includes('view=month')
    && window.location.search.includes('date=2027-03-01')
    && window.location.search.includes('town=Estevan')
    && window.location.search.includes('category=Community'),
  );
  await page.waitForFunction(() => document.querySelector('#calendar .fc-toolbar-title')?.textContent?.trim() === 'March 2027');
  assert.equal(await page.locator('#town').inputValue(), 'Estevan');
  assert.equal(await page.locator('#category-chips .cat-chip[data-category="Community"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#jump-month').inputValue(), '03');
  assert.equal(await page.locator('#jump-year').inputValue(), '2027');
  await page.locator('#calendar .fc-daygrid-event').filter({ hasText: 'March 2027 Estevan Expo' }).first().waitFor({ state: 'visible' });

  // Quick range presets on Agenda view
  await page.locator('#town').selectOption('');
  await page.locator('#category-chips .cat-chip[data-category=""]').click();
  await page.locator('#view-agenda').click();
  for (const [presetId, rangeName] of [
    ['#preset-today', 'today'],
    ['#preset-weekend', 'weekend'],
    ['#preset-month', 'month'],
    ['#preset-next30', 'next30'],
  ]) {
    await page.locator(presetId).click();
    await page.waitForFunction(expected => window.location.search.includes(`range=${expected}`), rangeName);
    assert.equal(await page.locator(presetId).getAttribute('aria-pressed'), 'true');
  }
  await page.locator('#preset-next30').click();
  await page.waitForFunction(() => !window.location.search.includes('range='));

  // 5. Mobile viewport check (390x844): Agenda default, compact Month pills + day tap preview, Week list view, zero horizontal overflow
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(base);
  await page.locator('#agenda-view a').filter({ hasText: 'Edited browser event' }).first().waitFor({ state: 'visible' });
  const mobileWingsCard = page.locator('#agenda-view article.event-card')
    .filter({ has: page.getByRole('heading', { name: 'Weyburn Red Wings VS. Humboldt Broncos' }) })
    .first();
  await mobileWingsCard.locator('.event-card-thumb').waitFor({ state: 'visible' });
  const mobileCardMetrics = await mobileWingsCard.evaluate(card => {
    const mainBox = card.querySelector('.event-card-main')?.getBoundingClientRect();
    const asideBox = card.querySelector('.event-card-aside')?.getBoundingClientRect();
    return {
      mainBottom: mainBox ? Math.round(mainBox.bottom) : 0,
      asideTop: asideBox ? Math.round(asideBox.top) : 0,
    };
  });
  assert.ok(mobileCardMetrics.asideTop >= mobileCardMetrics.mainBottom - 4, `Expected aside stacked below main on mobile (${mobileCardMetrics.asideTop} vs ${mobileCardMetrics.mainBottom})`);
  const hasUniqueIdsMobile = await page.evaluate(() => {
    const ids = [...document.querySelectorAll('[id]')].map(el => el.id);
    return new Set(ids).size === ids.length;
  });
  assert.equal(hasUniqueIdsMobile, true, 'Duplicate DOM IDs found in mobile view');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  await page.locator('#view-month').click();
  await page.locator('#calendar .fc-daygrid-event').first().waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'Horizontal overflow in mobile Month view');
  const pillHeights = await page.locator('#calendar .fc-daygrid-event').evaluateAll(els =>
    els.map(el => Math.round(el.getBoundingClientRect().height)),
  );
  assert.ok(pillHeights.length >= 1 && pillHeights.every(h => h <= 38), `Expected compact single-line mobile Month pills <= 38px, got ${pillHeights.join(',')}`);

  // Tap a day cell in mobile Month view to inspect full untruncated event titles
  await page.locator('#calendar .fc-daygrid-day:has(.fc-daygrid-event) .fc-daygrid-day-top').first().click();
  await page.locator('#calendar-day-detail').waitFor({ state: 'visible' });
  assert.match(await page.locator('#calendar-day-detail').textContent(), /Weyburn Red Wings VS\. Humboldt Broncos/);
  await page.locator('#close-day-detail-btn').click();
  await page.locator('#calendar-day-detail').waitFor({ state: 'hidden' });

  await page.locator('#view-week').click();
  await page.locator('#calendar .fc-list-table, #calendar .fc-list-empty').first().waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'Horizontal overflow in mobile Week view');

  // Verify quick presets and Month/Year jump stay cleanly wrapped with zero horizontal overflow at 390px
  await page.locator('#preset-next30').click();
  await page.waitForFunction(() => window.location.search.includes('range=next30'));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'Horizontal overflow with quick range preset on mobile');
  await page.locator('#view-month').click();
  await page.locator('#jump-month').selectOption('03');
  await page.locator('#jump-year').selectOption('2027');
  await page.waitForFunction(() => document.querySelector('#calendar .fc-toolbar-title')?.textContent?.trim() === 'March 2027');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'Horizontal overflow after mobile Month/Year jump');

  assert.deepEqual(errors, []);
  console.log('Browser workflow passed: submit + dup check, login, edit, approve, Agenda/Month/Week switcher, town filter, detail and mobile layout.');
} finally {
  releaseCollectorRun();
  await browser.close();
  await new Promise(resolve => server.close(resolve));
  db.close();
  rmSync(directory, { recursive: true, force: true });
}
