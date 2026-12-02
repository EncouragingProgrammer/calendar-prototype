import { chromium } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const directory = mkdtempSync(join(tmpdir(), 'calendar-browser-'));
process.env.DATABASE_PATH = join(directory, 'browser.db');
process.env.UPLOAD_DIR = join(directory, 'uploads');
process.env.SCRAPER_SOURCES_CONFIG = join(repoRoot, 'python_scraper', 'sources', 'sources.example.json');
const { createApp } = await import('../app.js');
const { db } = await import('../db.js');
const server = createApp({
  adminPassword: 'browser-test-password',
  sessionSecret: 'browser-test-session-secret',
  ingestApiKey: 'browser-test-ingest-key',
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

  await page.getByRole('button', { name: 'Live Approved' }).click();
  await page.getByRole('heading', { name: 'Edited browser event' }).waitFor();
  await page.getByRole('link', { name: 'View Live Page' }).first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('#download-backup-btn').getAttribute('href'), '/api/admin/backup');
  const hasUniqueIdsAdmin = await page.evaluate(() => {
    const ids = [...document.querySelectorAll('[id]')].map(el => el.id);
    return new Set(ids).size === ids.length;
  });
  assert.equal(hasUniqueIdsAdmin, true, 'Duplicate DOM IDs found on review.html');

  // 3. Desktop public calendar: Agenda default, WCAG badges, authenticated Admin Queue link, switcher & URL sync
  await page.goto(base);
  await page.locator('#nav-admin-link').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#view-agenda').getAttribute('aria-pressed'), 'true');
  const agendaLink = page.locator('#agenda-view a').filter({ hasText: 'Edited browser event' }).first();
  await agendaLink.waitFor({ state: 'visible' });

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

  // 4. Event detail navigation, authenticated Admin Queue link, Add to Calendar (Google/Apple/Outlook), and Schema.org JSON-LD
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

  // Verify Google Calendar, Apple Calendar (.ics), and Outlook links + >=44px tap targets + zero inline styles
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
  assert.match(googleUrl.searchParams.get('details') || '', /\/event\.html\?id=/);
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
  assert.match(outlookUrl.searchParams.get('body') || '', /\/event\.html\?id=/);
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

  // Verify Admin Queue link also un-hides on submit.html when authenticated
  await page.goto(`${base}/submit.html`);
  await page.locator('#nav-admin-link').waitFor({ state: 'visible' });

  // 5. Mobile viewport check (390x844): Agenda default, unique IDs, zero horizontal overflow
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(base);
  await page.locator('#agenda-view a').filter({ hasText: 'Edited browser event' }).first().waitFor({ state: 'visible' });
  const hasUniqueIdsMobile = await page.evaluate(() => {
    const ids = [...document.querySelectorAll('[id]')].map(el => el.id);
    return new Set(ids).size === ids.length;
  });
  assert.equal(hasUniqueIdsMobile, true, 'Duplicate DOM IDs found in mobile view');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  assert.deepEqual(errors, []);
  console.log('Browser workflow passed: submit + dup check, login, edit, approve, Agenda/Month/Week switcher, town filter, detail and mobile layout.');
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
  db.close();
  rmSync(directory, { recursive: true, force: true });
}
